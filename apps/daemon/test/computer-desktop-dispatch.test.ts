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

function fakeProvider(log: string[], label: string, hold?: Promise<void>): ComputerProvider {
  return {
    async execute(request) {
      log.push(`${label}:execute:${request.argv.at(-1)}`);
      await hold;
      return (async function* () {
        yield { kind: 'exit' as const, code: 0 };
      })();
    },
    async listFiles() {
      return [];
    },
    async readFile() {
      return '';
    },
    async writeFile() {},
    async killAll() {},
  };
}

function fakeComputer(log: string[], hold?: Promise<void>): ScopedComputerProviders {
  return {
    forScope: (scopeKey) => fakeProvider(log, `computer[${scopeKey}]`, hold),
    async killAll() {
      log.push('computer:killAll');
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

describe('desktop routing', () => {
  test.each([
    ['computer_observe', {}],
    ['computer_act', { actions: [{ kind: 'key', key: 'Return' }] }],
    ['desktop_snapshot', {}],
    ['desktop_act', { actions: [{ kind: 'click', ref: '@e1' }] }],
  ] as const)(
    '%s with a scope on a daemon without a computer provider says there is no computer provider',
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
    ['shell', { command: 'ls' }],
    ['list_files', {}],
    ['read_file', { path: 'a' }],
    ['write_file', { path: 'a', content: 'b' }],
  ] as const)(
    'legacy VM tool %s is refused even when a scoped computer provider is configured',
    async (tool, params) => {
      const log: string[] = [];
      const fake = fakeClient();
      const dispatcher = createComputerDispatcher({
        client: fake.client,
        computer: fakeComputer(log),
        ...FAST,
      });
      await dispatcher.dispatch(call(tool, params, { scopeKey: 'chief:c1' }));
      expect(errorOf(fake.frames)).toMatchObject({
        message: NO_COMPUTER_PROVIDER_MESSAGE,
        delivery: 'not_delivered',
      });
      expect(log).toEqual([]);
    },
  );

  test.each([
    ['computer_observe', {}, 'desktop'],
    ['computer_act', { actions: [{ kind: 'key', key: 'Return' }] }, 'desktop'],
    ['desktop_snapshot', {}, 'desktop'],
    ['desktop_act', { actions: [{ kind: 'click', ref: '@e1' }] }, 'desktop'],
    ['browser_navigate', { url: 'https://example.com' }, 'browser'],
    ['browser_snapshot', {}, 'browser'],
  ] as const)(
    'an unstamped %s call is refused and never reaches a provider',
    async (tool, params, grant) => {
      const log: string[] = [];
      const fake = fakeClient();
      const dispatcher = createComputerDispatcher({
        client: fake.client,
        computer: fakeComputer(log),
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

  test('a desktop tool without a scope is refused and never reaches a provider', async () => {
    const log: string[] = [];
    const fake = fakeClient();
    const dispatcher = createComputerDispatcher({
      client: fake.client,
      computer: fakeComputer(log),
      host: fakeProvider(log, 'host'),
      ...FAST,
    });
    await dispatcher.dispatch(call('computer_observe', {}));
    expect(errorOf(fake.frames)).toMatchObject({
      message: NO_COMPUTER_SCOPE_MESSAGE,
      delivery: 'not_delivered',
    });
    expect(log).toEqual([]);
  });

  test('scoped desktop tools go to their scope and user_computer_shell stays on the host', async () => {
    const log: string[] = [];
    const fake = fakeClient();
    const dispatcher = createComputerDispatcher({
      client: fake.client,
      computer: fakeComputer(log),
      host: fakeProvider(log, 'host'),
      ...FAST,
    });
    await dispatcher.dispatch(
      call('computer_act', { actions: [{ kind: 'key', key: 'Return' }] }, { scopeKey: 'chief:c1' }),
    );
    await dispatcher.dispatch(call('computer_observe', {}, { scopeKey: 'chief:c2' }));
    await dispatcher.dispatch(
      call('user_computer_shell', { command: 'pwd' }, { scopeKey: 'chief:c1' }),
    );
    expect(log).toEqual([
      'computer[chief:c1]:execute:Return',
      expect.stringContaining('computer[chief:c1]:execute:'),
      expect.stringContaining('computer[chief:c2]:execute:'),
      'host:execute:pwd',
    ]);
  });

  test('desktop screen tools go to the scope provider', async () => {
    const log: string[] = [];
    const fake = fakeClient();
    const dispatcher = createComputerDispatcher({
      client: fake.client,
      computer: fakeComputer(log),
      ...FAST,
    });
    await dispatcher.dispatch(
      call('computer_act', { actions: [{ kind: 'key', key: 'Return' }] }, { scopeKey: 'chief:c1' }),
    );
    expect(errorOf(fake.frames)?.message).not.toBe(NO_COMPUTER_PROVIDER_MESSAGE);
    expect(log[0]).toBe('computer[chief:c1]:execute:Return');
  });
});

describe('call id replay', () => {
  test('a finished safe call with the same id runs again, a finished unsafe call is ignored', async () => {
    const log: string[] = [];
    const fake = fakeClient();
    const dispatcher = createComputerDispatcher({
      client: fake.client,
      computer: fakeComputer(log),
      ...FAST,
    });
    const observe = call('computer_observe', {}, { scopeKey: 'chief:c1' });
    await dispatcher.dispatch(observe);
    await dispatcher.dispatch(observe);
    const act = call(
      'computer_act',
      { actions: [{ kind: 'key', key: 'Return' }] },
      { scopeKey: 'chief:c1' },
    );
    await dispatcher.dispatch(act);
    await dispatcher.dispatch(act);
    expect(log).toHaveLength(4);
    expect(log[2]).toBe('computer[chief:c1]:execute:Return');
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
      computer: fakeComputer(log, hold),
      ...FAST,
    });
    const observe = call('computer_observe', {}, { scopeKey: 'chief:c1' });
    const first = dispatcher.dispatch(observe);
    await dispatcher.dispatch(observe);
    release();
    await first;
    expect(log).toHaveLength(1);
    expect(
      fake.frames.filter((frame) => frame.kind === 'done' || frame.kind === 'error'),
    ).toHaveLength(1);
  });

  test('closing the dispatcher kills commands on the scoped computer provider too', async () => {
    const log: string[] = [];
    const fake = fakeClient();
    const dispatcher = createComputerDispatcher({
      client: fake.client,
      computer: fakeComputer(log),
      ...FAST,
    });
    await dispatcher.close();
    expect(log).toContain('computer:killAll');
  });
});
