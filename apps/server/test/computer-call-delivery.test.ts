import type { ComputerCall, ComputerFrame, MachineStreamEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createComputerDispatcher } from '../../daemon/src/computer/dispatch.js';
import type { HostScreen } from '../../daemon/src/computer/host-screen.js';
import type { ComputerProvider } from '../../daemon/src/computer/provider.js';
import { MachineApiError } from '../../daemon/src/machine-client.js';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  computerCall as computerCallTable,
  machine as machineTable,
  step as stepTable,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  computerCallId,
  dropComputerWaiters,
  forwardComputerCall,
  receiveComputerFrames,
} from '../src/services/machine-computer.js';
import type { MachineDeps } from '../src/services/machine-deps.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

vi.setConfig({ testTimeout: 30_000 });

const THREAD = 'chief-delivery-thread';
const MAC = 'owner-mac';

let server: TestServer | null = null;
afterEach(() => {
  vi.useRealTimers();
  dropComputerWaiters();
  server?.dispose();
  server = null;
});

function boot(opts: { acknowledges?: boolean; offlineGraceMs?: number; faults?: AckFaults } = {}) {
  const s = bootServer(
    opts.offlineGraceMs === undefined ? {} : { offlineGraceMs: opts.offlineGraceMs },
  );
  server = s;
  s.db
    .insert(machineTable)
    .values({
      id: MAC,
      teamId: s.team.id,
      name: MAC,
      kind: 'local',
      online: true,
      lastSeenAt: 1,
      capabilities: {
        mcpServers: [],
        skills: [],
        ownComputer: true,
        ownComputerShell: true,
        hostPermissions: {
          accessibility: 'granted',
          automation: 'unknown',
          screenRecording: 'granted',
        },
        ...(opts.acknowledges === false ? {} : { computerCallAck: true }),
      },
    })
    .run();
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model', machineId: MAC });
  const chiefId = `chief-${s.svc.user.id}-${s.team.id}`;
  s.db
    .insert(chiefTable)
    .values({ id: chiefId, userId: s.svc.user.id, teamId: s.team.id, createdAt: 1 })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThreadTable)
    .values({
      id: THREAD,
      chiefId,
      userId: s.svc.user.id,
      teamId: s.team.id,
      title: 'delivery',
      createdAt: 1,
      updatedAt: 1,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: 1,
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: null,
      archivedAt: 1,
    })
    .run();
  s.db
    .insert(stepTable)
    .values({
      id: 'step-a',
      buildId: THREAD,
      kind: 'chief',
      machineId: MAC,
      status: 'claimed',
      prompt: 'work',
      createdAt: 2,
    })
    .run();
  const deps: MachineDeps = {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
  };
  return { s, deps, mac: macRunner(s, opts.acknowledges !== false, opts.faults) };
}

function asRunnerError(error: unknown): never {
  if (error instanceof HttpError) {
    throw new MachineApiError(error.status, JSON.stringify({ error: error.message }));
  }
  throw error;
}

interface AckFaults {
  holdAck?: Promise<void>;
  loseAckAnswers?: number;
}

