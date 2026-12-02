import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import wsPkg, { type WebSocket as WsClient } from '../../apps/server/node_modules/ws/index.js';
import worker, { type Env, SignalRoom } from './src/index.js';

const { WebSocketServer } = wsPkg;

export class HarnessWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = HarnessWebSocket.OPEN;
  private attachment: unknown = null;
  private peer: HarnessWebSocket | null = null;
  private listeners = new Map<string, Set<(ev: unknown) => void>>();
  private pendingMessages: Array<string | ArrayBuffer> = [];
  private _onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  get onmessage(): ((ev: { data: string | ArrayBuffer }) => void) | null {
    return this._onmessage;
  }

  set onmessage(fn: ((ev: { data: string | ArrayBuffer }) => void) | null) {
    this._onmessage = fn;
    if (fn !== null && this.pendingMessages.length > 0) {
      for (const data of this.pendingMessages.splice(0, this.pendingMessages.length)) {
        fn({ data });
      }
    }
  }

  private inboundHandler: ((data: string | ArrayBuffer) => void | Promise<void>) | null = null;
  private closeHandler:
    | ((code: number, reason: string, wasClean: boolean) => void | Promise<void>)
    | null = null;

  bindPeer(peer: HarnessWebSocket): void {
    this.peer = peer;
  }

  bindServerHandlers(
    onMessage: (data: string | ArrayBuffer) => void | Promise<void>,
    onClose: (code: number, reason: string, wasClean: boolean) => void | Promise<void>,
  ): void {
    this.inboundHandler = onMessage;
    this.closeHandler = onClose;
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
    if (type === 'message' && this.pendingMessages.length > 0) {
      for (const data of this.pendingMessages.splice(0, this.pendingMessages.length)) {
        fn({ data });
      }
    }
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  private emit(type: string, event: unknown): void {
    if (
      type === 'message' &&
      this._onmessage === null &&
      (this.listeners.get('message')?.size ?? 0) === 0
    ) {
      this.pendingMessages.push((event as { data: string | ArrayBuffer }).data);
      return;
    }
    const prop =
      type === 'message'
        ? this._onmessage
        : type === 'close'
          ? this.onclose
          : type === 'error'
            ? this.onerror
            : type === 'open'
              ? this.onopen
              : null;
    if (prop !== null) prop(event as never);
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }

  accept(): void {
    this.readyState = HarnessWebSocket.OPEN;
  }

  serializeAttachment(value: unknown): void {
    const cloned = structuredClone(value);
    const size = Buffer.byteLength(JSON.stringify(cloned) ?? '', 'utf8');
    if (size > 16_384) {
      throw new Error(`Serialized attachment exceeded 16384 bytes (${size})`);
    }
    this.attachment = cloned;
  }

  deserializeAttachment(): unknown {
    return this.attachment === null ? null : structuredClone(this.attachment);
  }

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== HarnessWebSocket.OPEN) {
      throw new Error('WebSocket is not open');
    }
    if (this.peer === null || this.peer.readyState !== HarnessWebSocket.OPEN) {
      throw new Error('Peer WebSocket is closed');
    }
    const peer = this.peer;
    if (peer.inboundHandler !== null) {
      void peer.inboundHandler(data);
    } else {
      peer.emit('message', { data });
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState >= HarnessWebSocket.CLOSING) return;
    this.readyState = HarnessWebSocket.CLOSED;
    const peer = this.peer;
    if (peer !== null && peer.readyState < HarnessWebSocket.CLOSING) {
      if (peer.closeHandler !== null) {
        void peer.closeHandler(code, reason, true);
      } else {
        peer.readyState = HarnessWebSocket.CLOSED;
        peer.emit('close', { code, reason, wasClean: true });
      }
    }
    this.emit('close', { code, reason, wasClean: true });
  }
}

export class HarnessWebSocketPair {
  0: HarnessWebSocket;
  1: HarnessWebSocket;

  constructor() {
    const client = new HarnessWebSocket();
    const server = new HarnessWebSocket();
    client.bindPeer(server);
    server.bindPeer(client);
    this[0] = client;
    this[1] = server;
  }
}

export class HarnessAutoResponsePair {
  constructor(
    public readonly request: string,
    public readonly response: string,
  ) {}

  getRequest(): string {
    return this.request;
  }

  getResponse(): string {
    return this.response;
  }
}

export interface UpgradeResponseLike {
  status: number;
  webSocket?: HarnessWebSocket;
  headers: Headers;
}

