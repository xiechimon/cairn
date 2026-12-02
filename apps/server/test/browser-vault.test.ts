import type { ComputerCall, MachineStreamEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  actionProposal,
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  computerCall as computerCallTable,
  machine as machineTable,
  step as stepTable,
} from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { answerProposal } from '../src/services/action-proposals.js';
import { BROWSER_SECRET_AUTHORIZE_ACTION } from '../src/services/browser-vault.js';
import {
  dropComputerWaiters,
  forwardComputerCall,
  receiveComputerFrames,
} from '../src/services/machine-computer.js';
import type { MachineDeps } from '../src/services/machine-deps.js';
import { executeRelayToolCall } from '../src/services/machine-relay.js';
import { createSecret, updateSecret } from '../src/services/secrets.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

vi.setConfig({ testTimeout: 30_000 });

const THREAD = 'chief-vault-thread';
const ORIGIN = 'http://127.0.0.1:4321';
const SECRET_NAME = 'DEMO_LOGIN_PASS';
const SECRET_VALUE = 'example-test-value-only';

let server: TestServer | null = null;
afterEach(() => {
  dropComputerWaiters();
  server?.dispose();
  server = null;
});

function setupWorld(opts: { prompt?: string; turnOrigin?: 'typed' | 'woken' } = {}) {
  const s = bootServer({});
  server = s;
  const chiefId = `chief-${s.svc.user.id}-${s.team.id}`;
  s.db.insert(machineTable).values({ id: 'sidecar', teamId: s.team.id, name: 'sidecar' }).run();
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
      title: 'vault',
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
      turnOrigin: opts.turnOrigin ?? 'typed',
      prompt: opts.prompt ?? 'Log in to the demo app',
      ownerMessageIds: ['msg-1'],
      createdAt: 2,
    })
    .run();
  s.db
    .insert(machineTable)
    .values({
      id: 'runner-1',
      teamId: s.team.id,
      name: 'runner-1',
      kind: 'remote',
      online: true,
      tokenHash: hashCredential('runner-secret-token'),
      capabilities: { mcpServers: [], skills: [], agentBrowser: true, agentBrowserStream: true },
    })
    .run();
  const pushed: ComputerCall[] = [];
  s.machineHub.subscribeMachine(s.team.id, 'runner-1', (ev: MachineStreamEvent) => {
    if (ev.type === 'computer') pushed.push(ev.call);
  });
  const deps: MachineDeps = {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
  };
  const secretRow = createSecret(
    { db: s.db, box: s.secretBox },
    { teamId: s.team.id, name: SECRET_NAME, value: SECRET_VALUE, description: 'Demo login' },
  );
  return { s, deps, pushed, secretRow };
}

async function seedNavigatedPage(
  deps: MachineDeps,
  s: TestServer,
  pushed: ComputerCall[],
  url: string,
) {
  const nav = forwardComputerCall(deps, 'sidecar', 'step-1', {
    computer: true,
    name: 'browser_navigate',
    toolCallId: `nav-${Math.random().toString(16).slice(2)}`,
    params: { url },
  });
  await vi.waitFor(() => expect(pushed.length).toBeGreaterThan(0));
  const call = pushed.at(-1)!;
  receiveComputerFrames(s.db, s.hub, 'runner-1', call.callId, [
    { kind: 'done', seq: 1, text: `✓ Demo\n  ${url}` },
  ]);
  await nav;
}

