import { COORDINATOR_NOT_READY } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput, todo as todoTable } from '../src/db/schema.js';
import { bootServer, postProject, req, seedRoute, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function setupWithCoordinator() {
  const s = bootServer();
  servers.push(s);
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });
  return s;
}

describe('POST /api/projects/:id/todos start option', () => {
  test('start: true immediately orchestrates the created todo and queues a coordinator turn', async () => {
    const s = setupWithCoordinator();
    const projectId = await postProject(s.app, 'auto-start');
    const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: '',
      spec: 'Implement auto-start on task creation',
      start: true,
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; seqNum: number; phase: string };
    expect(created.phase).toBe('todo');

    const queued = s.db.select().from(coordinatorInput).all();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.content).toContain(`todo:${created.id}`);

    const messages = s.db.select().from(chiefMessage).all();
    expect(
      messages.some(
        (m) =>
          m.role === 'user' &&
          typeof m.content === 'string' &&
          m.content.includes(`todo:${created.id}`),
      ),
    ).toBe(true);
  });

  test('omitting start or passing start: false saves to backlog without orchestrating', async () => {
    const s = setupWithCoordinator();
    const projectId = await postProject(s.app, 'defer-backlog');

    const omittedRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: '',
      spec: 'Backlog task omitted',
    });
    expect(omittedRes.status).toBe(201);

    const falseRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: '',
      spec: 'Backlog task false',
      start: false,
    });
    expect(falseRes.status).toBe(201);

    expect(s.db.select().from(coordinatorInput).all()).toHaveLength(0);
    expect(s.db.select().from(chiefMessage).all()).toHaveLength(0);
  });

  test('start: true fails atomically with 409 COORDINATOR_NOT_READY before inserting a todo', async () => {
    const s = bootServer();
    servers.push(s);
    const projectId = await postProject(s.app, 'no-coord-model');
    const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: '',
      spec: 'Should not persist without coordinator model',
      start: true,
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { reason?: string };
    expect(body.reason).toBe(COORDINATOR_NOT_READY);
    expect(s.db.select().from(todoTable).all()).toHaveLength(0);
  });
});