export function installWorkerGlobals(): () => void {
  const prevPair = (globalThis as Record<string, unknown>).WebSocketPair;
  const prevAuto = (globalThis as Record<string, unknown>).WebSocketRequestResponsePair;
  const PrevResponse = globalThis.Response;

  (globalThis as Record<string, unknown>).WebSocketPair = HarnessWebSocketPair;
  (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = HarnessAutoResponsePair;

  const PatchedResponse = class extends PrevResponse {
    readonly webSocket?: HarnessWebSocket;
    private readonly upgradeStatus?: number;

    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: HarnessWebSocket }) {
      if (init?.status === 101 && init.webSocket !== undefined) {
        super(null, { ...init, status: 200 });
        this.webSocket = init.webSocket;
        this.upgradeStatus = 101;
        return;
      }
      super(body, init);
    }

    override get status(): number {
      return this.upgradeStatus ?? super.status;
    }
  };

  globalThis.Response = PatchedResponse as unknown as typeof Response;

  return () => {
    if (prevPair === undefined) delete (globalThis as Record<string, unknown>).WebSocketPair;
    else (globalThis as Record<string, unknown>).WebSocketPair = prevPair;
    if (prevAuto === undefined) {
      delete (globalThis as Record<string, unknown>).WebSocketRequestResponsePair;
    } else {
      (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = prevAuto;
    }
    globalThis.Response = PrevResponse;
  };
}

interface RoomSlot {
  name: string;
  db: DatabaseSync;
  sockets: Set<HarnessWebSocket>;
  autoResponse: HarnessAutoResponsePair | null;
  instance: SignalRoom | null;
  initPromise: Promise<void> | null;
  instantiationCount: number;
  evictionCount: number;
  wakeCount: number;
  autoResponsesHandled: number;
  ctx: DurableObjectState;
}

export function createDurableObjectSignalRuntime(overrides: Partial<Env> = {}) {
  const rooms = new Map<string, RoomSlot>();

  const getOrCreateSlot = (name: string): RoomSlot => {
    const existing = rooms.get(name);
    if (existing !== undefined) return existing;

    const db = new DatabaseSync(':memory:');
    const sockets = new Set<HarnessWebSocket>();
    const slot: RoomSlot = {
      name,
      db,
      sockets,
      autoResponse: null,
      instance: null,
      initPromise: null,
      instantiationCount: 0,
      evictionCount: 0,
      wakeCount: 0,
      autoResponsesHandled: 0,
      ctx: null as unknown as DurableObjectState,
    };

    const sql = {
      exec: (query: string, ...params: unknown[]) => {
        const trimmed = query.trim();
        const isSelect = /^(?:SELECT|PRAGMA|WITH)\b/i.test(trimmed);
        const stmt = db.prepare(trimmed);
        if (isSelect) {
          const rows = stmt.all(...(params as never[])) as Record<string, unknown>[];
          return { toArray: () => rows };
        }
        stmt.run(...(params as never[]));
        return { toArray: () => [] };
      },
    };

    slot.ctx = {
      id: { toString: () => `do-${name}`, name },
      storage: { sql } as unknown as DurableObjectStorage,
      blockConcurrencyWhile: async <T>(fn: () => Promise<T>): Promise<T> => {
        const p = fn();
        slot.initPromise = p.then(() => undefined);
        return p;
      },
      setWebSocketAutoResponse: (pair?: HarnessAutoResponsePair) => {
        slot.autoResponse = pair ?? null;
      },
      getWebSocketAutoResponse: () => slot.autoResponse,
      acceptWebSocket: (ws: WebSocket) => {
        const hws = ws as unknown as HarnessWebSocket;
        sockets.add(hws);
        hws.bindServerHandlers(
          async (data) => {
            if (
              typeof data === 'string' &&
              slot.autoResponse !== null &&
              data === slot.autoResponse.getRequest()
            ) {
              slot.autoResponsesHandled += 1;
              hws.send(slot.autoResponse.getResponse());
              return;
            }
            const room = await wakeRoom(slot);
            await room.webSocketMessage(ws, data);
          },
          async (code, reason, wasClean) => {
            sockets.delete(hws);
            const room = await wakeRoom(slot);
            await room.webSocketClose(ws, code, reason);
            void wasClean;
          },
        );
      },
      getWebSockets: () => {
        for (const ws of [...sockets]) {
          if (ws.readyState >= HarnessWebSocket.CLOSING) sockets.delete(ws);
        }
        return [...sockets] as unknown as WebSocket[];
      },
    } as unknown as DurableObjectState;

    rooms.set(name, slot);
    return slot;
  };

  let env: Env;

  const wakeRoom = async (slot: RoomSlot): Promise<SignalRoom> => {
    if (slot.instance === null) {
      slot.instantiationCount += 1;
      slot.wakeCount += 1;
      slot.instance = new SignalRoom(slot.ctx, env);
    }
    if (slot.initPromise !== null) {
      await slot.initPromise;
    }
    return slot.instance;
  };

  env = {
    ...overrides,
    SIGNAL_ROOM: {
      idFromName: (name: string) =>
        ({ toString: () => `do-${name}`, name }) as unknown as DurableObjectId,
      get: (id: DurableObjectId) => {
        const slot = getOrCreateSlot((id as unknown as { name: string }).name);
        return {
          fetch: async (request: Request) => {
            const room = await wakeRoom(slot);
            return room.fetch(request);
          },
        } as unknown as DurableObjectStub<SignalRoom>;
      },
    } as unknown as DurableObjectNamespace<SignalRoom>,
  };

  return {
    env,
    fetch: (request: Request) => worker.fetch(request, env),
    evictRoom: (name: string) => {
      const slot = rooms.get(name);
      if (slot === undefined || slot.instance === null) return false;
      slot.instance = null;
      slot.initPromise = null;
      slot.evictionCount += 1;
      return true;
    },
    evictAllRooms: () => {
      let count = 0;
      for (const slot of rooms.values()) {
        if (slot.instance !== null) {
          slot.instance = null;
          slot.initPromise = null;
          slot.evictionCount += 1;
          count += 1;
        }
      }
      return count;
    },
    roomStats: (name: string) => {
      const slot = rooms.get(name);
      if (slot === undefined) return null;
      return {
        isHibernating: slot.instance === null,
        sockets: slot.sockets.size,
        instantiationCount: slot.instantiationCount,
        evictionCount: slot.evictionCount,
        wakeCount: slot.wakeCount,
        autoResponsesHandled: slot.autoResponsesHandled,
      };
    },
    roomNames: () => [...rooms.keys()],
    triggerSocketError: async (name: string, serverWs: HarnessWebSocket) => {
      const slot = rooms.get(name);
      if (slot === undefined) return;
      slot.sockets.delete(serverWs);
      const room = await wakeRoom(slot);
      await room.webSocketError(serverWs as unknown as WebSocket);
    },
    getRoomSockets: (name: string) => [...(rooms.get(name)?.sockets ?? [])],
    closeAll: () => {
      for (const slot of rooms.values()) {
        for (const ws of [...slot.sockets]) {
          ws.readyState = HarnessWebSocket.CLOSED;
        }
        slot.sockets.clear();
        slot.db.close();
      }
    },
  };
}