function macRunner(s: TestServer, acknowledges: boolean, faults: AckFaults = {}) {
  const runs: string[] = [];
  const wakeDeps = { machineHub: s.machineHub, convHub: s.convHub, user: s.user };
  let answersToLose = faults.loseAckAnswers ?? 0;
  const post = async (callId: string, frames: ComputerFrame[], acknowledgement?: string) => {
    try {
      return receiveComputerFrames(s.db, s.hub, MAC, callId, frames, wakeDeps, acknowledgement);
    } catch (error) {
      return asRunnerError(error);
    }
  };
  const host: ComputerProvider = {
    async execute(request) {
      runs.push(String(request.argv.at(-1)));
      return (async function* () {
        yield { kind: 'stdout' as const, text: 'shell-output\n' };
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
  const screen: HostScreen = {
    observe: async () => {
      runs.push('observe');
      return { kind: 'done', text: 'screen', images: [] };
    },
    act: async () => ({ kind: 'done', text: 'acted', images: [] }),
    killAll: async () => {},
  };
  const dispatcher = createComputerDispatcher({
    cairnOrigins: [],
    host,
    screen,
    flushMs: 5,
    retryBaseMs: 5,
    retryMaxMs: 20,
    client: {
      computerFrames: (callId, body) => post(callId, body.frames),
      ...(acknowledges
        ? {
            acknowledgeComputerCall: async (callId: string, acknowledgement: string) => {
              await faults.holdAck;
              const answer = await post(callId, [{ kind: 'heartbeat', seq: 1 }], acknowledgement);
              if (answersToLose > 0) {
                answersToLose -= 1;
                throw new TypeError('fetch failed');
              }
              return answer;
            },
          }
        : {}),
    },
  });
  const pushed: string[] = [];
  return {
    runs,
    pushed,
    connect(deliver: (call: ComputerCall) => 'deliver' | 'twice' | 'drop' = () => 'deliver') {
      s.machineHub.subscribeMachine(s.team.id, MAC, (ev: MachineStreamEvent) => {
        if (ev.type !== 'computer') return;
        pushed.push(ev.call.callId);
        const verdict = deliver(ev.call);
        if (verdict === 'drop') return;
        void Promise.resolve()
          .then(() => dispatcher.dispatch(ev.call))
          .then(() => (verdict === 'twice' ? dispatcher.dispatch(ev.call) : undefined));
      });
    },
    loseStream() {
      const connectionId = s.machineHub.connectionId(MAC);
      if (connectionId === undefined) throw new Error('the Mac is not connected');
      s.machineHub.dropConnection(MAC, connectionId, () => {});
    },
    close: () => dispatcher.close(),
  };
}

function hubRunner(s: TestServer, id: string, capabilities: Record<string, true>) {
  s.db
    .insert(machineTable)
    .values({
      id,
      teamId: s.team.id,
      name: id,
      online: true,
      lastSeenAt: 1,
      capabilities: { mcpServers: [], skills: [], computerCallAck: true, ...capabilities },
    })
    .run();
  const calls: ComputerCall[] = [];
  return {
    calls,
    connect() {
      s.machineHub.subscribeMachine(s.team.id, id, (ev: MachineStreamEvent) => {
        if (ev.type === 'computer') calls.push(ev.call);
      });
    },
    loseStream() {
      const connectionId = s.machineHub.connectionId(id);
      if (connectionId === undefined) throw new Error(`${id} is not connected`);
      s.machineHub.dropConnection(id, connectionId, () => {});
    },
    answer(call: ComputerCall, text: string) {
      receiveComputerFrames(s.db, s.hub, id, call.callId, [
        { kind: 'heartbeat', seq: 1 },
        { kind: 'done', seq: 2, text, exitCode: 0 },
      ]);
    },
  };
}

function run(deps: MachineDeps, toolCallId: string, command: string, timeoutMs = 60_000) {
  return forwardComputerCall(deps, MAC, 'step-a', {
    computer: true,
    name: 'user_computer_shell',
    toolCallId,
    params: { command, timeoutMs },
  });
}

function row(s: TestServer, toolCallId: string) {
  const found = s.db
    .select()
    .from(computerCallTable)
    .where(eq(computerCallTable.id, computerCallId('step-a', toolCallId)))
    .get();
  if (!found) throw new Error(`no computer_call row for ${toolCallId}`);
  return found;
}

function useFakeClock() {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
}

describe('a computer call reaches a Mac that acknowledges calls', () => {
  test('a call dispatched while the Mac is reconnecting runs once the Mac is back, within its deadline', async () => {
    const { s, deps, mac } = boot();
    mac.connect();
    mac.loseStream();
    const answer = run(deps, 'tc-away', 'echo while-away');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mac.runs).toEqual([]);

    mac.connect();
    const result = await answer;
    expect(result.text).toContain('shell-output');
    expect(mac.runs).toEqual(['echo while-away']);
    expect(row(s, 'tc-away').state).toBe('done');
    await mac.close();
  });

  test('a push lost on a live connection is pushed again and runs exactly once', async () => {
    useFakeClock();
    const { s, deps, mac } = boot();
    let first = true;
    mac.connect(() => {
      if (!first) return 'deliver';
      first = false;
      return 'drop';
    });
    const answer = run(deps, 'tc-lost', 'echo lost-once');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mac.runs).toEqual([]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(mac.runs).toEqual(['echo lost-once']);
    expect((await answer).text).toContain('shell-output');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mac.pushed).toHaveLength(2);
    expect(mac.runs).toEqual(['echo lost-once']);
    expect(row(s, 'tc-lost').state).toBe('done');
    await mac.close();
  });

  test('a call that reaches the Mac twice, or whose Mac reconnects while it runs, runs once', async () => {
    const { s, deps, mac } = boot();
    mac.connect(() => 'twice');
    const observed = forwardComputerCall(deps, MAC, 'step-a', {
      computer: true,
      name: 'user_computer_observe',
      toolCallId: 'tc-observe',
      params: {},
    });
    expect((await observed).text).toContain('screen');
    const shell = run(deps, 'tc-twice', 'echo twice');
    mac.connect(() => 'twice');
    expect((await shell).text).toContain('shell-output');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mac.runs).toEqual(['observe', 'echo twice']);
    expect(row(s, 'tc-twice').state).toBe('done');
    await mac.close();
  });

  test('a call whose deadline passed while the Mac was away is not sent when it reconnects; a live one is', async () => {
    useFakeClock();
    const { s, deps, mac } = boot();
    mac.connect(() => 'drop');
    const expired = run(deps, 'tc-expired', 'echo too-late', 1_000);
    await vi.advanceTimersByTimeAsync(32_000);
    expect((await expired).text).toContain('the action did not run');
    expect(row(s, 'tc-expired')).toMatchObject({ state: 'error', errorDelivery: 'not_delivered' });

    const live = run(deps, 'tc-live', 'echo in-time');
    await vi.advanceTimersByTimeAsync(1_000);
    mac.pushed.length = 0;
    mac.connect();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mac.pushed).toEqual([computerCallId('step-a', 'tc-live')]);
    expect(mac.runs).toEqual(['echo in-time']);
    expect((await live).text).toContain('shell-output');
    await mac.close();
  });

  test('a held call ends as not delivered soon after the Mac’s reconnect grace runs out', async () => {
    useFakeClock();
    const { s, deps, mac } = boot({ offlineGraceMs: 5_000 });
    mac.connect();
    mac.loseStream();
    const answer = run(deps, 'tc-gone', 'echo never');
    await vi.advanceTimersByTimeAsync(16_000);
    const result = await answer;
    expect(result.text).toContain('the computer is not connected');
    expect(result.text).toContain('the action did not run');
    expect(row(s, 'tc-gone')).toMatchObject({ state: 'error', errorDelivery: 'not_delivered' });
    mac.connect();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mac.pushed).toEqual([]);
    expect(mac.runs).toEqual([]);
    await mac.close();
  });
});

