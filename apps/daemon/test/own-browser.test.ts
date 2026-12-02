import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type ComputerCall, type ComputerFrame, ownBrowserSetupOf } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  type BrowserMcpAnswer,
  type BrowserMcpClient,
  resolveBrowserMcp,
  userChromeInstalled,
  verifyBrowserMcpPackage,
} from '../src/backend/browsermcp.js';
import { createComputerDispatcher } from '../src/computer/dispatch.js';
import {
  classifyOwnBrowserAnswer,
  createOwnBrowser,
  type OwnBrowser,
} from '../src/computer/own-browser.js';

const NO_EXTENSION =
  'No browser is connected. Install the Browser MCP extension, or update it to 2.0: open chrome://extensions, turn on Developer mode and click Update';

const error = (text: string): BrowserMcpAnswer => ({ text, isError: true, images: [] });

function callOf(params: Record<string, unknown>, scopeKey?: string): ComputerCall {
  return {
    callId: `call-${Math.random().toString(16).slice(2, 10)}`,
    stepId: 'step-1',
    tool: 'user_computer_browser',
    params,
    deadlineAt: Date.now() + 60_000,
    ...(scopeKey !== undefined ? { scopeKey } : {}),
  };
}

async function dispatchOnce(ownBrowser: OwnBrowser | undefined, call: ComputerCall) {
  const frames: ComputerFrame[] = [];
  const dispatcher = createComputerDispatcher({
    client: {
      computerFrames: async (_callId, body) => {
        frames.push(...body.frames);
        return { ok: true, cancelled: false };
      },
    },
    ...(ownBrowser !== undefined ? { ownBrowser } : {}),
    cairnOrigins: [],
  });
  await dispatcher.dispatch(call);
  return frames.at(-1);
}

function fakeClients(answers: (commands: string) => BrowserMcpAnswer) {
  const opened: { closed: boolean; calls: string[] }[] = [];
  const open = async (): Promise<BrowserMcpClient> => {
    const record = { closed: false, calls: [] as string[] };
    opened.push(record);
    return {
      browser: async (commands) => {
        record.calls.push(commands);
        return answers(commands);
      },
      close: async () => {
        record.closed = true;
      },
    };
  };
  return { opened, open };
}

describe("Browser MCP answers become the user's setup state", () => {
  test('no extension, an outdated extension and a closed Chrome ask to connect Chrome', () => {
    for (const text of [
      NO_EXTENSION,
      'The Browser MCP extension is outdated. Update it: open chrome://extensions, turn on Developer mode and click Update, then accept the new permission Chrome asks for. Steps: https://browsermcp.io',
      "✗ step 1: goto https://example.com — Chrome disconnected from Browser MCP. It reconnects by itself while it's open; meanwhile use a tab of another browser (`tab list`, `browser list`)",
    ])
      expect(classifyOwnBrowserAnswer(error(text))).toEqual({
        kind: 'setup',
        setup: { state: 'not-connected' },
      });
  });

  test('a pending Allow carries the six-digit code, also when one browser is labelled', () => {
    expect(
      classifyOwnBrowserAnswer(
        error("Work: Click Allow in the Browser MCP extension's popup. The code is 482 913"),
      ),
    ).toEqual({ kind: 'setup', setup: { state: 'pairing', code: '482 913' } });
  });

  test('a paused extension asks the user to resume', () => {
    expect(
      classifyOwnBrowserAnswer(
        error('The user paused Browser MCP. Ask them to click Resume in its popup'),
      ),
    ).toEqual({ kind: 'setup', setup: { state: 'paused' } });
  });

  test('Chrome closing after a step already ran is a failure that may have partly run, not setup', () => {
    expect(
      classifyOwnBrowserAnswer(
        error(
          "✓ goto https://example.com\n✗ step 2: click e3 — Chrome disconnected from Browser MCP. It reconnects by itself while it's open",
        ),
      ),
    ).toMatchObject({ kind: 'failed', ran: true });
  });
});

