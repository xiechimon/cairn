import {
  type ComputerCall,
  type ComputerFrame,
  type ComputerTool,
  isComputerBrowserTool,
  type MachineComputerFramesBody,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  createComputerDispatcher,
  NO_COMPUTER_GRANT_MESSAGE,
  NO_COMPUTER_PROVIDER_MESSAGE,
  NO_COMPUTER_SCOPE_MESSAGE,
} from '../src/computer/dispatch.js';
import type { ComputerProvider, ScopedComputerProviders } from '../src/computer/provider.js';

const FAST = { flushMs: 20, heartbeatMs: 5_000, retryBaseMs: 5, retryMaxMs: 20, cairnOrigins: [] };

function fakeClient() {
  const frames: ComputerFrame[] = [];
  return {
    frames,
    client: {
      async computerFrames(_callId: string, body: MachineComputerFramesBody) {
        frames.push(...body.frames);
        return { ok: true as const, cancelled: false };
      },
    },
  };
}

const timeouts: number[] = [];

function fakeProvider(log: string[], label: string, hold?: Promise<void>): ComputerProvider {
  return {
    async execute(request) {
      log.push(`${label}:execute:${request.argv.at(-1)}`);
      await hold;
      return (async function* () {
        yield { kind: 'exit' as const, code: 0 };
      })();
    },
    async listFiles(path) {
      log.push(`${label}:list:${path}`);
      return [{ path: 'a', kind: 'file' as const, size: 1 }];
    },
    async readFile(path, options) {
      log.push(`${label}:read:${path}`);
      if (options?.timeoutMs !== undefined) timeouts.push(options.timeoutMs);
      await hold;
      return 'content';
    },
    async writeFile(path) {
      log.push(`${label}:write:${path}`);
    },
    async killAll() {},
  };
}

function fakeOrb(log: string[], hold?: Promise<void>): ScopedComputerProviders {
  return {
    forScope: (scopeKey) => fakeProvider(log, `orb[${scopeKey}]`, hold),
    async killAll() {
      log.push('orb:killAll');
    },
  };
}

let counter = 0;
function call(
  tool: ComputerTool,
  params: Record<string, unknown>,
  extra: Partial<ComputerCall> = {},
) {
  counter += 1;
  return {
    callId: counter.toString(16).padStart(64, '0'),
    stepId: 'step-1',
    tool,
    params,
    deadlineAt: Date.now() + 60_000,
    ...(tool.startsWith('user_computer_')
      ? {}
      : {
          computerGrant: isComputerBrowserTool(tool) ? ('browser' as const) : ('desktop' as const),
        }),
    ...extra,
  } satisfies ComputerCall;
}

function errorOf(frames: ComputerFrame[]) {
  return frames.find((frame) => frame.kind === 'error');
}

