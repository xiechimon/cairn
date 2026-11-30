import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PHASE_VALUES } from '@cairn/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER } from '../src/db/client.js';
import {
  build as buildTable,
  project as projectTable,
  step as stepTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { upsertGithubConnection } from '../src/services/github-connection.js';
import { stopReturnPhase } from '../src/services/phase.js';
import { createPrWatch } from '../src/services/pr-watch.js';
import { bootServer, type TestServer } from './helpers.js';
import { migrateAll, migrateUpTo } from './migrate-helpers.js';

const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8')) as {
  entries: { idx: number; tag: string }[];
};

const RETIRE_TAG = '0293_retire_review_phase';
const PREV_TAG = journal.entries[journal.entries.findIndex((e) => e.tag === RETIRE_TAG) - 1]?.tag;

const servers: TestServer[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) s.dispose();
});

describe('the review phase is gone', () => {
  test('the shared phase list and stop fallback never produce review', () => {
    expect(PHASE_VALUES).not.toContain('review');
    expect(stopReturnPhase('build')).toBe('stopped');
    expect(stopReturnPhase('session')).toBe('stopped');
    expect(stopReturnPhase('plan')).toBe('confirm');
  });

  test('stored review tasks become done and old research holds are released', () => {
    const directory = makeTestTempDir('cairn-retire-review-');
    const sqlite = new Database(join(directory, 'db.sqlite'));
    sqlite.function('cairn_step_write_generation', () => 1);
    try {
      expect(PREV_TAG).toBeDefined();
      migrateUpTo(sqlite, directory, PREV_TAG as string);
      sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1)");
      sqlite.exec("INSERT INTO project (id, teamId, name) VALUES ('project', 'team', 'Project')");
      sqlite.exec(
        "INSERT INTO todo (id, teamId, projectId, title, phase, phaseAt, seqNum) VALUES ('task', 'team', 'project', 'Delivered', 'review', 42, 1)",
      );
      sqlite.exec(
        "INSERT INTO build (id, todoId, withPlan, triggerSource, createdAt) VALUES ('build', 'task', 0, 'user', 20)",
      );
      sqlite.exec(
        "INSERT INTO step (id, buildId, kind, status, createdAt, holdReason, holdUntil) VALUES ('step', 'build', 'session', 'pending', 30, 'research-wait', 9999999999999)",
      );
      migrateAll(sqlite);
      expect(sqlite.prepare("SELECT phase FROM todo WHERE id = 'task'").get()).toEqual({
        phase: 'done',
      });
      expect(
        sqlite.prepare("SELECT holdReason, holdUntil FROM step WHERE id = 'step'").get(),
      ).toEqual({ holdReason: null, holdUntil: null });
    } finally {
      sqlite.close();
    }
  });

  test('a PR closed after the task finished shows Closed instead of a review state', async () => {
    const s = bootServer();
    servers.push(s);
    upsertGithubConnection(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, login: 'octo', accessToken: 'gho_team_a', scope: 'repo' },
    );
    s.db
      .insert(projectTable)
      .values({
        id: 'proj-phase',
        name: 'demo',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'octo/demo',
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-phase',
        teamId: s.team.id,
        projectId: 'proj-phase',
        title: 'Finished',
        phase: 'done',
        phaseAt: 1,
        seqNum: 1,
        latestBuildId: 'build-phase',
      })
      .run();
    s.db
      .insert(buildTable)
      .values({
        id: 'build-phase',
        todoId: 'todo-phase',
        withPlan: false,
        triggerSource: 'user',
        createdAt: 1,
        prNumber: 52,
        prUrl: 'https://github.com/octo/demo/pull/52',
      })
      .run();
    const etag = `"${createHash('md5').update('closed').digest('hex')}"`;
    const fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (/\/repos\/octo\/demo\/pulls\/52$/.test(url)) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: (name: string) => (name.toLowerCase() === 'etag' ? etag : null) },
          json: () =>
            Promise.resolve({
              body: 'A change.',
              state: 'closed',
              merged: false,
              draft: false,
              title: 'server(1): a change',
              html_url: 'https://github.com/octo/demo/pull/52',
              mergeable_state: 'unknown',
              additions: 1,
              deletions: 0,
              head: { sha: 'a'.repeat(40), ref: 'cairn/feature' },
              base: { ref: 'main' },
            }),
          text: () => Promise.resolve(''),
        });
      }
      return Promise.resolve({
        ok: false,
        status: 404,
        headers: { get: () => null },
        json: () => Promise.resolve({}),
        text: () => Promise.resolve(''),
      });
    });
    const watch = createPrWatch(
      { ...s.svc, box: s.secretBox, githubFetch: fetch },
      { githubFetch: fetch },
    );
    await watch.sweep(1_000);
    await watch.sweep(70_000);
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, 'todo-phase')).get()?.phase).toBe(
      'closed',
    );
    expect(s.db.select().from(stepTable).all()).toEqual([]);
  });
});

test('the migration file exists', () => {
  expect(existsSync(join(MIGRATIONS_FOLDER, `${RETIRE_TAG}.sql`))).toBe(true);
});