describe('user_computer_browser on the runner', () => {
  test('a working Chrome returns the command output', async () => {
    const { open } = fakeClients(() => ({
      text: '✓ goto https://example.com',
      isError: false,
      images: [],
    }));
    const frame = await dispatchOnce(
      createOwnBrowser(open),
      callOf({ commands: 'goto https://example.com' }),
    );
    expect(frame).toMatchObject({ kind: 'done', text: '✓ goto https://example.com' });
  });

  test('an unconnected Chrome answers with the setup marker and nothing ran', async () => {
    const { open } = fakeClients(() => error(NO_EXTENSION));
    const frame = await dispatchOnce(createOwnBrowser(open), callOf({ commands: 'tab list' }));
    expect(frame).toMatchObject({ kind: 'error', delivery: 'not_delivered' });
    expect(ownBrowserSetupOf(frame?.kind === 'error' ? frame.message : '')).toEqual({
      state: 'not-connected',
    });
  });

  test('a runner without Browser MCP refuses without running anything', async () => {
    const frame = await dispatchOnce(undefined, callOf({ commands: 'tab list' }));
    expect(frame).toMatchObject({ kind: 'error', delivery: 'not_delivered' });
  });

  test('one conversation keeps its Browser MCP session; at most four stay open', async () => {
    const { opened, open } = fakeClients(() => ({ text: '✓', isError: false, images: [] }));
    const browser = createOwnBrowser(open);
    const options = { timeoutMs: 1000, signal: new AbortController().signal };
    await browser.run('own-browser:a', 'tab list', options);
    await browser.run('own-browser:a', 'snapshot -i', options);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.calls).toEqual(['tab list', 'snapshot -i']);
    for (const key of ['b', 'c', 'd', 'e'])
      await browser.run(`own-browser:${key}`, 'tab list', options);
    expect(opened).toHaveLength(5);
    await new Promise((resolve) => setImmediate(resolve));
    expect(opened[0]?.closed).toBe(true);
    await browser.killAll();
    expect(opened.every((record) => record.closed)).toBe(true);
  });
});

describe('the bundled Browser MCP package', () => {
  test('the installed 2.5.0 package verifies against its pinned checksums', () => {
    expect(resolveBrowserMcp()?.entry).toMatch(/@browsermcp\/mcp\/dist\/index\.js$/);
  });

  test('a changed file is refused', () => {
    const install = resolveBrowserMcp();
    expect(install).not.toBeNull();
    const packageDir = dirname(dirname(install?.entry ?? ''));
    const tampered = (path: string) =>
      path === join(packageDir, 'dist/daemon.js')
        ? Buffer.concat([readFileSync(path), Buffer.from('\n')])
        : readFileSync(path);
    expect(verifyBrowserMcpPackage(packageDir, tampered)).toBeNull();
  });
});

describe('which computers offer the user their own Chrome', () => {
  const only = (path: string) => (candidate: string) => candidate === path;

  test('a Linux, Windows or Mac computer with Chrome installed offers it', () => {
    expect(
      userChromeInstalled(
        'linux',
        { PATH: '/usr/local/bin:/usr/bin' },
        '/home/u',
        only('/usr/bin/chromium'),
      ),
    ).toBe(true);
    expect(
      userChromeInstalled(
        'win32',
        { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
        'C:\\Users\\u',
        (path) => path.endsWith('chrome.exe'),
      ),
    ).toBe(true);
    expect(
      userChromeInstalled('darwin', {}, '/Users/u', only('/Applications/Google Chrome.app')),
    ).toBe(true);
  });

  test('a computer without Chrome does not', () => {
    for (const platform of ['linux', 'win32', 'darwin'] as const)
      expect(userChromeInstalled(platform, { PATH: '/usr/bin' }, '/home/u', () => false)).toBe(
        false,
      );
  });
});
