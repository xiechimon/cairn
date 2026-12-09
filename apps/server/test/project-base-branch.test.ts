import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { project } from '../src/db/schema.js';
import type { FetchLike } from '../src/lib/github.js';
import { bootServer, req } from './helpers.js';

test('base branch survives PATCH, GET, unrelated edits and reset to the repo default', async () => {
  const s = bootServer();
  const created = await req(s.app, 'POST', '/api/projects', { name: 'branches' });
  const { id } = (await created.json()) as { id: string };
  const patched = await req(s.app, 'PATCH', `/api/projects/${id}`, { baseBranch: 'dev' });
  expect(patched.status).toBe(200);
  expect(await patched.json()).toMatchObject({ baseBranch: 'dev' });
  expect(await (await req(s.app, 'GET', '/api/projects')).json()).toEqual(
    expect.arrayContaining([expect.objectContaining({ id, baseBranch: 'dev' })]),
  );
  const renamed = await req(s.app, 'PATCH', `/api/projects/${id}`, { name: 'renamed' });
  expect(await renamed.json()).toMatchObject({ baseBranch: 'dev' });
  const reset = await req(s.app, 'PATCH', `/api/projects/${id}`, { baseBranch: null });
  expect(reset.status).toBe(200);
  expect(await reset.json()).toMatchObject({ baseBranch: null });
  expect(s.db.select().from(project).where(eq(project.id, id)).get()).toMatchObject({
    baseBranch: null,
  });
});

test('GitHub project branches come from the upstream branches endpoint', async () => {
  const requests: string[] = [];
  const githubFetch: FetchLike = async (input) => {
    const url = String(input);
    requests.push(url);
    const body = url.includes('/branches?')
      ? [{ name: 'main' }, { name: 'dev' }]
      : { default_branch: 'main' };
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  const s = bootServer({ githubFetch });
  s.db
    .insert(project)
    .values({
      id: 'github-branches',
      name: 'Branches',
      teamId: s.team.id,
      repoKind: 'github',
      githubRepo: 'octo/demo',
    })
    .run();
  const response = await req(s.app, 'GET', '/api/projects/github-branches/branches');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    defaultBranch: 'main',
    branches: [
      { name: 'main', isDefault: true },
      { name: 'dev', isDefault: false },
    ],
  });
  expect(requests).toContain('https://api.github.com/repos/octo/demo/branches?per_page=100&page=1');
});

for (const baseBranch of [
  '',
  '--upload-pack=command',
  'HEAD',
  '@',
  'dev..next',
  'dev.lock',
  'dev@{1}',
  'dev\\next',
  '/dev',
  'dev/',
  'dev name',
]) {
  test(`rejects invalid Git base branch ${JSON.stringify(baseBranch)} without changing the project`, async () => {
    const s = bootServer();
    const created = await req(s.app, 'POST', '/api/projects', { name: 'branches' });
    const { id } = (await created.json()) as { id: string };
    const response = await req(s.app, 'PATCH', `/api/projects/${id}`, { baseBranch });
    expect(response.status).toBe(400);
    expect(s.db.select().from(project).where(eq(project.id, id)).get()).toMatchObject({
      baseBranch: null,
    });
  });
}

test.each(['dev', 'release/next', 'topic./next'])(
  'accepts valid Git branch %s',
  async (baseBranch) => {
    const s = bootServer();
    const created = await req(s.app, 'POST', '/api/projects', { name: 'branches' });
    const { id } = (await created.json()) as { id: string };
    const response = await req(s.app, 'PATCH', `/api/projects/${id}`, { baseBranch });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ baseBranch });
  },
);
