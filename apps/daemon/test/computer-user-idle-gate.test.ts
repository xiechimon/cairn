import type { ComputerCall, ComputerFrame } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { createComputerDispatcher } from '../src/computer/dispatch.js';
import type { HostScreen, ScreenOutcome } from '../src/computer/host-screen.js';
import {
  actionNeedsRealInput,
  parseDarwinIdleMs,
  USER_IDLE_THRESHOLD_MS,
  type UserIdleProbe,
  waitForUserIdle,
} from '../src/computer/user-idle.js';

const finished: ScreenOutcome = { kind: 'done', text: 'ran', images: [] };

function clock() {
  let at = 1_000_000;
  return {
    now: () => at,
    sleep: async (ms: number) => {
      at += ms;
    },
  };
}

function typedAgo(idleAtStart: number, clockNow: () => number, startedAt: number): UserIdleProbe {
  return { idleMs: async () => idleAtStart + (clockNow() - startedAt) };
}

describe('the user idle gate', () => {
  test('runs at once when the person has been away for 5 seconds', async () => {
    const time = clock();
    const outcome = await waitForUserIdle({
      probe: { idleMs: async () => 9_000 },
      deadlineAt: time.now() + 60_000,
      ...time,
    });
    expect(outcome).toBe('idle');
  });

  test('waits until 5 seconds after the last keystroke', async () => {
    const time = clock();
    const startedAt = time.now();
    const outcome = await waitForUserIdle({
      probe: typedAgo(2_000, time.now, startedAt),
      deadlineAt: startedAt + 60_000,
      ...time,
    });
    expect(outcome).toBe('idle');
    expect(time.now() - startedAt).toBeGreaterThanOrEqual(USER_IDLE_THRESHOLD_MS - 2_000);
    expect(time.now() - startedAt).toBeLessThan(USER_IDLE_THRESHOLD_MS);
  });

  test('gives up at the deadline while the person keeps typing', async () => {
    const time = clock();
    const startedAt = time.now();
    const outcome = await waitForUserIdle({
      probe: { idleMs: async () => 100 },
      deadlineAt: startedAt + 20_000,
      ...time,
    });
    expect(outcome).toBe('busy');
    expect(time.now() - startedAt).toBeLessThanOrEqual(20_000);
  });

  test('a machine whose idle time cannot be read is treated as idle', async () => {
    const time = clock();
    const outcome = await waitForUserIdle({
      probe: { idleMs: async () => null },
      deadlineAt: time.now() + 60_000,
      ...time,
    });
    expect(outcome).toBe('idle');
  });

  test('reads the macOS HID idle time from ioreg', () => {
    expect(parseDarwinIdleMs('    | |   "HIDIdleTime" = 2500000000\n')).toBe(2500);
    expect(parseDarwinIdleMs('nothing here')).toBeNull();
  });

  test('only pointer and keyboard actions wait; accessibility actions never do', () => {
    expect(
      actionNeedsRealInput('user_computer_act', { actions: [{ kind: 'key', key: 'a' }] }),
    ).toBe(true);
    expect(
      actionNeedsRealInput('user_computer_act', {
        actions: [{ kind: 'type', element: 1, text: 'x' }],
      }),
    ).toBe(true);
    expect(
      actionNeedsRealInput('user_computer_act', { actions: [{ kind: 'click', element: 3 }] }),
    ).toBe(false);
    expect(
      actionNeedsRealInput('user_computer_act', {
        actions: [{ kind: 'set', element: 3, value: 'x' }],
      }),
    ).toBe(false);
    expect(
      actionNeedsRealInput('user_computer_act', { actions: [{ kind: 'menu', path: ['File'] }] }),
    ).toBe(false);
    expect(
      actionNeedsRealInput('user_computer_observe', { actions: [{ kind: 'key', key: 'a' }] }),
    ).toBe(false);
    expect(actionNeedsRealInput('computer_act', {})).toBe(true);
  });
});

describe('dispatch with the person at the machine', () => {
  const call = (actions: unknown[]): ComputerCall => ({
    callId: 'b'.repeat(64),
    stepId: 'idle-step',
    tool: 'user_computer_act',
    params: { app: 'notes', actions },
    deadlineAt: Date.now() + 60_000,
  });

  function setup(probe: UserIdleProbe, waitMs: number) {
    const frames: ComputerFrame[] = [];
    const screen: HostScreen = {
      observe: vi.fn(async () => finished),
      act: vi.fn(async () => finished),
      killAll: vi.fn(async () => {}),
    };
    const dispatcher = createComputerDispatcher({
      cairnOrigins: [],
      client: {
        computerFrames: async (_id, body) => {
          frames.push(...body.frames);
          return { ok: true, cancelled: false };
        },
      },
      screen,
      userIdle: { probe, maxWaitMs: waitMs, sleep: async () => {} },
      heartbeatMs: 10,
    });
    return { dispatcher, frames, screen };
  }

  test('a keystroke while the person is typing ends "not run" and touches nothing', async () => {
    const { dispatcher, frames, screen } = setup({ idleMs: async () => 50 }, 0);
    await dispatcher.dispatch(call([{ kind: 'key', key: 'return' }]));
    expect(screen.act).not.toHaveBeenCalled();
    expect(frames.at(-1)).toMatchObject({ kind: 'error', delivery: 'not_delivered' });
    expect(JSON.stringify(frames.at(-1))).toContain('you were using this computer');
    await dispatcher.close();
  });

  test('an accessibility click runs while the person is typing', async () => {
    const { dispatcher, frames, screen } = setup({ idleMs: async () => 50 }, 0);
    await dispatcher.dispatch(call([{ kind: 'click', element: 2 }]));
    expect(screen.act).toHaveBeenCalledOnce();
    expect(frames.at(-1)).toMatchObject({ kind: 'done' });
    await dispatcher.close();
  });

  test('a keystroke runs once the person has been away', async () => {
    const { dispatcher, screen } = setup({ idleMs: async () => 8_000 }, 0);
    await dispatcher.dispatch(call([{ kind: 'key', key: 'return' }]));
    expect(screen.act).toHaveBeenCalledOnce();
    await dispatcher.close();
  });
});
