import { existsSync, rmSync, statSync } from 'node:fs';
import { createConnection as dial } from 'node:net';
import { join } from 'node:path';
import { parseScreenRefusal } from '@cairn/shared';
import { createConnection, defaultEncodings, encodings, jpegQuality, type RfbClient } from 'rfb2';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import type { CaptureFeed } from '../src/computer/capture-helper.js';
import type { CaptureRect, CaptureState } from '../src/computer/capture-protocol.js';
import { createRfbScreenServer, type RfbScreenServer } from '../src/computer/rfb-server.js';
import { ScreenUnavailable } from '../src/computer/screen-unavailable.js';

function jpegOf(width: number, height: number, tag: number): Buffer {
  const sof = Buffer.alloc(19);
  sof.set([0xff, 0xc0, 0x00, 0x11, 0x08]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof.set([0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01], 9);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([tag, 0xff, 0xd9])]);
}

class FakeFeed implements CaptureFeed {
  readonly hello = { width: 128, height: 64 };
  pointers: [number, number, number][] = [];
  keys: [number, boolean][] = [];
  refreshes = 0;
  closed = false;
  quality: [number, number][] = [];
  private rects: ((rect: CaptureRect) => void)[] = [];
  private states: ((state: CaptureState) => void)[] = [];
  private closers: (() => void)[] = [];
  onRect(listener: (rect: CaptureRect) => void) {
    this.rects.push(listener);
  }
  onState(listener: (state: CaptureState) => void) {
    this.states.push(listener);
  }
  onClose(listener: () => void) {
    this.closers.push(listener);
  }
  pointer(x: number, y: number, buttons: number) {
    this.pointers.push([x, y, buttons]);
  }
  key(keysym: number, down: boolean) {
    this.keys.push([keysym, down]);
  }
  setQuality(quality: number, framesPerSecond: number) {
    this.quality.push([quality, framesPerSecond]);
  }
  refresh() {
    this.refreshes += 1;
  }
  close() {
    this.closed = true;
  }
  emit(rect: CaptureRect) {
    for (const listener of this.rects) listener(rect);
  }
  exit() {
    for (const listener of this.closers) listener();
  }
  reportState(state: CaptureState) {
    for (const listener of this.states) listener(state);
  }
}

