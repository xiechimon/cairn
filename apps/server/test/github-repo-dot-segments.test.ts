import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { project as projectTable } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import type { FetchLike } from '../src/lib/github.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import { upsertGithubConnection } from '../src/services/github-connection.js';
import { bootServer, req, type TestServer } from './helpers.js';

const TOKEN = 'ghp_dot_segment_token';
const VALID_REPO = 'octo/alpha';
const DOT_SEGMENT_REFS = ['../user', './x', 'owner/..', 'owner/.'];
const STORED_BAD_REFS = ['../user', 'owner/..'];

interface Recorder {
  impl: FetchLike;
  calls: { method: string; url: string }[];
}

function recorder(): Recorder {
  const calls: { method: string; url: string }[] = [];
  const impl: FetchLike = async (input, init) => {
    calls.push({ method: init?.method ?? 'GET', url: String(input) });
    const probe = /^\/repos\/([^/]+)\/([^/]+)$/.exec(new URL(String(input)).pathname);
    if (probe !== null) {
      const fullName = `${probe[1]}/${probe[2]}`;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ full_name: fullName }),
        text: async () => JSON.stringify({ full_name: fullName }),
      };
    }
    return {
      ok: false,
      status: 404,
      headers: { get: () => null },
      json: async () => ({ message: 'Not Found' }),
      text: async () => '{"message":"Not Found"}',
    };
  };
  return { impl, calls };
}

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function boot(rec: Recorder): TestServer {
  const s = bootServer({ githubFetch: rec.impl });
  servers.push(s);
  upsertGithubConnection(
    { db: s.db, box: s.secretBox },
    { teamId: s.team.id, login: 'octo', accessToken: TOKEN, scope: 'repo' },
  );
  return s;
}

function insertGithubProject(s: TestServer, githubRepo: string): string {
  const id = `proj-${Math.random().toString(36).slice(2, 10)}`;
  s.db
    .insert(projectTable)
    .values({ id, name: id, teamId: s.team.id, repoKind: 'github', githubRepo })
    .run();
  return id;
}

function chiefDeps(s: TestServer) {
  return {
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    box: s.secretBox,
    user: s.user,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
    githubFetch: s.svc.githubFetch,
  };
}

function chiefCtx(s: TestServer) {
  return {
    teamId: s.team.id,
    userId: s.user.id,
    chiefId: 'chief-1466',
    threadId: 'chief-thread-1466',
    chiefAgentId: null,
    conversationId: 'conv-1466',
  };
}

async function postGithub(app: Hono, githubRepo: unknown): Promise<Response> {
  return req(app, 'POST', '/api/projects', { name: 'dot', kind: 'github', githubRepo });
}

describe('#1466 write surface: . / .. segment refusal (W1-W4)', () => {
  test('W1 POST /api/projects kind=github: string surface and object surface both 400', async () => {
    const rec = recorder();
    const s = boot(rec);
    for (const ref of DOT_SEGMENT_REFS) {
      expect((await postGithub(s.app, ref)).status, ref).toBe(400);
      const [owner, repo] = ref.split('/');
      expect((await postGithub(s.app, { owner, repo })).status, `object ${ref}`).toBe(400);
    }
    const stored = s.db.select().from(projectTable).all();
    expect(stored.filter((p) => p.repoKind === 'github')).toHaveLength(0);
    expect(rec.calls).toHaveLength(0);
  });

  test('W2 PATCH local->github conversion: 400, and no outbound reachability probe', async () => {
    const rec = recorder();
    const s = boot(rec);
    const created = await req(s.app, 'POST', '/api/projects', {
      name: 'loc',
      kind: 'local',
      localPath: makeTestTempDir('cairn-1466-local-'),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    for (const ref of DOT_SEGMENT_REFS) {
      const res = await req(s.app, 'PATCH', `/api/projects/${id}`, {
        repoKind: 'github',
        githubRepo: ref,
      });
      expect(res.status, ref).toBe(400);
    }
    expect(rec.calls).toHaveLength(0);
    const row = s.db.select().from(projectTable).where(eq(projectTable.id, id)).get();
    expect(row?.repoKind).toBe('local');
    expect(row?.githubRepo).toBeNull();
  });

  test('W3 chief connect_repo: 400, project row unchanged', async () => {
    const rec = recorder();
    const s = boot(rec);
    const projectId = insertGithubProject(s, VALID_REPO);
    for (const ref of DOT_SEGMENT_REFS) {
      const err = await executeChiefTool(chiefDeps(s), chiefCtx(s), 'connect_repo', {
        projectId,
        githubRepo: ref,
      }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err, ref).toBeInstanceOf(HttpError);
      expect((err as HttpError).status, ref).toBe(400);
    }
    const row = s.db.select().from(projectTable).where(eq(projectTable.id, projectId)).get();
    expect(row?.githubRepo).toBe(VALID_REPO);
  });

  test('W4 legal name with dots passes (POST 201 / connect_repo lands the value)', async () => {
    const rec = recorder();
    const s = boot(rec);
    for (const ref of ['my.org/repo.js', '.../x', 'owner/...', 'owner/.github']) {
      const res = await postGithub(s.app, ref);
      expect(res.status, ref).toBe(201);
      expect(((await res.json()) as { githubRepo?: string }).githubRepo, ref).toBe(ref);
    }
    const objectForm = await postGithub(s.app, { owner: 'my.org', repo: 'repo.js' });
    expect(objectForm.status).toBe(201);
    const projectId = insertGithubProject(s, VALID_REPO);
    const out = JSON.parse(
      await executeChiefTool(chiefDeps(s), chiefCtx(s), 'connect_repo', {
        projectId,
        githubRepo: 'my.org/repo.js',
      }),
    ) as { githubRepo: string };
    expect(out.githubRepo).toBe('my.org/repo.js');
    expect(rec.calls).toHaveLength(6);
    for (const c of rec.calls) {
      expect(c.method).toBe('GET');
      expect(new URL(c.url).pathname).toMatch(/^\/repos\/[^/]+\/[^/]+$/);
    }
  });
});

describe('#1466 read path: legacy rows treated as "not a valid GitHub repo", zero outbound (R1-R8)', () => {
  test.each(STORED_BAD_REFS)('R3 建任务：零出站（%s）', async (bad) => {
    const rec = recorder();
    const s = boot(rec);
    const projectId = insertGithubProject(s, bad);
    const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 't',
      spec: 's',
    });
    expect(res.status).toBe(201);
    expect(rec.calls).toEqual([]);
  });
});