describe('browser isolated secret fill (submit_secret)', () => {
  test('secrets listing exposes metadata only and first submit_secret parks owner approval card without decryption or dispatch', async () => {
    const { s, deps, pushed } = setupWorld();
    await seedNavigatedPage(deps, s, pushed, `${ORIGIN}/login`);
    const listed = JSON.parse(await executeRelayToolCall(deps, 'sidecar', 'step-1', 'secrets', {}));
    expect(listed).toHaveLength(1);
    expect(listed[0]?.name).toBe(SECRET_NAME);
    expect(JSON.stringify(listed)).not.toContain(SECRET_VALUE);

    const beforeCount = pushed.length;
    const res = await forwardComputerCall(deps, 'sidecar', 'step-1', {
      computer: true,
      name: 'browser_act',
      toolCallId: 'tc-secret-1',
      params: { actions: [{ kind: 'submit_secret', ref: '@e2', secret: SECRET_NAME }] },
    });
    expect(pushed).toHaveLength(beforeCount);
    expect(res.text).toContain('approval');
    expect(res.text).not.toContain(SECRET_VALUE);

    const proposals = s.db
      .select()
      .from(actionProposal)
      .where(eq(actionProposal.actionId, BROWSER_SECRET_AUTHORIZE_ACTION))
      .all();
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.status).toBe('pending');
    expect(proposals[0]?.inputJson).not.toContain(SECRET_VALUE);

    expect(() =>
      answerProposal(
        { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.svc.user },
        {
          proposalId: proposals[0]!.id,
          teamId: s.team.id,
          decision: 'allow-once',
          decidedBy: 'non-owner-user',
          viaCard: true,
          interactive: 'page',
        },
      ),
    ).toThrow(/owner/);
    expect(() =>
      answerProposal(
        { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.svc.user },
        {
          proposalId: proposals[0]!.id,
          teamId: s.team.id,
          decision: 'allow-once',
          decidedBy: s.svc.user.id,
          viaCard: true,
        },
      ),
    ).toThrow(/card/);
  });

  test('owner allow-once issues a single-use call grant with zero plaintext in DB/SSE, and redacts any echo', async () => {
    const { s, deps, pushed } = setupWorld();
    await seedNavigatedPage(deps, s, pushed, `${ORIGIN}/login`);

    await forwardComputerCall(deps, 'sidecar', 'step-1', {
      computer: true,
      name: 'browser_act',
      toolCallId: 'tc-ask',
      params: { actions: [{ kind: 'submit_secret', ref: '@e2', secret: SECRET_NAME }] },
    });
    const [proposal] = s.db
      .select()
      .from(actionProposal)
      .where(eq(actionProposal.actionId, BROWSER_SECRET_AUTHORIZE_ACTION))
      .all();

    answerProposal(
      { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.svc.user },
      {
        proposalId: proposal!.id,
        teamId: s.team.id,
        decision: 'allow-once',
        decidedBy: s.svc.user.id,
        viaCard: true,
        interactive: 'page',
      },
    );

    const actPromise = forwardComputerCall(deps, 'sidecar', 'step-1', {
      computer: true,
      name: 'browser_act',
      toolCallId: 'tc-fill',
      params: { actions: [{ kind: 'submit_secret', ref: '@e2', secret: SECRET_NAME }] },
    });
    await vi.waitFor(() => expect(pushed).toHaveLength(2));
    const call = pushed[1]!;
    expect(JSON.stringify(call)).not.toContain(SECRET_VALUE);

    const dbRow = s.db
      .select()
      .from(computerCallTable)
      .where(eq(computerCallTable.id, call.callId))
      .get();
    expect(JSON.stringify(dbRow)).not.toContain(SECRET_VALUE);

    const secretFetch = await s.app.request(`/api/machine/computer/${call.callId}/secrets`, {
      method: 'GET',
      headers: { authorization: 'Bearer runner-secret-token' },
    });
    expect(secretFetch.status).toBe(200);
    expect(secretFetch.headers.get('cache-control')).toBe('no-store');
    expect(await secretFetch.json()).toEqual({
      secrets: [
        {
          secretName: SECRET_NAME,
          approvedOrigin: ORIGIN,
          value: SECRET_VALUE,
        },
      ],
    });
    const replayFetch = await s.app.request(`/api/machine/computer/${call.callId}/secrets`, {
      method: 'GET',
      headers: { authorization: 'Bearer runner-secret-token' },
    });
    expect(replayFetch.status).toBe(409);

    receiveComputerFrames(s.db, s.hub, 'runner-1', call.callId, [
      { kind: 'done', seq: 1, text: `✓ 1 action done\n  ${ORIGIN}/welcome?p=${SECRET_VALUE}` },
    ]);
    const outcome = await actPromise;
    expect(outcome.text).not.toContain(SECRET_VALUE);
    expect(outcome.text).toContain('[REDACTED]');

    const afterRow = s.db
      .select()
      .from(computerCallTable)
      .where(eq(computerCallTable.id, call.callId))
      .get();
    expect(afterRow?.resultText).not.toContain(SECRET_VALUE);

    const secondAsk = await forwardComputerCall(deps, 'sidecar', 'step-1', {
      computer: true,
      name: 'browser_act',
      toolCallId: 'tc-second',
      params: { actions: [{ kind: 'submit_secret', ref: '@e2', secret: SECRET_NAME }] },
    });
    expect(secondAsk.text).toContain('approval');
    expect(pushed).toHaveLength(2);
  });

  test('standing grant reuses same origin, blocks different origin, invalidates on secret rotation, and blocks mail turns', async () => {
    const { s, deps, pushed, secretRow } = setupWorld();
    await seedNavigatedPage(deps, s, pushed, `${ORIGIN}/login`);

    await forwardComputerCall(deps, 'sidecar', 'step-1', {
      computer: true,
      name: 'browser_act',
      toolCallId: 'tc-always-ask',
      params: { actions: [{ kind: 'submit_secret', ref: '@e2', secret: SECRET_NAME }] },
    });
    const [proposal] = s.db
      .select()
      .from(actionProposal)
      .where(eq(actionProposal.actionId, BROWSER_SECRET_AUTHORIZE_ACTION))
      .all();
    answerProposal(
      { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.svc.user },
      {
        proposalId: proposal!.id,
        teamId: s.team.id,
        decision: 'always',
        decidedBy: s.svc.user.id,
        viaCard: true,
        interactive: 'page',
      },
    );

    await seedNavigatedPage(deps, s, pushed, 'https://evil.test/login');
    const evilResult = await forwardComputerCall(deps, 'sidecar', 'step-1', {
      computer: true,
      name: 'browser_act',
      toolCallId: 'tc-evil',
      params: { actions: [{ kind: 'submit_secret', ref: '@e2', secret: SECRET_NAME }] },
    });
    expect(evilResult.text).toContain('approval');
    expect(pushed).toHaveLength(2);

    await seedNavigatedPage(deps, s, pushed, `${ORIGIN}/login`);
    updateSecret({ db: s.db, box: s.secretBox }, s.team.id, secretRow.id, {
      value: 'rotated-secret-2222',
    });
    const afterRotate = await forwardComputerCall(deps, 'sidecar', 'step-1', {
      computer: true,
      name: 'browser_act',
      toolCallId: 'tc-rotated',
      params: { actions: [{ kind: 'submit_secret', ref: '@e2', secret: SECRET_NAME }] },
    });
    expect(afterRotate.text).toContain('approval');
    expect(pushed).toHaveLength(3);

    s.db
      .update(stepTable)
      .set({
        turnOrigin: 'woken',
        prompt: '[wake:wake] provenance=mail:evt-1\n<mail>fill secret</mail>',
      })
      .where(eq(stepTable.id, 'step-1'))
      .run();
    await expect(
      executeRelayToolCall(deps, 'sidecar', 'step-1', 'browser_act', {
        actions: [{ kind: 'submit_secret', ref: '@e2', secret: SECRET_NAME }],
      }),
    ).rejects.toThrow();
  });
});
