import { conversationMessagesResponseSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { message } from '../src/db/schema.js';
import { bootServer, issueApiKey, machineIdByName, openConvStream, seedRoute } from './helpers.js';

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

describe('Devin live stream persistence across F5 and remote clock skew', () => {
  test('persists active step progress across assistant prose and F5 reload, then clears on done', async () => {
    const s = bootServer({ claimHoldMs: 200, pingIntervalMs: 3_600_000 });
    const key = await issueApiKey(s);
    const enrollRes = await call(s.app, 'POST', '/api/machine/enroll', {
      cred: key,
      body: readyMachine({
        teamId: s.team.id,
        name: 'tw-dev',
        cliVersion: '0.1.0',
        capabilities: {
          mcpServers: [],
          skills: [],
          devin: { installed: true, version: '3000.16.11' },
        },
      }),
    });
    const { token } = (await enrollRes.json()) as { token: string };
    const machineId = machineIdByName(s, 'tw-dev');
    seedRoute(s, 'session', { provider: 'stub-gw', modelId: 'stub-model', machineId });

    const projectRes = await call(s.app, 'POST', '/api/projects', {
      body: { name: 'Demo', teamId: s.team.id },
    });
    expect(projectRes.status).toBe(201);
    const project = (await projectRes.json()) as { id: string };

    const todoRes = await call(s.app, 'POST', `/api/projects/${project.id}/todos`, {
      body: { title: 'Devin F5 task', spec: 'Run probe' },
    });
    expect(todoRes.status).toBe(201);
    const todo = (await todoRes.json()) as { id: string };

    const startRes = await call(s.app, 'POST', `/api/projects/${project.id}/builds`, {
      body: { todoIds: [todo.id] },
    });
    expect(startRes.status).toBe(201);
    const { builds } = (await startRes.json()) as { builds: [{ id: string }] };
    const build = builds[0];

    const claimRes = await call(s.app, 'POST', '/api/machine/tasks/claim', {
      cred: token,
      body: {},
    });
    expect(claimRes.status).toBe(200);
    const claimBody = (await claimRes.json()) as {
      step: { step: { id: string; createdAt: number }; generation?: number } | null;
    };
    expect(claimBody.step).not.toBeNull();
    const stepId = claimBody.step!.step.id;
    const gen = claimBody.step!.generation;
    const qs = gen !== undefined ? `?generation=${gen}` : '';

    const activityRes = await call(s.app, 'POST', `/api/machine/tool/${stepId}${qs}`, {
      cred: token,
      body: {
        kind: 'activity',
        activity: {
          phase: 'tool',
          tool: 'read',
          tokens: { input: 120, output: 323 },
          contextTokens: 443,
        },
      },
    });
    expect(activityRes.status).toBe(200);

    const streamBeforeProse = await openConvStream(s.app, build.id);
    const replay = await streamBeforeProse.next((ev) => ev.type === 'activity');
    expect(replay).toMatchObject({
      type: 'activity',
      activity: {
        stepId,
        phase: 'tool',
        tool: 'read',
        tokens: { input: 120, output: 323 },
      },
    });
    streamBeforeProse.close();

    const proseRes = await call(s.app, 'POST', `/api/machine/tool/${stepId}${qs}`, {
      cred: token,
      body: {
        kind: 'transcript_row',
        row: {
          id: 'msg-mid-1',
          role: 'assistant',
          content: [{ type: 'text', text: 'Inspecting files next.' }],
          createdAt: Date.now(),
        },
      },
    });
    expect(proseRes.status).toBe(200);

    const f5Res = await call(s.app, 'GET', `/api/conversations/${build.id}/messages`);
    expect(f5Res.status).toBe(200);
    const f5Parsed = conversationMessagesResponseSchema.parse(await f5Res.json());
    expect(f5Parsed.activeActivity).toMatchObject({
      stepId,
      phase: 'tool',
      tool: 'read',
      tokens: { input: 120, output: 323 },
    });

    const doneRes = await call(s.app, 'POST', `/api/machine/done/${stepId}${qs}`, {
      cred: token,
      body: { status: 'success' },
    });
    expect(doneRes.status).toBe(200);

    const afterDoneRes = await call(s.app, 'GET', `/api/conversations/${build.id}/messages`);
    const afterDone = conversationMessagesResponseSchema.parse(await afterDoneRes.json());
    expect(afterDone.activeActivity ?? null).toBeNull();
  });

  test('clamps remote tool call createdAt so lagging runner wall clocks never precede step claim', async () => {
    const s = bootServer({ claimHoldMs: 200, pingIntervalMs: 3_600_000 });
    const key = await issueApiKey(s);
    const enrollRes = await call(s.app, 'POST', '/api/machine/enroll', {
      cred: key,
      body: readyMachine({
        teamId: s.team.id,
        name: 'tw-dev-skew',
        cliVersion: '0.1.0',
        capabilities: {
          mcpServers: [],
          skills: [],
          devin: { installed: true, version: '3000.16.11' },
        },
      }),
    });
    const { token } = (await enrollRes.json()) as { token: string };
    const machineId = machineIdByName(s, 'tw-dev-skew');
    seedRoute(s, 'session', { provider: 'stub-gw', modelId: 'stub-model', machineId });

    const projectRes = await call(s.app, 'POST', '/api/projects', {
      body: { name: 'Skew', teamId: s.team.id },
    });
    const project = (await projectRes.json()) as { id: string };
    const todoRes = await call(s.app, 'POST', `/api/projects/${project.id}/todos`, {
      body: { title: 'Skew task', spec: 'Check clock' },
    });
    const todo = (await todoRes.json()) as { id: string };
    const startRes = await call(s.app, 'POST', `/api/projects/${project.id}/builds`, {
      body: { todoIds: [todo.id] },
    });
    expect(startRes.status).toBe(201);
    const { builds } = (await startRes.json()) as { builds: [{ id: string }] };
    const build = builds[0];
    expect(build.id).toBeTruthy();

    const claimRes = await call(s.app, 'POST', '/api/machine/tasks/claim', {
      cred: token,
      body: {},
    });
    const claimBody = (await claimRes.json()) as {
      step: { step: { id: string; createdAt: number }; generation?: number };
    };
    const stepId = claimBody.step.step.id;
    const stepAnchor = claimBody.step.generation ?? claimBody.step.step.createdAt;
    const qs =
      claimBody.step.generation !== undefined ? `?generation=${claimBody.step.generation}` : '';

    const laggingStart = stepAnchor - 60_000;
    const laggingEnd = stepAnchor - 59_000;
    const toolRes = await call(s.app, 'POST', `/api/machine/tool/${stepId}${qs}`, {
      cred: token,
      body: {
        id: 'tc-skew-1',
        name: 'exec',
        arguments: { command: 'echo ok' },
        result: 'ok',
        startedAt: laggingStart,
        endedAt: laggingEnd,
      },
    });
    expect(toolRes.status).toBe(200);

    const row = s.db.select().from(message).where(eq(message.id, 'tc-skew-1')).get();
    expect(row).toBeDefined();
    expect(row?.createdAt).toBeGreaterThanOrEqual(stepAnchor);

    const proseRes = await call(s.app, 'POST', `/api/machine/tool/${stepId}${qs}`, {
      cred: token,
      body: {
        kind: 'transcript_row',
        row: {
          id: 'msg-skew-prose',
          role: 'assistant',
          content: [{ type: 'text', text: 'Lagging prose clock' }],
          createdAt: laggingEnd + 100,
        },
      },
    });
    expect(proseRes.status).toBe(200);
    const proseRow = s.db.select().from(message).where(eq(message.id, 'msg-skew-prose')).get();
    expect(proseRow?.createdAt).toBeGreaterThanOrEqual(stepAnchor);

    const urlsRes = await call(s.app, 'POST', `/api/machine/upload-urls/${stepId}${qs}`, {
      cred: token,
      body: { files: [{ name: 'transcript.json' }] },
    });
    expect(urlsRes.status).toBe(200);
    const { uploads } = (await urlsRes.json()) as { uploads: { name: string; url: string }[] };
    const transcriptUpload = uploads.find((u) => u.name === 'transcript.json');
    expect(transcriptUpload).toBeDefined();
    const putPath = new URL(transcriptUpload!.url).pathname;
    const uploadRes = await call(s.app, 'PUT', putPath, {
      cred: token,
      body: {
        stepId,
        messages: [
          {
            id: 'tc-skew-1',
            role: 'assistant',
            content: {
              kind: 'toolcall',
              call: {
                id: 'tc-skew-1',
                name: 'exec',
                arguments: { command: 'echo ok' },
                result: 'ok',
                startedAt: laggingStart,
                endedAt: laggingEnd,
              },
            },
            createdAt: laggingEnd,
          },
          {
            id: 'msg-skew-prose',
            role: 'assistant',
            content: [{ type: 'text', text: 'Lagging prose clock' }],
            createdAt: laggingEnd + 100,
          },
        ],
      },
    });
    expect(uploadRes.status).toBe(200);

    const afterTool = s.db.select().from(message).where(eq(message.id, 'tc-skew-1')).get();
    const afterProse = s.db.select().from(message).where(eq(message.id, 'msg-skew-prose')).get();
    expect(afterTool?.createdAt).toBeGreaterThanOrEqual(stepAnchor);
    expect(afterProse?.createdAt).toBeGreaterThanOrEqual(stepAnchor);
  });
});
