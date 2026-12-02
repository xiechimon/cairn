import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  autonomousMergeAdmission,
  build,
  githubConnection,
  project,
  step,
  todo,
} from '../src/db/schema.js';
import type { FetchLike } from '../src/lib/github.js';
import { dispatchSplitChildren } from '../src/services/builds.js';
import { createCiPoller } from '../src/services/ci-loop.js';
import * as externalEffects from '../src/services/external-effects.js';
import { bootServer, insertMachine } from './helpers.js';

const disposals: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dispose of disposals.splice(0)) dispose();
});

describe('per-kind failure counting and structured error handling', () => {
  test('dispatchSplitChildren counts consecutive failures and reports after threshold', () => {
    const s = bootServer();
    disposals.push(() => s.dispose());
    s.db
      .insert(project)
      .values({ id: 'p1', teamId: s.team.id, name: 'Repo', repoKind: 'local', localPath: '/repo' })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 'parent',
        teamId: s.team.id,
        projectId: 'p1',
        title: 'Parent',
        phase: 'confirm',
        phaseAt: 1,
        seqNum: 1,
      })
      .run();
    for (let i = 1; i <= 3; i += 1) {
      s.db
        .insert(todo)
        .values({
          id: `child-${i}`,
          teamId: s.team.id,
          projectId: 'p1',
          title: `Child ${i}`,
          phase: 'todo',
          phaseAt: i,
          seqNum: i + 1,
          sourceTodo: 'parent',
          latestBuildId: `parked-b-${i}`,
        })
        .run();
      s.db
        .insert(build)
        .values({
          id: `parked-b-${i}`,
          todoId: `child-${i}`,
          withPlan: false,
          triggerSource: 'chief',
          retryParkReason: 'parked',
          createdAt: i,
        })
        .run();
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const dispatched = dispatchSplitChildren(s.svc, 'parent');

    expect(dispatched).toBe(0);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(
      stderr.mock.calls.some(([chunk]) =>
        String(chunk).includes('EXTERNAL EFFECT KIND FAILING split-child-dispatch: 3'),
      ),
    ).toBe(true);
    const getCount = (
      externalEffects as { effectKindFailureCount?: (db: typeof s.db, kind: string) => number }
    ).effectKindFailureCount;
    expect(getCount?.(s.db, 'split-child-dispatch')).toBe(3);
  });

  test('ci-loop recoverAutonomousMerges settles already-merged PRs and counts repeated probe errors without silent catch', async () => {
    const s = bootServer();
    disposals.push(() => s.dispose());
    insertMachine(s);
    s.db
      .insert(githubConnection)
      .values({
        teamId: s.team.id,
        githubUserId: 1,
        login: 'octocat',
        accessTokenCipher: s.secretBox.seal('ghp_test'),
        scope: 'repo',
        createdAt: 1,
      })
      .run();
    s.db
      .insert(project)
      .values({
        id: 'p-gh',
        teamId: s.team.id,
        name: 'GH',
        repoKind: 'github',
        githubRepo: 'acme/app',
      })
      .run();
    for (let i = 1; i <= 3; i += 1) {
      s.db
        .insert(todo)
        .values({
          id: `todo-${i}`,
          teamId: s.team.id,
          projectId: 'p-gh',
          title: `Task ${i}`,
          phase: 'failed',
          phaseAt: 1,
          seqNum: i,
          latestBuildId: `build-${i}`,
        })
        .run();
      s.db
        .insert(build)
        .values({
          id: `build-${i}`,
          todoId: `todo-${i}`,
          withPlan: false,
          triggerSource: 'user',
          prNumber: 100 + i,
          createdAt: 1,
        })
        .run();
      s.db
        .insert(step)
        .values({
          id: `step-${i}`,
          buildId: `build-${i}`,
          kind: 'session',
          status: 'done',
          checkpointCommit: 'c'.repeat(40),
          createdAt: 1,
        })
        .run();
      s.db
        .insert(autonomousMergeAdmission)
        .values({
          buildId: `build-${i}`,
          teamId: s.team.id,
          state: 'pending',
          createdAt: 1,
          landedAt: null,
        })
        .run();
    }

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const failingFetch: FetchLike = async () => {
      throw new Error('github 502');
    };
    const poller = createCiPoller(s.svc, {
      githubFetch: failingFetch,
      logger: { info: () => {} },
    });
    await poller.sweep(1_000_000);

    expect(warn).toHaveBeenCalledTimes(3);
    expect(
      stderr.mock.calls.some(([chunk]) =>
        String(chunk).includes('EXTERNAL EFFECT KIND FAILING autonomous-merge-recover: 3'),
      ),
    ).toBe(true);

    const mergedFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          id: 1,
          number: 101,
          state: 'closed',
          merged: true,
          title: 'Merged PR',
          merge_commit_sha: 'a'.repeat(40),
          head: { ref: 'cairn/build-1', sha: 'b'.repeat(40), repo: { id: 1 } },
          base: { ref: 'main', repo: { id: 1, default_branch: 'main' } },
          author_association: 'OWNER',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    const recoverPoller = createCiPoller(s.svc, {
      githubFetch: mergedFetch,
      logger: { info: () => {} },
    });
    await recoverPoller.sweep(1_000_000);

    expect(
      s.db
        .select()
        .from(autonomousMergeAdmission)
        .where(eq(autonomousMergeAdmission.buildId, 'build-1'))
        .get()?.state,
    ).toBe('merged');
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-1')).get()?.phase).toBe('done');
  });
});
