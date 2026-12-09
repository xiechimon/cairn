import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectRecord } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { project, todo, user } from '../src/db/schema.js';
import { systemGitOps } from '../src/lib/git.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import { repoDirFor } from '../src/services/git.js';
import { ensurePersonalSpace, PERSONAL_SPACE_NAME } from '../src/services/personal-space.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

let s: TestServer;

beforeAll(() => {
  s = bootServer();
});

afterAll(() => {
  s.dispose();
});

function repoCtx() {
  return { db: s.db, reposDir: s.reposDir };
}

function chiefTool(name: string, params: Record<string, unknown>): Promise<string> {
  return executeChiefTool(
    {
      db: s.db,
      hub: s.hub,
      box: s.secretBox,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      skillsDir: s.skillsDir,
    },
    {
      teamId: s.team.id,
      userId: s.user.id,
      chiefId: 'chief-probe',
      threadId: 'thread-probe',
      chiefAgentId: null,
      conversationId: 'thread-probe',
    },
    name,
    params,
  );
}

function statusOf(error: unknown): number {
  return (error as { status?: number }).status ?? -1;
}

describe('personal space row and repository (docs/design/personal-space.md S1)', () => {
  test('first use creates one hidden hosted space per user, even when two callers race', async () => {
    const [a, b] = await Promise.all([
      ensurePersonalSpace(repoCtx(), s.team.id, s.user.id),
      ensurePersonalSpace(repoCtx(), s.team.id, s.user.id),
    ]);
    expect(a.id).toBe(b.id);
    expect(a).toMatchObject({
      name: PERSONAL_SPACE_NAME,
      repoKind: 'hosted',
      personalOwnerId: s.user.id,
    });
    const again = await ensurePersonalSpace(repoCtx(), s.team.id, s.user.id);
    expect(again.repoName).toBe(a.repoName);
    const spaces = s.db.select().from(project).where(eq(project.personalOwnerId, s.user.id)).all();
    expect(spaces).toHaveLength(1);
    const repos = readdirSync(join(s.reposDir, s.team.id)).filter((n) => n.startsWith('space-'));
    expect(repos).toEqual([`${a.repoName}.git`]);
    expect(existsSync(repoDirFor(s.reposDir, s.team.id, a.repoName!))).toBe(true);
  });

  test('project lists, the Coordinator and search never show a space', async () => {
    const space = await ensurePersonalSpace(repoCtx(), s.team.id, s.user.id);
    const listed = (await (await req(s.app, 'GET', '/api/projects')).json()) as ProjectRecord[];
    expect(listed.map((p) => p.id)).not.toContain(space.id);
    const tool = await chiefTool('projects', {});
    expect(tool).not.toContain(space.id);
    for (const q of [PERSONAL_SPACE_NAME, `project:${PERSONAL_SPACE_NAME}`]) {
      const found = await req(s.app, 'GET', `/api/search?q=${encodeURIComponent(q)}`);
      expect(found.status).toBe(200);
      expect(JSON.stringify(await found.json())).not.toContain(space.id);
    }
  });

  test('project routes cannot read, archive or delete a space (P11)', async () => {
    const space = await ensurePersonalSpace(repoCtx(), s.team.id, s.user.id);
    expect((await req(s.app, 'GET', `/api/projects/${space.id}/files`)).status).toBe(404);
    expect((await req(s.app, 'POST', `/api/projects/${space.id}/archive`)).status).toBe(404);
    expect((await req(s.app, 'DELETE', `/api/projects/${space.id}`)).status).toBe(404);
    expect(
      (await req(s.app, 'POST', `/api/projects/${space.id}/todos`, { title: 'x' })).status,
    ).toBe(404);
    const row = s.db.select().from(project).where(eq(project.id, space.id)).get()!;
    expect(row.archivedAt).toBeNull();
  });

  test('Coordinator tools that take a project id treat a space as missing', async () => {
    const space = await ensurePersonalSpace(repoCtx(), s.team.id, s.user.id);
    for (const [name, params] of [
      ['docs', { projectId: space.id }],
      ['update_project', { projectId: space.id, name: 'mine' }],
      ['connect_repo', { projectId: space.id, githubRepo: 'o/r' }],
    ] as const) {
      expect(statusOf(await chiefTool(name, params).catch((e: unknown) => e))).toBe(404);
    }
    const row = s.db.select().from(project).where(eq(project.id, space.id)).get()!;
    expect(row).toMatchObject({ name: PERSONAL_SPACE_NAME, githubRepo: null });
  });

  test('a task cannot be moved into a space', async () => {
    const space = await ensurePersonalSpace(repoCtx(), s.team.id, s.user.id);
    const projectId = await postProject(s.app, 'board');
    const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'Weekly notes',
      spec: '',
    });
    expect(created.status).toBe(201);
    const todoId = ((await created.json()) as { id: string }).id;
    expect(s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.projectId).toBe(projectId);
    const moved = await req(s.app, 'PATCH', `/api/todos/${todoId}`, { projectId: space.id });
    expect(moved.status).toBe(404);
    expect(s.db.select().from(todo).where(eq(todo.projectId, space.id)).all()).toEqual([]);
  });

  test('a repository whose init fails is removed', async () => {
    s.db.insert(user).values({ id: 'init-fails', displayName: 'Init' }).run();
    const init = vi
      .spyOn(systemGitOps, 'initBareRepo')
      .mockRejectedValueOnce(new Error('disk full'));
    try {
      await expect(ensurePersonalSpace(repoCtx(), s.team.id, 'init-fails')).rejects.toThrow(
        'disk full',
      );
    } finally {
      init.mockRestore();
    }
    expect(existsSync(repoDirFor(s.reposDir, s.team.id, 'space-init-fails'))).toBe(false);
  });

  test('a leftover repository directory is never reused for a new space', async () => {
    const other = 'leftover-user';
    const dir = repoDirFor(s.reposDir, s.team.id, `space-${other}`);
    const unknown = await ensurePersonalSpace(repoCtx(), s.team.id, 'no-such-user').catch(
      (e: unknown) => e,
    );
    expect(unknown).toBeInstanceOf(Error);
    expect(existsSync(repoDirFor(s.reposDir, s.team.id, 'space-no-such-user'))).toBe(false);
    s.db.insert(user).values({ id: other, displayName: 'Leftover' }).run();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'marker'), 'x');
    const space = await ensurePersonalSpace(repoCtx(), s.team.id, other).catch((e: unknown) => e);
    expect(space).toMatchObject({ repoName: `space-${other}-2` });
    expect(existsSync(join(dir, 'marker'))).toBe(true);
  });
});
