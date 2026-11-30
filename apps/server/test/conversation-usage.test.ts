import type { ConversationUsage } from '@cairn/shared';
import { afterAll, expect, test } from 'vitest';
import {
  build as buildTable,
  chiefThread,
  todo as todoTable,
  tokenUsage,
} from '../src/db/schema.js';
import { bootServer, insertClaudeSubscription, seedRoute, type TestServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

test('the usage page lists each conversation with its cost by model, newest first', async () => {
  const s: TestServer = bootServer();
  disposables.push(() => s.dispose());
  const teamId = s.team.id;
  insertClaudeSubscription(s);
  seedRoute(s, 'coordinator', { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });
  const project = await s.app.request('/api/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'usage-proj' }),
  });
  const projectId = ((await project.json()) as { id: string }).id;
  const thread = await s.app.request(`/api/teams/${teamId}/chief/threads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '帮我看看' }),
  });
  const threadId = ((await thread.json()) as { thread: { id: string } }).thread.id;
  s.db.update(chiefThread).set({ lastTurnAt: 2_000 }).run();
  const created = await s.app.request(`/api/projects/${projectId}/todos`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '修一个按钮', spec: '' }),
  });
  const todoId = ((await created.json()) as { id: string }).id;
  s.db.update(todoTable).set({ lastRunAt: 3_000 }).run();
  for (const id of ['build-1', 'build-2']) {
    s.db
      .insert(buildTable)
      .values({ id, todoId, withPlan: false, triggerSource: 'user', createdAt: 1 })
      .run();
  }
  const usage = (
    buildId: string,
    model: string,
    input: number,
    output: number,
    costTotal: number | null,
  ) => s.db.insert(tokenUsage).values({ buildId, model, input, output, costTotal }).run();
  usage(threadId, 'relay-a/model-a', 100, 50, 0.25);
  usage(threadId, 'relay-b/m', 10, 5, null);
  usage('build-1', 'relay-a/model-a', 200, 100, 0.5);
  usage('build-2', 'relay-a/model-a', 20, 10, 0.05);

  const res = await s.app.request(`/api/teams/${teamId}/usage/conversations`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as ConversationUsage;
  expect(body.conversations.map((c) => [c.kind, c.title])).toEqual([
    ['task', '修一个按钮'],
    ['coordinator', expect.any(String)],
  ]);
  expect(body.conversations[0]).toMatchObject({
    id: todoId,
    tokens: 330,
    cost: 0.55,
    models: [{ key: 'relay-a/model-a', tokens: 330, cost: 0.55 }],
  });
  expect(body.conversations[1]).toMatchObject({
    id: threadId,
    tokens: 165,
    cost: 0.25,
    models: [
      { key: 'relay-a/model-a', tokens: 150, cost: 0.25 },
      { key: 'relay-b/m', tokens: 15, cost: null },
    ],
  });
});
