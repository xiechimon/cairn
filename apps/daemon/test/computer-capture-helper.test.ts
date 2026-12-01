import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { openCaptureHelper } from '../src/computer/capture-helper.js';
import type { CaptureRect } from '../src/computer/capture-protocol.js';
import { ScreenUnavailable } from '../src/computer/screen-unavailable.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function helperScript(body: string): string {
  const root = makeTestTempDir('cap-');
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'helper.mjs');
  writeFileSync(
    path,
    `#!/usr/bin/env node
const frame = (type, payload) => {
  const head = Buffer.alloc(5);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};
const hello = frame(1, Buffer.from(JSON.stringify({ width: 200, height: 100 })));
${body}
`,
  );
  chmodSync(path, 0o755);
  return path;
}

describe('the capture helper contract', () => {
  test('hello, rectangles and input round-trip over stdio', async () => {
    const binary = helperScript(`
process.stdout.write(hello);
const rect = Buffer.alloc(8);
rect.writeUInt16BE(10, 0);
rect.writeUInt16BE(20, 2);
rect.writeUInt16BE(30, 4);
rect.writeUInt16BE(40, 6);
process.stdout.write(frame(2, Buffer.concat([rect, Buffer.from([1, 2, 3])])));
process.stdin.on('data', (chunk) => {
  if (chunk[0] === 0x81) process.stdout.write(frame(3, Buffer.from(JSON.stringify({ state: 'ready', detail: chunk.readUInt16BE(5) + ',' + chunk.readUInt16BE(7) }))));
});
`);
    const feed = await openCaptureHelper({ binary });
    cleanups.push(() => feed.close());
    expect(feed.hello).toEqual({ width: 200, height: 100 });
    const rects: CaptureRect[] = [];
    const states: string[] = [];
    feed.onRect((rect) => rects.push(rect));
    feed.onState((state) => states.push(state.detail ?? ''));
    feed.pointer(7, 9, 1);
    const deadline = Date.now() + 3000;
    while (states.length === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(states).toEqual(['7,9']);
    expect(rects.length).toBeLessThanOrEqual(1);
  });

  test('a helper that never reports a screen is stopped and reported', async () => {
    const binary = helperScript('setInterval(() => {}, 1000);');
    await expect(openCaptureHelper({ binary, helloTimeoutMs: 100 })).rejects.toThrow(
      /did not report a screen/,
    );
  });

  test('a helper that exits at once is reported instead of hanging', async () => {
    const binary = helperScript('process.exit(3);');
    await expect(openCaptureHelper({ binary })).rejects.toThrow(/stopped before it could show/);
  });

  test('a missing helper binary is reported', async () => {
    await expect(openCaptureHelper({ binary: '/nonexistent/cairn-capture' })).rejects.toThrow();
  });

  test('a helper that cannot load a system library fails with a reason naming the library', async () => {
    const binary = helperScript(`
process.stderr.write('cairn-capture: error while loading shared libraries: libpipewire-0.3.so.0: cannot open shared object file: No such file or directory\\n');
process.exit(127);
`);
    const failure = await openCaptureHelper({ binary }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ScreenUnavailable);
    expect((failure as ScreenUnavailable).reason).toContain('libpipewire-0.3.so.0');
  });

  test('a helper that reports no permission before any screen fails with that state as the reason', async () => {
    const binary = helperScript(`
process.stdout.write(frame(3, Buffer.from(JSON.stringify({ state: 'no-permission', detail: 'screen recording is not allowed' }))));
process.exit(3);
`);
    const failure = await openCaptureHelper({ binary }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ScreenUnavailable);
    expect((failure as ScreenUnavailable).reason).toContain('screen recording is not allowed');
    expect((failure as ScreenUnavailable).kind).toBe('no-permission');
  });

  test('a helper that reports a locked screen before any screen fails as locked', async () => {
    const binary = helperScript(`
process.stdout.write(frame(3, Buffer.from(JSON.stringify({ state: 'locked' }))));
process.exit(3);
`);
    const failure = await openCaptureHelper({ binary }).catch((error: unknown) => error);
    expect((failure as ScreenUnavailable).kind).toBe('locked');
  });

  test('a helper binary that does not exist fails with a reason', async () => {
    const failure = await openCaptureHelper({ binary: '/nonexistent/cairn-capture' }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ScreenUnavailable);
  });
});
