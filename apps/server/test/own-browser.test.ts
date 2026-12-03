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
  attachment as attachmentTable,
  chiefMessage as chiefMessageTable,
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

  test("a screenshot of the user's Chrome reaches the chat with one attach_file call", async () => {
    const w = world();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
    const pending = forwardComputerCall(w.deps, 'sidecar', 'step-1', browse('screenshot'));
    const call = await until(() => w.pushed.at(-1));
    receiveComputerFrames(w.s.db, w.s.hub, 'users-mac', call.callId, [
      {
        kind: 'done',
        seq: 1,
        text: 'screenshot — 2940×1332 JPEG',
        images: [{ data: jpeg.toString('base64'), mimeType: 'image/jpeg' }],
      },
    ]);
    const shot = await pending;
    expect(shot.images).toHaveLength(1);
    const handle = /attach_file \{"image": "([^"]+)"\}/.exec(shot.text)?.[1];
    expect(handle).toBeDefined();
    const pushedBefore = w.pushed.length;

    const attached = await forwardComputerCall(w.deps, 'sidecar', 'step-1', {
      computer: true,
      name: 'attach_file',
      toolCallId: 'tc-attach',
      params: { image: handle, caption: 'Chrome' },
    });

    expect(w.pushed).toHaveLength(pushedBefore);
    const { key } = JSON.parse(attached.text) as { key: string };
    const row = w.s.db
      .select()
      .from(attachmentTable)
      .all()
      .find((r) => r.storageKey === key);
    expect(row).toMatchObject({ mimeType: 'image/jpeg', status: 'ready', scope: 'message' });
    const reply = w.s.db
      .select()
      .from(chiefMessageTable)
      .where(eq(chiefMessageTable.id, 'attachment-output-step-1'))
      .get();
    expect(reply?.content).toBe(`![Chrome](attachment:${key})`);

    await forwardComputerCall(w.deps, 'sidecar', 'step-1', {
      computer: true,
      name: 'attach_file',
      toolCallId: 'tc-attach',
      params: { image: handle, caption: 'Chrome' },
    });
    expect(w.s.db.select().from(attachmentTable).all()).toHaveLength(1);
    expect(
      w.s.db
        .select()
        .from(chiefMessageTable)
        .where(eq(chiefMessageTable.id, 'attachment-output-step-1'))
        .get()?.content,
    ).toBe(`![Chrome](attachment:${key})`);
  });

  test('attach_file never shows an image from another conversation', async () => {
    const w = world();
    const pending = forwardComputerCall(w.deps, 'sidecar', 'step-1', browse('screenshot'));
    const call = await until(() => w.pushed.at(-1));
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
      'hex',
    );
    receiveComputerFrames(w.s.db, w.s.hub, 'users-mac', call.callId, [
      {
        kind: 'done',
        seq: 1,
        text: 'shot',
        images: [{ data: png.toString('base64'), mimeType: 'image/png' }],
      },
    ]);
    const handle = /attach_file \{"image": "([^"]+)"\}/.exec((await pending).text)?.[1];
    w.s.db
      .insert(chiefThreadTable)
      .values({
        id: 'chief-other-thread',
        chiefId: `chief-${w.s.svc.user.id}-${w.s.team.id}`,
        userId: w.s.svc.user.id,
        teamId: w.s.team.id,
        projectId: 'proj-other',
        title: 'other',
        createdAt: 3,
        updatedAt: 3,
        sessionId: '',
        sessionOpenedAt: 3,
      })
      .run();
    w.s.db
      .insert(stepTable)
      .values({
        id: 'step-other',
        buildId: 'chief-other-thread',
        kind: 'chief',
        machineId: 'sidecar',
        status: 'claimed',
        prompt: 'show me',
        ownerMessageIds: ['msg-2'],
        createdAt: 4,
      })
      .run();
    const result = await forwardComputerCall(w.deps, 'sidecar', 'step-other', {
      computer: true,
      name: 'attach_file',
      toolCallId: 'tc-steal',
      params: { image: handle },
    });
    expect(result.text).toMatch(/no image/i);
    expect(w.s.db.select().from(attachmentTable).all()).toEqual([]);
  });
});