describe('orb routing', () => {
  test.each([
    ['shell', { command: 'ls' }],
    ['list_files', {}],
    ['read_file', { path: 'a' }],
    ['write_file', { path: 'a', content: 'b' }],
  ] as const)(
    '%s with a scope on a daemon without an Orb provider says there is no computer provider',
    async (tool, params) => {
      const fake = fakeClient();
      const dispatcher = createComputerDispatcher({ client: fake.client, ...FAST });
      await dispatcher.dispatch(call(tool, params, { scopeKey: 'chief:c1' }));
      expect(errorOf(fake.frames)).toMatchObject({
        message: NO_COMPUTER_PROVIDER_MESSAGE,
        delivery: 'not_delivered',
      });
    },
  );

  test.each([
    ['shell', { command: 'ls' }, 'desktop'],
    ['read_file', { path: 'a' }, 'desktop'],
    ['desktop_snapshot', {}, 'desktop'],
    ['browser_navigate', { url: 'https://example.com' }, 'browser'],
    ['browser_snapshot', {}, 'browser'],
  ] as const)(
    'an unstamped %s call is refused and never reaches a provider',
    async (tool, params, grant) => {
      const log: string[] = [];
      const fake = fakeClient();
      const dispatcher = createComputerDispatcher({
        client: fake.client,
        orb: fakeOrb(log),
        ...FAST,
      });
      await dispatcher.dispatch(
        call(tool, params, { scopeKey: 'chief:c1', computerGrant: undefined }),
      );
      expect(errorOf(fake.frames)).toMatchObject({
        message: NO_COMPUTER_GRANT_MESSAGE,
        delivery: 'not_delivered',
      });
      expect(log).toEqual([]);
      fake.frames.length = 0;
      const wrong = grant === 'browser' ? ('desktop' as const) : ('browser' as const);
      await dispatcher.dispatch(call(tool, params, { scopeKey: 'chief:c1', computerGrant: wrong }));
      expect(errorOf(fake.frames)).toMatchObject({
        message: NO_COMPUTER_GRANT_MESSAGE,
        delivery: 'not_delivered',
      });
      expect(log).toEqual([]);
    },
  );

  test('an Orb tool without a scope is refused and never reaches a provider', async () => {
    const log: string[] = [];
    const fake = fakeClient();
    const dispatcher = createComputerDispatcher({
      client: fake.client,
      orb: fakeOrb(log),
      host: fakeProvider(log, 'host'),
      ...FAST,
    });
    await dispatcher.dispatch(call('shell', { command: 'ls' }));
    expect(errorOf(fake.frames)).toMatchObject({
      message: NO_COMPUTER_SCOPE_MESSAGE,
      delivery: 'not_delivered',
    });
    expect(log).toEqual([]);
  });

  test('scoped tools go to their scope and user_computer_shell stays on the host', async () => {
    const log: string[] = [];
    const fake = fakeClient();
    const dispatcher = createComputerDispatcher({
      client: fake.client,
      orb: fakeOrb(log),
      host: fakeProvider(log, 'host'),
      ...FAST,
    });
    await dispatcher.dispatch(call('shell', { command: 'ls' }, { scopeKey: 'chief:c1' }));
    await dispatcher.dispatch(call('read_file', { path: 'a' }, { scopeKey: 'chief:c2' }));
    await dispatcher.dispatch(
      call('user_computer_shell', { command: 'pwd' }, { scopeKey: 'chief:c1' }),
    );
    expect(log).toEqual(['orb[chief:c1]:execute:ls', 'orb[chief:c2]:read:a', 'host:execute:pwd']);
  });

  test('desktop screen tools go to the scope provider', async () => {
    const log: string[] = [];
    const fake = fakeClient();
    const dispatcher = createComputerDispatcher({
      client: fake.client,
      orb: fakeOrb(log),
      ...FAST,
    });
    await dispatcher.dispatch(
      call('computer_act', { actions: [{ kind: 'key', key: 'Return' }] }, { scopeKey: 'chief:c1' }),
    );
    expect(errorOf(fake.frames)?.message).not.toBe(NO_COMPUTER_PROVIDER_MESSAGE);
    expect(log[0]).toBe('orb[chief:c1]:execute:Return');
  });
});

describe('file call deadline', () => {
  test('file tools are bounded by the time left before the call deadline', async () => {
    timeouts.length = 0;
    const fake = fakeClient();
    const dispatcher = createComputerDispatcher({ client: fake.client, orb: fakeOrb([]), ...FAST });
    await dispatcher.dispatch(
      call('read_file', { path: 'a' }, { scopeKey: 'chief:c1', deadlineAt: Date.now() + 20_000 }),
    );
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toBeGreaterThan(13_000);
    expect(timeouts[0]).toBeLessThanOrEqual(15_000);
  });
});

describe('call id replay', () => {
  test('a finished safe call with the same id runs again, a finished unsafe call is ignored', async () => {
    const log: string[] = [];
    const fake = fakeClient();
    const dispatcher = createComputerDispatcher({
      client: fake.client,
      orb: fakeOrb(log),
      ...FAST,
    });
    const read = call('read_file', { path: 'a' }, { scopeKey: 'chief:c1' });
    await dispatcher.dispatch(read);
    await dispatcher.dispatch(read);
    const write = call('write_file', { path: 'a', content: 'b' }, { scopeKey: 'chief:c1' });
    await dispatcher.dispatch(write);
    await dispatcher.dispatch(write);
    const shell = call('shell', { command: 'ls' }, { scopeKey: 'chief:c1' });
    await dispatcher.dispatch(shell);
    await dispatcher.dispatch(shell);
    expect(log).toEqual([
      'orb[chief:c1]:read:a',
      'orb[chief:c1]:read:a',
      'orb[chief:c1]:write:a',
      'orb[chief:c1]:execute:ls',
    ]);
  });

  test('a duplicate of a call that is still running is ignored whatever the tool', async () => {
    const log: string[] = [];
    let release: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakeClient();
    const dispatcher = createComputerDispatcher({
      client: fake.client,
      orb: fakeOrb(log, hold),
      ...FAST,
    });
    const read = call('read_file', { path: 'a' }, { scopeKey: 'chief:c1' });
    const first = dispatcher.dispatch(read);
    await dispatcher.dispatch(read);
    release();
    await first;
    expect(log).toEqual(['orb[chief:c1]:read:a']);
    expect(fake.frames.filter((frame) => frame.kind === 'done')).toHaveLength(1);
  });

  test('closing the dispatcher kills commands on the Orb provider too', async () => {
    const log: string[] = [];
    const fake = fakeClient();
    const dispatcher = createComputerDispatcher({
      client: fake.client,
      orb: fakeOrb(log),
      ...FAST,
    });
    await dispatcher.close();
    expect(log).toContain('orb:killAll');
  });
});
