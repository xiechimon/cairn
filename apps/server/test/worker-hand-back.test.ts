import type { ClaimedStep } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { message as messageTable, step as stepTable, todo as todoTable } from '../src/db/schema.js';
import { workerRemoteTools } from '../src/services/machine-claim.js';
import { bootServer, issueApiKey, postProject, seedSessionRoute } from './helpers.js';

async function call(
  app: Hono,
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
  );
}

async function world() {
  const s = bootServer({ claimHoldMs: 250 });
  const plain = await issueApiKey(s);
  const enroll = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: plain,
    body: readyMachine({ teamId: s.team.id, name: 'hand-back-box', cliVersion: '0.1.0' }),
  });
  const { token } = (await enroll.json()) as { token: string };
  seedSessionRoute(s, { provider: 'p', modelId: 'm' });
  const projectId = await postProject(s.app);
  const todoRes = await call(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    body: { title: 'Fix payments checkout button', spec: 'Update checkout flow' },
  });
  const { id: todoId } = (await todoRes.json()) as { id: string };
  await call(s.app, 'POST', `/api/projects/${projectId}/builds`, {
    body: { todoIds: [todoId] },
  });
  const claimRes = await call(s.app, 'POST', '/api/machine/tasks/claim', {
    cred: token,
    body: {},
  });
  const { step } = (await claimRes.json()) as { step: ClaimedStep | null };
  if (!step) throw new Error('no step claimed');
  return { s, token, todoId, step };
}

function relayHandBack(app: Hono, token: string, stepId: string, params: Record<string, unknown>) {
  return call(app, 'POST', `/api/machine/tool/${stepId}`, {
    cred: token,
    body: { name: 'hand_back', params },
  });
}

describe('worker hand_back escape hatch', () => {
  test('only session steps offer hand_back', () => {
    for (const github of [false, true]) {
      expect(workerRemoteTools('session', github, true).map((t) => t.name)).toContain('hand_back');
      for (const kind of ['plan', 'build', 'merge', 'review', 'verify'] as const) {
        expect(workerRemoteTools(kind, github, true).map((t) => t.name)).not.toContain('hand_back');
      }
    }
  });

  test('hands out-of-scope follow-up back to Coordinator with redacted reason and wake step', async () => {
    const { s, token, todoId, step } = await world();
    expect(step.remoteTools?.map((t) => t.name)).toContain('hand_back');

    const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';
    const res = await relayHandBack(s.app, token, step.step.id, {
      reason: `Needs edits in billing-svc outside payments-web ${secret}`,
      followUp: 'Also add webhook signature verification in billing-svc',
    });
    expect(res.status).toBe(200);

    const workerNotes = s.db
      .select()
      .from(messageTable)
      .where(eq(messageTable.conversationId, step.step.buildId))
      .all()
      .map((row) => String(row.content));
    expect(workerNotes.some((line) => line.includes('billing-svc') && !line.includes(secret))).toBe(
      true,
    );

    const wakeSteps = s.db.select().from(stepTable).where(eq(stepTable.kind, 'chief')).all();
    expect(wakeSteps).toHaveLength(1);
    const wakePrompt = wakeSteps[0]?.prompt ?? '';
    expect(wakePrompt).toContain(`[Fix payments checkout button](todo:${todoId})`);
    expect(wakePrompt).toContain('billing-svc');
    expect(wakePrompt).toContain('webhook signature verification');
    expect(wakePrompt).not.toContain(secret);
  });

  test('rejects blank reason and closed tasks cleanly', async () => {
    const { s, token, todoId, step } = await world();
    const blank = await relayHandBack(s.app, token, step.step.id, { reason: '   ' });
    expect(blank.status).toBe(400);

    s.db.update(todoTable).set({ phase: 'closed' }).where(eq(todoTable.id, todoId)).run();
    const closed = await relayHandBack(s.app, token, step.step.id, {
      reason: 'Cross-project follow-up',
    });
    expect(closed.status).toBe(409);
  });
});
