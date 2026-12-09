import { beforeEach, describe, expect, test } from 'vitest';
import { bootServer, req, type TestServer } from './helpers.js';

let s: TestServer;

async function createProject(name: string, maxConcurrent?: number | null): Promise<string> {
  const res = await req(s.app, 'POST', '/api/projects', { name });
  const { id } = (await res.json()) as { id: string };
  if (maxConcurrent !== undefined) {
    const patched = await req(s.app, 'PATCH', `/api/projects/${id}`, { maxConcurrent });
    expect(patched.status).toBe(200);
  }
  return id;
}

beforeEach(() => {
  s = bootServer();
});

describe('project concurrency (D74 P4)', () => {
  test('maxConcurrent is stored and returned, and null removes the limit', async () => {
    const id = await createProject('serial', 1);
    expect(await (await req(s.app, 'GET', '/api/projects')).json()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id, maxConcurrent: 1 })]),
    );
    const cleared = await req(s.app, 'PATCH', `/api/projects/${id}`, { maxConcurrent: null });
    expect(await cleared.json()).not.toHaveProperty('maxConcurrent');
    const bad = await req(s.app, 'PATCH', `/api/projects/${id}`, { maxConcurrent: 0 });
    expect(bad.status).toBe(400);
  });
});