export async function startRealWsRelayServer(envOverrides: Partial<Env> = {}) {
  const restoreGlobals = installWorkerGlobals();
  const runtime = createDurableObjectSignalRuntime(envOverrides);
  const wss = new WebSocketServer({ noServer: true });
  const activeWsBridges = new Set<WsClient>();

  const toFetchHeaders = (raw: IncomingMessage['headers']): Headers => {
    const h = new Headers();
    for (const [key, value] of Object.entries(raw)) {
      if (Array.isArray(value)) h.set(key, value.join(', '));
      else if (typeof value === 'string') h.set(key, value);
    }
    return h;
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = `http://127.0.0.1${req.url ?? '/'}`;
    const response = await runtime.fetch(
      new Request(url, { method: req.method ?? 'GET', headers: toFetchHeaders(req.headers) }),
    );
    const headersObj: Record<string, string> = {};
    response.headers.forEach((v, k) => {
      headersObj[k] = v;
    });
    res.writeHead(response.status, headersObj);
    res.end(Buffer.from(await response.arrayBuffer()));
  });

  server.on('upgrade', async (req, socket, head) => {
    const url = `http://127.0.0.1${req.url ?? '/'}`;
    const response = (await runtime.fetch(
      new Request(url, { method: 'GET', headers: toFetchHeaders(req.headers) }),
    )) as unknown as UpgradeResponseLike;
    if (response.status !== 101 || response.webSocket === undefined) {
      socket.write(`HTTP/1.1 ${response.status} Rejected\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }

    const bufferedOut: string[] = [];
    const clientHarness = response.webSocket;
    let realWs: WsClient | null = null;
    clientHarness.onmessage = (ev) => {
      const msg = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
      if (realWs !== null && realWs.readyState === 1) {
        realWs.send(msg);
      } else {
        bufferedOut.push(msg);
      }
    };
    clientHarness.onclose = (ev) => {
      if (realWs !== null && realWs.readyState === 1) {
        realWs.close(ev.code || 1000, ev.reason || '');
      }
    };

    wss.handleUpgrade(req, socket, head, (ws) => {
      realWs = ws;
      activeWsBridges.add(ws);
      for (const pending of bufferedOut.splice(0, bufferedOut.length)) {
        ws.send(pending);
      }
      ws.on('message', (data, isBinary) => {
        try {
          if (isBinary) {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
            clientHarness.send(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
          } else {
            clientHarness.send(data.toString());
          }
        } catch {
          ws.close(1011, 'bridge send failed');
        }
      });
      ws.on('close', (code, reason) => {
        activeWsBridges.delete(ws);
        clientHarness.close(code, reason.toString());
      });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as { port: number };

  return {
    port: address.port,
    httpUrl: `http://127.0.0.1:${address.port}`,
    wsUrl: `ws://127.0.0.1:${address.port}`,
    runtime,
    close: async () => {
      for (const ws of activeWsBridges) ws.terminate();
      activeWsBridges.clear();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      runtime.closeAll();
      restoreGlobals();
    },
  };
}
