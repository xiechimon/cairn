import { BRIEF_MARKER_END, PROJECT_INSTRUCTIONS_MAX } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, test } from 'vitest';
import { project } from '../src/db/schema.js';
import { bootServer, req, type TestServer } from './helpers.js';

const RULES = 'Repository content is English. Never force push.';

let s: TestServer;

async function createProject(name: string, body: Record<string, unknown> = {}): Promise<string> {
  const res = await req(s.app, 'POST', '/api/projects', { name, ...body });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

beforeEach(() => {
  s = bootServer();
});

describe('project instructions are stored on the project (D74 P1)', () => {
  test('PATCH sets them, GET returns them, a blank value clears them', async () => {
    const id = await createProject('rules');
    const set = await req(s.app, 'PATCH', `/api/projects/${id}`, { instructions: RULES });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ instructions: RULES });
    expect(await (await req(s.app, 'GET', '/api/projects')).json()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id, instructions: RULES })]),
    );
    const renamed = await req(s.app, 'PATCH', `/api/projects/${id}`, { name: 'renamed' });
    expect(await renamed.json()).toMatchObject({ instructions: RULES });
    const cleared = await req(s.app, 'PATCH', `/api/projects/${id}`, { instructions: '   ' });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).not.toHaveProperty('instructions');
    expect(s.db.select().from(project).where(eq(project.id, id)).get()?.instructions).toBeNull();
  });

  test('instructions longer than the limit are refused and nothing changes', async () => {
    const id = await createProject('rules');
    await req(s.app, 'PATCH', `/api/projects/${id}`, { instructions: RULES });
    const res = await req(s.app, 'PATCH', `/api/projects/${id}`, {
      instructions: 'x'.repeat(PROJECT_INSTRUCTIONS_MAX + 1),
    });
    expect(res.status).toBe(400);
    expect(s.db.select().from(project).where(eq(project.id, id)).get()?.instructions).toBe(RULES);
  });
});

describe('instructions cannot break the worker brief (D74 P1)', () => {
  test('instructions containing a runtime marker are refused and nothing changes', async () => {
    const id = await createProject('rules');
    await req(s.app, 'PATCH', `/api/projects/${id}`, { instructions: RULES });
    const res = await req(s.app, 'PATCH', `/api/projects/${id}`, {
      instructions: `copied from CLAUDE.md\n${BRIEF_MARKER_END}`,
    });
    expect(res.status).toBe(400);
    expect(s.db.select().from(project).where(eq(project.id, id)).get()?.instructions).toBe(RULES);
  });
});