const tile = (x: number, tag: number): CaptureRect => ({
  x,
  y: 0,
  width: 64,
  height: 64,
  jpeg: jpegOf(64, 64, tag),
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function boot(idleCloseMs = 20) {
  const root = makeTestTempDir('rfb-');
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const feeds: FakeFeed[] = [];
  const server: RfbScreenServer = createRfbScreenServer({
    idleCloseMs,
    openFeed: async () => {
      const feed = new FakeFeed();
      feeds.push(feed);
      return feed;
    },
  });
  cleanups.push(() => server.close());
  const view = join(root, 'view.sock');
  const control = join(root, 'control.sock');
  await server.listen(view, 'view');
  await server.listen(control, 'control');
  return { server, feeds, view, control };
}

async function watch(path: string, options: { tight?: boolean } = {}) {
  const jpegs: Buffer[] = [];
  const client: RfbClient = createConnection({
    path,
    encodings:
      options.tight === false
        ? [encodings.raw]
        : [encodings.tight, jpegQuality(6), ...defaultEncodings],
  });
  client.on('rect', (rect) => {
    if (rect.type === 'jpeg') jpegs.push(rect.jpeg);
  });
  client.on('error', () => {});
  cleanups.push(() => client.end());
  await new Promise<void>((resolve, reject) => {
    client.once('connect', resolve);
    client.once('error', reject);
    client.once('close', () => reject(new Error('closed before connect')));
  });
  return { client, jpegs };
}

async function until(check: () => boolean, label: string) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('the runner serves its real screen over RFB', () => {
  test('a viewer sees the screen size and every tile the helper has captured', async () => {
    const { feeds, view } = await boot();
    const first = await watch(view);
    expect(first.client.width).toBe(128);
    expect(first.client.height).toBe(64);
    feeds[0]?.emit(tile(0, 1));
    feeds[0]?.emit(tile(64, 2));
    await until(() => first.jpegs.length >= 2, 'two tiles');
    expect(first.jpegs.map((jpeg) => jpeg.at(-3))).toEqual([1, 2]);

    const late = await watch(view);
    await until(() => late.jpegs.length >= 2, 'the full frame for a late viewer');
    expect(feeds).toHaveLength(1);
  });

  test('a tile that changes twice before the viewer asks again is sent once, latest first', async () => {
    const { feeds, view } = await boot();
    const viewer = await watch(view);
    feeds[0]?.emit(tile(0, 1));
    await until(() => viewer.jpegs.length === 1, 'first tile');
    feeds[0]?.emit(tile(0, 2));
    feeds[0]?.emit(tile(0, 3));
    viewer.client.requestUpdate(true);
    await until(() => viewer.jpegs.length >= 2, 'the next update');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(viewer.jpegs.map((jpeg) => jpeg.at(-3))).toEqual([1, 3]);
  });

  test('the view socket never moves the pointer or types; the control socket does', async () => {
    const { feeds, view, control } = await boot();
    const watcher = await watch(view);
    watcher.client.pointerEvent(10, 20, 1);
    watcher.client.keyEvent(0x61, true);
    const driver = await watch(control);
    driver.client.pointerEvent(30, 40, 1);
    driver.client.keyEvent(0x62, true);
    await until(() => (feeds[0]?.pointers.length ?? 0) > 0, 'control input');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(feeds[0]?.pointers).toEqual([[30, 40, 1]]);
    expect(feeds[0]?.keys).toEqual([[0x62, true]]);
  });

  test('both sockets are private to the owner', async () => {
    const { view, control } = await boot();
    for (const path of [view, control]) {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  test('the helper stops shortly after the last viewer leaves and starts again for the next', async () => {
    const { feeds, view } = await boot(30);
    const first = await watch(view);
    expect(feeds).toHaveLength(1);
    first.client.end();
    await until(() => feeds[0]?.closed === true, 'the helper to stop');
    const second = await watch(view);
    expect(second.client.width).toBe(128);
    expect(feeds).toHaveLength(2);
  });

  test('when the helper dies every viewer is disconnected and the next viewer gets a new helper', async () => {
    const { feeds, view, server } = await boot();
    const viewer = await watch(view);
    let closed = false;
    viewer.client.on('close', () => {
      closed = true;
    });
    feeds[0]?.exit();
    await until(() => closed, 'the viewer to be disconnected');
    await until(() => server.viewerCount() === 0, 'viewers to clear');
    const again = await watch(view);
    expect(again.client.width).toBe(128);
    expect(feeds).toHaveLength(2);
  });

  test('a viewer that cannot show JPEG tiles is refused instead of being sent unreadable data', async () => {
    const { view } = await boot();
    const client = createConnection({ path: view, encodings: [encodings.raw] });
    client.on('error', () => {});
    const closed = new Promise<void>((resolve) => client.once('close', () => resolve()));
    cleanups.push(() => client.end());
    await closed;
    expect(existsSync(view)).toBe(true);
  });

  test('a client that sends garbage is disconnected and the helper keeps serving others', async () => {
    const { feeds, view } = await boot();
    const good = await watch(view);
    const bad = dial(view);
    bad.on('error', () => {});
    bad.resume();
    bad.write(Buffer.alloc(64, 0xff));
    const closed = new Promise<void>((resolve) => bad.once('close', () => resolve()));
    await closed;
    expect(feeds).toHaveLength(1);
    feeds[0]?.emit(tile(0, 5));
    await until(() => good.jpegs.length === 1, 'a tile for the healthy viewer');
  });

  test('a helper that reports no Screen Recording permission is visible to the daemon', async () => {
    const { feeds, view, server } = await boot();
    await watch(view);
    feeds[0]?.reportState({ state: 'no-permission', detail: 'screen recording is not allowed' });
    expect(server.lastState()).toEqual({
      state: 'no-permission',
      detail: 'screen recording is not allowed',
    });
  });

  test('closing the server stops the helper and drops every viewer', async () => {
    const { feeds, view, server } = await boot();
    const viewer = await watch(view);
    let closed = false;
    viewer.client.on('close', () => {
      closed = true;
    });
    await server.close();
    await until(() => closed, 'the viewer to be dropped');
    expect(feeds[0]?.closed).toBe(true);
  });

  test('a screen that cannot open tells the viewer why through the RFB failure reason', async () => {
    const root = makeTestTempDir('rfb-');
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const server = createRfbScreenServer({
      openFeed: async () => {
        throw new ScreenUnavailable('This computer has no display answering', 'no-display');
      },
    });
    cleanups.push(() => server.close());
    const path = join(root, 'view.sock');
    await server.listen(path, 'view');
    const socket = dial(path);
    const received: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => received.push(chunk));
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    await until(
      () => Buffer.concat(received).toString('latin1').startsWith('RFB 003.008\n'),
      'the version',
    );
    socket.write('RFB 003.008\n');
    await new Promise<void>((resolve) => socket.once('close', () => resolve()));
    const all = Buffer.concat(received).subarray(12);
    expect(all[0]).toBe(0);
    const length = all.readUInt32BE(1);
    expect(parseScreenRefusal(all.subarray(5, 5 + length).toString('utf8'))).toEqual({
      kind: 'no-display',
      reason: 'This computer has no display answering',
    });
  });
});
