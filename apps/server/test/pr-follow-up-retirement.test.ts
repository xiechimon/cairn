import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  build as buildTable,
  message as messageTable,
  project as projectTable,
  step as stepTable,
  threadPr as threadPrTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { upsertGithubConnection } from '../src/services/github-connection.js';
import { createPrWatch } from '../src/services/pr-watch.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) s.dispose();
});

const HEAD = 'a'.repeat(40);

function jsonResponse(status: number, body: unknown) {
  const etag = `"${createHash('md5').update(JSON.stringify(body)).digest('hex')}"`;
  return Promise.resolve({
    ok: status < 400,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === 'etag' ? etag : null) },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function github(prNumber: number) {
  return vi.fn((input: string | URL) => {
    const url = String(input);
    if (new RegExp(`/repos/octo/demo/pulls/${prNumber}$`).test(url)) {
      return jsonResponse(200, {
        body: 'A change.',
        state: 'open',
        merged: false,
        draft: false,
        title: 'server(1): a change',
        html_url: `https://github.com/octo/demo/pull/${prNumber}`,
        mergeable_state: 'dirty',
        additions: 4,
        deletions: 1,
        head: { sha: HEAD, ref: 'cairn/feature' },
        base: { ref: 'main' },
      });
    }
    if (url.includes(`/commits/${HEAD}/check-runs`)) {
      return jsonResponse(200, {
        total_count: 1,
        check_runs: [
          {
            name: 'lint',
            status: 'completed',
            conclusion: 'failure',
            output: { title: null, summary: 'lint failed' },
          },
        ],
      });
    }
    return jsonResponse(404, { message: 'not found' });
  });
}

function seed(s: TestServer, prNumber: number) {
  upsertGithubConnection(
    { db: s.db, box: s.secretBox },
    { teamId: s.team.id, login: 'octo', accessToken: 'gho_team_a', scope: 'repo' },
  );
  s.db
    .insert(projectTable)
    .values({
      id: 'proj-follow-up',
      name: 'demo',
      teamId: s.team.id,
      repoKind: 'github',
      githubRepo: 'octo/demo',
    })
    .run();
  s.db
    .insert(todoTable)
    .values({
      id: 'todo-follow-up',
      teamId: s.team.id,
      projectId: 'proj-follow-up',
      title: 'Follow-up target',
      phase: 'building',
      phaseAt: 1,
      seqNum: 1,
      latestBuildId: 'build-follow-up',
    })
    .run();
  s.db
    .insert(buildTable)
    .values({
      id: 'build-follow-up',
      todoId: 'todo-follow-up',
      withPlan: false,
      triggerSource: 'user',
      createdAt: 1,
      prNumber,
      prUrl: `https://github.com/octo/demo/pull/${prNumber}`,
    })
    .run();
}

describe('a PR fact never starts work on its own', () => {
  test('a conflicted PR with red checks records the panel row and enqueues no step or wake', async () => {
    const s = bootServer();
    servers.push(s);
    seed(s, 41);
    const fetch = github(41);
    const watch = createPrWatch(
      { ...s.svc, box: s.secretBox, githubFetch: fetch },
      { githubFetch: fetch },
    );

    await watch.sweep(1_000);

    expect(
      s.db.select().from(stepTable).where(eq(stepTable.buildId, 'build-follow-up')).all(),
    ).toEqual([]);
    expect(
      s.db
        .select()
        .from(messageTable)
        .all()
        .filter((row) => row.id.startsWith('pr-wakes:')),
    ).toEqual([]);
    expect(s.db.select().from(threadPrTable).all()).toMatchObject([
      { buildId: 'build-follow-up', number: 41, state: 'open', mergeState: 'dirty' },
    ]);
  });
});
