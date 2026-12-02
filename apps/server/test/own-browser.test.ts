import {
  type ComputerCall,
  type ComputerRelayResult,
  formatOwnBrowserSetup,
  type MachineCapabilities,
  type MachineStreamEvent,
  OWN_BROWSER_TOOL,
  OWN_COMPUTER_NO_MAC,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  step as stepTable,
} from '../src/db/schema.js';
import { COORDINATOR_SYSTEM_PROMPT } from '../src/services/chief/prompts.js';
import { chiefTurnContext } from '../src/services/coordinator-steps.js';
import { coordinatorToolDefs } from '../src/services/coordinator-tool-defs.js';
import {
  dropComputerWaiters,
  forwardComputerCall,
  receiveComputerFrames,
} from '../src/services/machine-computer.js';
import type { MachineDeps } from '../src/services/machine-deps.js';
import { ownBrowserOffered } from '../src/services/own-computer.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

vi.setConfig({ testTimeout: 30_000 });

const THREAD = 'chief-own-browser-thread';
const BROWSER_ONLY: MachineCapabilities = {
  mcpServers: [],
  skills: [],
  ownComputerShell: true,
  ownBrowser: true,
};

let server: TestServer | null = null;
afterEach(() => {
  dropComputerWaiters();
  server?.dispose();
  server = null;
});

function world(capabilities: MachineCapabilities = BROWSER_ONLY) {
  const s = bootServer({});
  server = s;
  s.db.insert(machineTable).values({ id: 'sidecar', teamId: s.team.id, name: 'sidecar' }).run();
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model', machineId: 'sidecar' });
  const chiefId = `chief-${s.svc.user.id}-${s.team.id}`;
  s.db
    .insert(chiefTable)
    .values({ id: chiefId, userId: s.svc.user.id, teamId: s.team.id, createdAt: 1 })
    .run();
  s.db
    .insert(chiefThreadTable)
    .values({
      id: THREAD,
      chiefId,
      userId: s.svc.user.id,
      teamId: s.team.id,
      title: THREAD,
      createdAt: 1,
      updatedAt: 1,
      sessionId: '',
      sessionOpenedAt: 1,
    })
    .run();
  s.db
    .insert(stepTable)
    .values({
      id: 'step-1',
      buildId: THREAD,
      kind: 'chief',
      machineId: 'sidecar',
      status: 'claimed',
      prompt: '用我 MacBook 上的 Chrome 打开 example.com',
      ownerMessageIds: ['msg-1'],
      createdAt: 2,
    })
    .run();
  s.db
    .insert(machineTable)
    .values({
      id: 'users-mac',
      teamId: s.team.id,
      name: 'users-mac',
      kind: 'remote',
      online: true,
      capabilities,
    })
    .run();
  const pushed: ComputerCall[] = [];
  s.machineHub.subscribeMachine(s.team.id, 'users-mac', (ev: MachineStreamEvent) => {
    if (ev.type === 'computer') pushed.push(ev.call);
  });
  const deps: MachineDeps = {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
  };
  return { s, deps, pushed };
}

const browse = (commands: unknown, toolCallId = 'tc-b') => ({
  computer: true as const,
  name: OWN_BROWSER_TOOL as typeof OWN_BROWSER_TOOL,
  toolCallId,
  params: { commands },
});

async function until<T>(read: () => T | undefined | null | false): Promise<T> {
  for (let i = 0; i < 400; i += 1) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition never held');
}

describe("the user's own Chrome", () => {
  test('is offered only when the connected Mac reports Browser MCP', () => {
    const w = world();
    expect(ownBrowserOffered(w.deps, THREAD)).toBe(true);
    const names = coordinatorToolDefs({ ownComputer: true, ownBrowser: true }).map((d) => d.name);
    expect(names).toContain(OWN_BROWSER_TOOL);
    expect(names.filter((n) => n === OWN_BROWSER_TOOL)).toHaveLength(1);
    const browserOnlyNames = coordinatorToolDefs({ ownBrowser: true }).map((d) => d.name);
    expect(browserOnlyNames).toContain(OWN_BROWSER_TOOL);
    expect(coordinatorToolDefs({ ownComputer: true }).map((d) => d.name)).not.toContain(
      OWN_BROWSER_TOOL,
    );
    expect(COORDINATOR_SYSTEM_PROMPT).toContain(OWN_BROWSER_TOOL);
  });

  test('surfaces offline owner-browser machines in turn state only when none is online', () => {
    const w = world({ mcpServers: [], skills: [], ownBrowser: true });
    const stepRow = w.s.db.select().from(stepTable).where(eq(stepTable.id, 'step-1')).get()!;
    const threadRow = w.s.db
      .select()
      .from(chiefThreadTable)
      .where(eq(chiefThreadTable.id, THREAD))
      .get()!;
    const onlineCtx = chiefTurnContext(w.deps, stepRow, threadRow, null);
    expect(onlineCtx.instruction).not.toContain('Owner browser (user_computer_browser): offline');

    w.s.machineHub.revokeMachine('users-mac');
    const offlineCtx = chiefTurnContext(w.deps, stepRow, threadRow, null);
    expect(offlineCtx.instruction).toContain('Owner browser (user_computer_browser): offline');
    expect(offlineCtx.instruction).toContain('users-mac');
  });

  test('an older runner without the capability is not offered and is never sent the tool', async () => {
    const w = world({ ...BROWSER_ONLY, ownBrowser: undefined });
    expect(ownBrowserOffered(w.deps, THREAD)).toBe(false);
    const result = await forwardComputerCall(w.deps, 'sidecar', 'step-1', browse('tab list'));
    expect(result.text).toBe(OWN_COMPUTER_NO_MAC);
    expect(w.pushed).toEqual([]);
  });

  test('runs without the Accessibility permission, in one session per conversation', async () => {
    const w = world();
    const pending = forwardComputerCall(
      w.deps,
      'sidecar',
      'step-1',
      browse('goto https://example.com'),
    );
    const call = await until(() => w.pushed.at(-1));
    expect(call.tool).toBe(OWN_BROWSER_TOOL);
    expect(call.scopeKey).toBe(`own-browser:${THREAD}`);
    receiveComputerFrames(w.s.db, w.s.hub, 'users-mac', call.callId, [
      { kind: 'done', seq: 1, text: '✓ goto https://example.com' },
    ]);
    expect((await pending).text).toContain('✓ goto https://example.com');
  });

  test('a setup answer reaches the model with its marker and says nothing ran', async () => {
    const w = world();
    const pending: Promise<ComputerRelayResult> = forwardComputerCall(
      w.deps,
      'sidecar',
      'step-1',
      browse('tab list'),
    );
    const call = await until(() => w.pushed.at(-1));
    receiveComputerFrames(w.s.db, w.s.hub, 'users-mac', call.callId, [
      {
        kind: 'error',
        seq: 1,
        message: formatOwnBrowserSetup({ state: 'pairing', code: '482 913' }),
        delivery: 'not_delivered',
      },
    ]);
    const text = (await pending).text;
    expect(text).toContain('[own-browser-setup: pairing 482 913]');
    expect(text).toContain('the action did not run');
  });

  test('empty commands are refused before anything is dispatched', async () => {
    const w = world();
    for (const commands of ['', '   ', 42, 'x'.repeat(20_001)])
      await expect(
        forwardComputerCall(w.deps, 'sidecar', 'step-1', browse(commands)),
      ).rejects.toThrow(/commands/);
    expect(w.pushed).toEqual([]);
  });
});