describe('the acknowledgement belongs to the runner process that made it', () => {
  test('a call that reaches an old and a new runner process on the same Mac runs once', async () => {
    let releaseOld: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const { s, deps, mac: oldProcess } = boot({ faults: { holdAck: held } });
    oldProcess.connect();
    const answer = run(deps, 'tc-two', 'echo two-processes');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const newProcess = macRunner(s, true);
    newProcess.connect();
    expect((await answer).text).toContain('shell-output');
    releaseOld();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(newProcess.runs).toEqual(['echo two-processes']);
    expect(oldProcess.runs).toEqual([]);
    await oldProcess.close();
    await newProcess.close();
  });

  test('a runner whose acknowledgement landed but whose answer was lost asks again and runs the call once', async () => {
    const { s, deps, mac } = boot({ faults: { loseAckAnswers: 1 } });
    mac.connect();
    const result = await run(deps, 'tc-lost-answer', 'echo answer-lost');
    expect(result.text).toContain('shell-output');
    expect(mac.runs).toEqual(['echo answer-lost']);
    expect(row(s, 'tc-lost-answer').state).toBe('done');
    await mac.close();
  });

  test('a repeated acknowledgement for a call that already ended is refused', async () => {
    const { s, deps, mac } = boot();
    mac.connect(() => 'drop');
    void run(deps, 'tc-ended', 'echo ended').catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    const id = computerCallId('step-a', 'tc-ended');
    const ack = () =>
      receiveComputerFrames(
        s.db,
        s.hub,
        MAC,
        id,
        [{ kind: 'heartbeat', seq: 1 }],
        undefined,
        'runner-a',
      );
    expect(ack()).toEqual({ ok: true, cancelled: false });
    expect(ack()).toEqual({ ok: true, cancelled: false });
    s.db
      .update(computerCallTable)
      .set({ state: 'interrupted', finishedAt: Date.now() })
      .where(eq(computerCallTable.id, id))
      .run();
    expect(ack).toThrow(expect.objectContaining({ status: 409 }));
    await mac.close();
  });
});

describe('every way a call picks its computer holds it for a runner that is reconnecting', () => {
  test('the Coordinator’s computer, both the first call that pins it and a later one', async () => {
    const { deps } = boot();
    const desk = hubRunner(server as TestServer, 'desk', { computer: true });
    desk.connect();
    desk.loseStream();
    const observe = (toolCallId: string) =>
      forwardComputerCall(deps, MAC, 'step-a', {
        computer: true,
        name: 'computer_observe',
        toolCallId,
        params: {},
      });
    const first = observe('tc-desk-1');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(desk.calls).toEqual([]);
    desk.connect();
    await vi.waitFor(() => expect(desk.calls).toHaveLength(1));
    desk.answer(desk.calls[0] as ComputerCall, 'first screen');
    expect((await first).text).toContain('first screen');

    desk.loseStream();
    const second = observe('tc-desk-2');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(desk.calls).toHaveLength(1);
    desk.connect();
    await vi.waitFor(() => expect(desk.calls).toHaveLength(2));
    desk.answer(desk.calls[1] as ComputerCall, 'second screen');
    expect((await second).text).toContain('second screen');
  });

  test('the agent browser', async () => {
    const { deps } = boot();
    const robot = hubRunner(server as TestServer, 'robot', { agentBrowser: true });
    robot.connect();
    robot.loseStream();
    const navigate = forwardComputerCall(deps, MAC, 'step-a', {
      computer: true,
      name: 'browser_navigate',
      toolCallId: 'tc-nav',
      params: { url: 'https://shop.example/' },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(robot.calls).toEqual([]);
    robot.connect();
    await vi.waitFor(() => expect(robot.calls).toHaveLength(1));
    robot.answer(robot.calls[0] as ComputerCall, 'the shop page');
    expect((await navigate).text).toContain('the shop page');
  });
});

describe('a Mac whose runner does not acknowledge calls', () => {
  test('gets one push, as before, and nothing is pushed again', async () => {
    useFakeClock();
    const { deps, mac } = boot({ acknowledges: false });
    mac.connect(() => 'drop');
    void run(deps, 'tc-old', 'echo old-runner').catch(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    mac.connect();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mac.pushed).toHaveLength(1);
    expect(mac.runs).toEqual([]);
    await mac.close();
  });
});
