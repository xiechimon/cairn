import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { encodeScreenRefusal } from '@cairn/shared';
import { RfbServerConnection, type ServerRect } from 'rfb2';
import type { CaptureFeed, CaptureFeedOpener } from './capture-helper.js';
import { type CaptureRect, type CaptureState, tightJpegBody } from './capture-protocol.js';
import { refuseWithReason } from './rfb-refusal.js';
import { ScreenUnavailable } from './screen-unavailable.js';

export const RFB_TIGHT_ENCODING = 7;
export const RFB_IDLE_CLOSE_MS = 3_000;
const QUALITY_NORMAL = { quality: 70, framesPerSecond: 15 };
const QUALITY_SLOW = { quality: 45, framesPerSecond: 10 };

export type RfbAccess = 'view' | 'control';

export interface RfbScreenServerOptions {
  openFeed: CaptureFeedOpener;
  name?: string;
  idleCloseMs?: number;
}

export interface RfbScreenServer {
  listen(socketPath: string, access: RfbAccess): Promise<void>;
  viewerCount(): number;
  lastState(): CaptureState | undefined;
  close(): Promise<void>;
}

interface Viewer {
  receive(rect: CaptureRect): void;
  disconnect(): void;
}

function tileKey(rect: CaptureRect): string {
  return `${rect.x},${rect.y},${rect.width},${rect.height}`;
}

class SharedFeed {
  private feed: CaptureFeed | undefined;
  private opening: Promise<CaptureFeed> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly viewers = new Set<Viewer>();
  readonly latest = new Map<string, CaptureRect>();
  state: CaptureState | undefined;

  constructor(
    private readonly openFeed: CaptureFeedOpener,
    private readonly idleCloseMs: number,
  ) {}

  count(): number {
    return this.viewers.size;
  }

  async acquire(viewer: Viewer): Promise<CaptureFeed> {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.opening ??= this.openFeed().then((feed) => this.attach(feed));
    let feed: CaptureFeed;
    try {
      feed = await this.opening;
    } catch (error) {
      this.opening = undefined;
      throw error;
    }
    this.viewers.add(viewer);
    return feed;
  }

  release(viewer: Viewer): void {
    this.viewers.delete(viewer);
    if (this.viewers.size > 0 || this.idleTimer !== undefined) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.viewers.size === 0) this.shutdown();
    }, this.idleCloseMs);
  }

  shutdown(): void {
    const feed = this.feed;
    this.feed = undefined;
    this.opening = undefined;
    this.latest.clear();
    feed?.close();
  }

  private attach(feed: CaptureFeed): CaptureFeed {
    this.feed = feed;
    feed.onRect((rect) => {
      this.latest.set(tileKey(rect), rect);
      for (const viewer of this.viewers) viewer.receive(rect);
    });
    feed.onState((state) => {
      this.state = state;
    });
    feed.onClose(() => {
      if (this.feed === feed) {
        this.feed = undefined;
        this.opening = undefined;
        this.latest.clear();
      }
      for (const viewer of [...this.viewers]) viewer.disconnect();
    });
    return feed;
  }
}

export function createRfbScreenServer(options: RfbScreenServerOptions): RfbScreenServer {
  const shared = new SharedFeed(options.openFeed, options.idleCloseMs ?? RFB_IDLE_CLOSE_MS);
  const servers = new Set<Server>();
  const sockets = new Set<Socket>();
  const slowViewers = new Set<Viewer>();

  function applyQuality(feed: CaptureFeed) {
    const tier = slowViewers.size > 0 ? QUALITY_SLOW : QUALITY_NORMAL;
    feed.setQuality(tier.quality, tier.framesPerSecond);
  }

  async function serveSocket(socket: Socket, access: RfbAccess): Promise<void> {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const pending = new Map<string, CaptureRect>();
    let wantsUpdate = false;
    let conn: RfbServerConnection | undefined;
    let released = false;

    const viewer: Viewer = {
      receive(rect) {
        pending.set(tileKey(rect), rect);
        flush();
      },
      disconnect() {
        socket.destroy();
      },
    };

    function flush() {
      if (conn === undefined || !wantsUpdate || pending.size === 0) return;
      if (socket.writableNeedDrain) {
        slowViewers.add(viewer);
        return;
      }
      const rects: ServerRect[] = [...pending.values()].map((rect) => ({
        type: 'encoded',
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        encoding: RFB_TIGHT_ENCODING,
        body: tightJpegBody(rect.jpeg),
      }));
      pending.clear();
      wantsUpdate = false;
      conn.sendUpdate(rects);
    }

    const leave = () => {
      if (released) return;
      released = true;
      slowViewers.delete(viewer);
      shared.release(viewer);
    };
    socket.once('close', leave);
    socket.on('error', () => socket.destroy());

    let feed: CaptureFeed;
    try {
      feed = await shared.acquire(viewer);
    } catch (error) {
      if (error instanceof ScreenUnavailable)
        refuseWithReason(socket, encodeScreenRefusal(error.kind, error.reason));
      else socket.destroy();
      return;
    }
    if (socket.destroyed) {
      leave();
      return;
    }
    conn = new RfbServerConnection(socket, {
      width: feed.hello.width,
      height: feed.hello.height,
      name: options.name ?? 'Cairn',
    });
    const connection = conn;
    connection.on('error', () => socket.destroy());
    connection.on('setEncodings', (encodings) => {
      if (!encodings.includes(RFB_TIGHT_ENCODING)) connection.destroy();
    });
    connection.on('updateRequest', ({ incremental }) => {
      if (!incremental) {
        for (const [key, rect] of shared.latest) pending.set(key, rect);
        feed.refresh();
      }
      wantsUpdate = true;
      flush();
    });
    connection.on('pointer', ({ x, y, buttons }) => {
      if (access === 'control') feed.pointer(x, y, buttons);
    });
    connection.on('key', ({ keysym, down }) => {
      if (access === 'control') feed.key(keysym, down);
    });
    socket.on('drain', () => {
      slowViewers.delete(viewer);
      applyQuality(feed);
      flush();
    });
    applyQuality(feed);
  }

  return {
    async listen(socketPath, access) {
      mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
      rmSync(socketPath, { force: true });
      const server = createServer((socket) => {
        void serveSocket(socket, access);
      });
      servers.add(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, () => {
          server.off('error', reject);
          resolve();
        });
      });
      chmodSync(socketPath, 0o600);
    },
    viewerCount: () => shared.count(),
    lastState: () => shared.state,
    async close() {
      for (const socket of sockets) socket.destroy();
      shared.shutdown();
      await Promise.all(
        [...servers].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      servers.clear();
    },
  };
}
