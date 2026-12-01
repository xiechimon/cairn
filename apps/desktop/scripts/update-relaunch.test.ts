import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  userData: '',
  relaunch: vi.fn(),
  quit: vi.fn(),
  exit: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: () => '1.0.0',
    getPath: () => electron.userData,
    relaunch: electron.relaunch,
    quit: electron.quit,
    exit: electron.exit,
  },
}));

vi.mock('../src/signature.js', () => ({
  verifyCairnSignature: async () => 'accepted',
  CAIRN_REQUIREMENT: '',
}));

vi.mock('../src/update-staging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/update-staging.js')>()),
  removeFolderAfterExit: () => {},
}));

import { BACKGROUND_LAUNCH_FLAG, createUpdater } from '../src/updater.js';

function writeBundle(folder: string, version: string): string {
  const app = join(folder, 'Cairn.app');
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(app, 'Contents', 'MacOS', 'Cairn'), '#!/bin/sh\n');
  chmodSync(join(app, 'Contents', 'MacOS', 'Cairn'), 0o755);
  writeFileSync(
    join(app, 'Contents', 'Info.plist'),
    `<plist><dict><key>CFBundleShortVersionString</key>\n<string>${version}</string></dict></plist>`,
  );
  return app;
}

describe('an installed update brings the app back', () => {
  const originalExecPath = process.execPath;

  beforeEach(() => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cairn-update-relaunch-')));
    electron.userData = join(root, 'userData');
    mkdirSync(electron.userData, { recursive: true });
    const bundle = writeBundle(root, '1.0.0');
    const stagedApp = writeBundle(join(root, '.cairn-update-abc'), '1.0.1');
    writeFileSync(
      join(electron.userData, 'update-state.json'),
      JSON.stringify({
        staged: {
          version: '1.0.1',
          zip: join(root, 'Cairn.zip'),
          app: stagedApp,
          previousVersion: '1.0.0',
          at: Date.now(),
        },
        installed: null,
        blocked: null,
        notice: null,
        knownVersion: '1.0.0',
      }),
    );
    Object.defineProperty(process, 'execPath', {
      value: join(bundle, 'Contents', 'MacOS', 'Cairn'),
      configurable: true,
    });
    electron.relaunch.mockClear();
    electron.quit.mockClear();
    electron.exit.mockClear();
  });

  afterEach(() => {
    Object.defineProperty(process, 'execPath', { value: originalExecPath, configurable: true });
  });

  test.each([
    ['while you are away', 'background', true],
    ['when you choose Update now', 'foreground', false],
  ] as const)('%s the relaunch waits for this process to exit', async (_label, when, hidden) => {
    const relaunch = vi.fn();
    const updater = createUpdater(() => {}, { beforeRelaunch: () => {}, relaunch });
    await updater.apply(when);
    expect(relaunch).toHaveBeenCalledTimes(1);
    const args = relaunch.mock.calls[0]?.[0] as string[];
    expect(args.includes(BACKGROUND_LAUNCH_FLAG)).toBe(hidden);
    expect(
      electron.relaunch,
      'Electron relaunch starts the new app while this one is quitting',
    ).not.toHaveBeenCalled();
    expect(electron.quit).not.toHaveBeenCalled();
  });
});

describe('every relaunch in the desktop shell waits for the old process', () => {
  test('main.ts asks Electron to relaunch only on non-mac and as the waiter fallback', () => {
    const source = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(source.match(/app\.relaunch\(/g)).toHaveLength(2);
  });

  test('the mac relaunch opens the new copy through LaunchServices, not by running its binary', () => {
    const source = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    const start = source.indexOf('function restartApp(');
    const end = source.indexOf('\nfunction ', start + 1);
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, end);
    expect(body).toContain('launchServicesCommand(process.execPath, args');
    expect(body).toContain('logPath: updateLogPath(');
  });

  test('boot splash retry restarts through restartApp instead of direct app.relaunch', () => {
    const source = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    const retryStart = source.indexOf('if (url === BOOT_SPLASH_ACTIONS.retry)');
    expect(retryStart).toBeGreaterThan(-1);
    const retryEnd = source.indexOf("splash.on('closed'", retryStart);
    expect(retryEnd).toBeGreaterThan(retryStart);
    const retryBlock = source.slice(retryStart, retryEnd);
    expect(retryBlock).toContain('restartApp(');
    expect(retryBlock).not.toContain('app.relaunch(');
  });
});
