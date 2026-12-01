import type { ComputerCall, MachineStreamEvent } from '@cairn/shared';
import { MCP_CATALOG } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  step as stepTable,
} from '../src/db/schema.js';
import {
  dropComputerWaiters,
  forwardComputerCall,
  receiveComputerFrames,
} from '../src/services/machine-computer.js';
import type { MachineDeps } from '../src/services/machine-deps.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

vi.setConfig({ testTimeout: 30_000 });

const THREAD = 'chief-routing-thread';

let server: TestServer | null = null;
afterEach(() => {
  dropComputerWaiters();
  server?.dispose();
  server = null;
});

function boot(): { s: TestServer; deps: MachineDeps } {
  const s = bootServer();
  server = s;
  s.db
    .insert(machineTable)
    .values({
      id: 'sidecar',
      teamId: s.team.id,
      name: 'sidecar',
      online: true,
      lastSeenAt: 1,
      capabilities: { mcpServers: [], skills: [] },
    })
    .run();
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model', machineId: 'sidecar' });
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
      title: 'routing',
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
  return { s, deps };
}

function enroll(s: TestServer, id: string, kind: 'local' | 'remote', agentBrowser: boolean) {
  s.db
    .insert(machineTable)
    .values({
      id,
      teamId: s.team.id,
      name: id,
      online: true,
      lastSeenAt: 1,
      kind,
      capabilities: {
        mcpServers: [],
        skills: [],
        ...(agentBrowser ? { agentBrowser: true as const } : {}),
      },
    })
    .run();
}

async function navigateOn(s: TestServer, deps: MachineDeps, machineId: string) {
  const calls: ComputerCall[] = [];
  s.machineHub.subscribeMachine(s.team.id, machineId, (ev: MachineStreamEvent) => {
    if (ev.type === 'computer') calls.push(ev.call);
  });
  const pending = forwardComputerCall(deps, 'sidecar', 'step-a', {
    computer: true,
    name: 'browser_navigate',
    toolCallId: 'route',
    params: { url: 'https://example.com' },
  });
  pending.catch(() => {});
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  receiveComputerFrames(s.db, s.hub, machineId, calls[0]!.callId, [
    { kind: 'done', seq: 1, text: 'page', exitCode: 0 },
  ]);
  await pending;
  return calls[0]!;
}

describe('browser calls on any enrolled computer that reports its own Chrome', () => {
  test('the owner’s Chrome is used with no Settings switch on', async () => {
    const { s, deps } = boot();
    enroll(s, 'mini', 'local', true);
    expect((await navigateOn(s, deps, 'mini')).agentBrowser).toBe('agent-browser');
  });

  test('a computer the server does not run on is used the same way', async () => {
    const { s, deps } = boot();
    enroll(s, 'air', 'remote', true);
    expect((await navigateOn(s, deps, 'air')).agentBrowser).toBe('agent-browser');
  });

  test('a runner that does not report its own Chrome is sent no browser call and no second browser runs', async () => {
    const { s, deps } = boot();
    enroll(s, 'old', 'local', false);
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          computer: true,
          ...({ browser: true } as object),
        },
      })
      .where(eq(machineTable.id, 'old'))
      .run();
    const calls: ComputerCall[] = [];
    s.machineHub.subscribeMachine(s.team.id, 'old', (ev: MachineStreamEvent) => {
      if (ev.type === 'computer') calls.push(ev.call);
    });
    await expect(
      forwardComputerCall(deps, 'sidecar', 'step-a', {
        computer: true,
        name: 'browser_navigate',
        toolCallId: 'route',
        params: { url: 'https://example.com' },
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(calls).toEqual([]);
  });

  test('Settings no longer offers a Browser MCP connector', () => {
    expect(MCP_CATALOG.map((entry) => entry.id)).not.toContain('browsermcp');
  });
});
