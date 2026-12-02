import {
  AGENT_BROWSER_CONTROL_LEASE_MS,
  type ComputerCall,
  type MachineStreamEvent,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  computer as computerTable,
  machine as machineTable,
  step as stepTable,
} from '../src/db/schema.js';
import { agentBrowserScopeKey } from '../src/services/agent-browser-computer.js';
import { acquireComputerControl } from '../src/services/computer-control.js';
import {
  AGENT_BROWSER_RUNNER_OUTDATED,
  computerScreensOf,
} from '../src/services/computer-screen.js';
import {
  dropComputerWaiters,
  forwardComputerCall,
  receiveComputerFrames,
} from '../src/services/machine-computer.js';
import type { MachineDeps } from '../src/services/machine-deps.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

vi.setConfig({ testTimeout: 30_000 });

const THREAD = 'chief-live-browser-thread';
interface Sent {
  machineId: string;
  call: ComputerCall;
}

const HANDED_BACK =
  'The owner handed the computer back. Take a fresh browser_snapshot before acting.';

let server: TestServer | null = null;
afterEach(() => {
  dropComputerWaiters();
  if (server) computerScreensOf(server).close();
  server?.dispose();
  server = null;
});

function boot(stream = true) {
  const s = bootServer();
  server = s;
  const chiefId = `chief-${s.svc.user.id}-${s.team.id}`;
  for (const id of ['sidecar', 'laptop', 'desk']) {
    s.db
      .insert(machineTable)
      .values({
        id,
        teamId: s.team.id,
        name: id,
        online: true,
        lastSeenAt: 1,
        capabilities: {
          mcpServers: [],
          skills: [],
          ...(id !== 'sidecar'
            ? {
                agentBrowser: true as const,
                ...(stream ? { agentBrowserStream: true as const } : {}),
              }
            : {}),
        },
      })
      .run();
  }
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model', machineId: 'sidecar' });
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
      title: 'live browser',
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
      machineId: 'sidecar',
      status: 'claimed',
      claimedAt: 2,
      prompt: 'work',
      createdAt: 2,
    })
    .run();
  const calls: Sent[] = [];
  for (const id of ['laptop', 'desk'])
    s.machineHub.subscribeMachine(s.team.id, id, (ev: MachineStreamEvent) => {
      if (ev.type === 'computer') calls.push({ machineId: id, call: ev.call });
    });
  const deps: MachineDeps = {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
  };
  return { s, deps, calls, chiefId };
}

function browserRow(s: TestServer, chiefId: string) {
  return s.db
    .select()
    .from(computerTable)
    .where(eq(computerTable.scopeKey, agentBrowserScopeKey(chiefId)))
    .get();
}

async function navigate(s: TestServer, deps: MachineDeps, calls: Sent[], toolCallId: string) {
  const before = calls.length;
  const pending = forwardComputerCall(deps, 'sidecar', 'step-a', {
    computer: true,
    name: 'browser_navigate',
    toolCallId,
    params: { url: 'https://shop.example/' },
  });
  pending.catch(() => {});
  await vi.waitFor(() => expect(calls.length).toBe(before + 1));
  const { machineId, call } = calls.at(-1)!;
  receiveComputerFrames(s.db, s.hub, machineId, call.callId, [
    { kind: 'done', seq: 1, text: 'page', exitCode: 0 },
  ]);
  await pending;
  return machineId;
}

describe('the live agent browser', () => {
  test('a page opened by the agent browser pins a browser computer the owner can see', async () => {
    const { s, deps, calls, chiefId } = boot();
    await navigate(s, deps, calls, 'nav-1');
    const row = browserRow(s, chiefId);
    expect(row).toMatchObject({ kind: 'browser' });
    const listed = (await (await s.app.request('/api/computers')).json()) as {
      computers: unknown[];
    };
    expect(listed.computers).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: row?.id, kind: 'browser' })]),
    );
  });

  test('browser tools are refused while the owner holds the browser, without dispatching', async () => {
    const { s, deps, calls, chiefId } = boot();
    await navigate(s, deps, calls, 'nav-1');
    const row = browserRow(s, chiefId)!;
    acquireComputerControl(s.db, s.machineHub, s.team.id, s.user.id, row.id);
    const sent = calls.length;
    const refused = await forwardComputerCall(deps, 'sidecar', 'step-a', {
      computer: true,
      name: 'browser_snapshot',
      toolCallId: 'snap-1',
      params: {},
    });
    expect(refused.text).toContain('The owner is using the agent browser right now');
    expect(calls.length).toBe(sent);
  });

  test('request_takeover waits on the browser and an expired lease counts as handed back', async () => {
    const { s, deps, calls, chiefId } = boot();
    await navigate(s, deps, calls, 'nav-1');
    const row = browserRow(s, chiefId)!;
    const result = forwardComputerCall(
      deps,
      'sidecar',
      'step-a',
      {
        computer: true,
        name: 'request_takeover',
        toolCallId: 'tk-1',
        params: { reason: 'sign in to the shop' },
      },
      { takeover: { timeoutMs: 60_000, pollMs: 5 } },
    );
    await vi.waitFor(() => expect(browserRow(s, chiefId)?.handoffReason).toBe('model'));
    const lease = acquireComputerControl(s.db, s.machineHub, s.team.id, s.user.id, row.id);
    expect(lease.expiresAt - Date.now()).toBeLessThanOrEqual(AGENT_BROWSER_CONTROL_LEASE_MS);
    s.db
      .update(computerTable)
      .set({ controlLeaseExpiresAt: Date.now() - 1 })
      .where(eq(computerTable.id, row.id))
      .run();
    computerScreensOf(s).sweep();
    expect((await result).text).toBe(HANDED_BACK);
  });

  test('a runner without the stream relay is told to update instead of an empty view', async () => {
    const { s, deps, calls, chiefId } = boot(false);
    await navigate(s, deps, calls, 'nav-1');
    const row = browserRow(s, chiefId)!;
    expect(() => computerScreensOf(s).open(s.team.id, s.user.id, row.id, { kind: 'view' })).toThrow(
      AGENT_BROWSER_RUNNER_OUTDATED,
    );
  });

  test('a live view opened on the browser carries the browser surface to the runner', async () => {
    const { s, deps, calls, chiefId } = boot();
    await navigate(s, deps, calls, 'nav-1');
    const row = browserRow(s, chiefId)!;
    const pushed: MachineStreamEvent[] = [];
    s.machineHub.subscribeMachine(s.team.id, row.machineId, (ev) => pushed.push(ev));
    computerScreensOf(s).open(s.team.id, s.user.id, row.id, { kind: 'view' });
    expect(pushed).toEqual([
      expect.objectContaining({
        type: 'computer.screen',
        channel: expect.objectContaining({ surface: 'browser', kind: 'view' }),
      }),
    ]);
  });

  test('the agent browser moving to another runner resets the live view and control', async () => {
    const { s, deps, calls, chiefId } = boot();
    const firstMachine = await navigate(s, deps, calls, 'nav-1');
    const first = browserRow(s, chiefId)!;
    expect(first.machineId).toBe(firstMachine);
    const other = firstMachine === 'laptop' ? 'desk' : 'laptop';
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, firstMachine)).run();
    expect(await navigate(s, deps, calls, 'nav-2')).toBe(other);
    const moved = browserRow(s, chiefId)!;
    expect(moved.machineId).toBe(other);
    expect(moved.screenGeneration).toBe(first.screenGeneration + 1);
    expect(moved.controlFence).toBe(first.controlFence + 1);
  });
});
