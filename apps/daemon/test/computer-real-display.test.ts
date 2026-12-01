import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { realDisplayPresent } from '../src/computer/real-display.js';
import { realScreenHelper } from '../src/computer/real-screen.js';

function scratch() {
  return makeTestTempDir('computer-real-display-');
}

describe('a computer exists only where a person has a real display', () => {
  test('a Linux machine with no display variables has no display', () => {
    expect(realDisplayPresent({})).toBe(false);
  });

  test('an X11 display counts only while its socket exists', () => {
    const x11 = scratch();
    expect(realDisplayPresent({ DISPLAY: ':0' }, x11)).toBe(false);
    writeFileSync(join(x11, 'X0'), '');
    expect(realDisplayPresent({ DISPLAY: ':0.0' }, x11)).toBe(true);
  });

  test('a Wayland display counts only while its socket exists in the runtime directory', () => {
    const runtime = scratch();
    const env = { WAYLAND_DISPLAY: 'wayland-1', XDG_RUNTIME_DIR: runtime };
    expect(realDisplayPresent(env)).toBe(false);
    writeFileSync(join(runtime, 'wayland-1'), '');
    expect(realDisplayPresent(env)).toBe(true);
  });

  test('the capture helper is offered on Linux only with a display, on macOS always, on Windows only in a user session', () => {
    const dir = scratch();
    const helper = join(dir, 'cairn-capture');
    writeFileSync(helper, '');
    writeFileSync(join(dir, 'wayland-1'), '');
    expect(realScreenHelper('linux', { CAIRN_CAPTURE_HELPER: helper })).toBeNull();
    expect(
      realScreenHelper('linux', {
        CAIRN_CAPTURE_HELPER: helper,
        WAYLAND_DISPLAY: 'wayland-1',
        XDG_RUNTIME_DIR: dir,
      }),
    ).toBe(helper);
    expect(realScreenHelper('darwin', { CAIRN_CAPTURE_HELPER: helper })).toBe(helper);
    expect(realScreenHelper('win32', { CAIRN_CAPTURE_HELPER: helper })).toBeNull();
    expect(
      realScreenHelper('win32', { CAIRN_CAPTURE_HELPER: helper, SESSIONNAME: 'Console' }),
    ).toBe(helper);
    expect(realScreenHelper('darwin', { CAIRN_CAPTURE_HELPER: join(dir, 'missing') })).toBeNull();
    expect(realScreenHelper('darwin', {})).toBeNull();
  });
});
