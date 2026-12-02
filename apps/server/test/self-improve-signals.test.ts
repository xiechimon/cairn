import { expect, test } from 'vitest';
import { openMemoryDb, warmMemoryDbImage } from '../src/db/client.js';
import { build, memoryCorrection, project, step, team, todo } from '../src/db/schema.js';
import {
  collectFailureClusters,
  sanitizeSignalText,
} from '../src/services/self-improve-signals.js';

warmMemoryDbImage();

test('collectFailureClusters aggregates counts and strips paths, project names, and tokens', () => {
  const db = openMemoryDb();
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  const recent = now - 3_600_000;

  db.insert(team)
    .values({ id: 'team-1', name: 'Private Team', createdAt: recent - 10_000 })
    .run();
  db.insert(project)
    .values({
      id: 'proj-secret',
      teamId: 'team-1',
      name: 'secret-repo',
      localPath: '/Users/ian/secret-repo',
      repoName: 'secret-repo',
      githubRepo: 'ian/secret-repo',
    })
    .run();
  db.insert(todo)
    .values({
      id: 'todo-1',
      teamId: 'team-1',
      projectId: 'proj-secret',
      title: 'Fix auth bug',
      phaseAt: recent,
      seqNum: 1,
    })
    .run();
  db.insert(build)
    .values({
      id: 'build-1',
      todoId: 'todo-1',
      withPlan: false,
      triggerSource: 'user',
      createdAt: recent,
      failureCode: 'setup_hook',
      errorMessage:
        'Hook failed at /Users/ian/secret-repo/src/auth.ts with token ghp_secret1234567890abcdefghij and sk-livekey1234567890abcdef',
      retryParkReason: 'setup_hook',
    })
    .run();
  db.insert(step)
    .values({
      id: 'step-1',
      buildId: 'build-1',
      kind: 'build',
      status: 'failed',
      failureCode: 'setup_hook',
      stallState: { lastCause: 'missing_tools', recoveryCount: 1 },
      createdAt: recent,
    })
    .run();
  db.insert(step)
    .values({
      id: 'step-2',
      buildId: 'build-1',
      kind: 'build',
      status: 'failed',
      failureCode: 'setup_hook',
      stallState: { lastCause: 'missing_tools', recoveryCount: 2 },
      createdAt: recent + 1_000,
    })
    .run();

  for (const [index, inTurn] of [true, true, false].entries()) {
    db.insert(memoryCorrection)
      .values({
        id: `mc-${index}`,
        teamId: 'team-1',
        projectId: 'proj-secret',
        pointedFile: '/Users/ian/secret-repo/src/auth.ts',
        pointedRule:
          'Run unit tests in /Users/ian/secret-repo/src/auth.ts before finishing; token sk-1234567890abcdefghijklmnop',
        inTurnIndex: inTurn,
        buildId: 'build-1',
        stepId: 'step-1',
        ownerMessageId: `msg-${index}`,
        ownerWords:
          'You skipped tests in secret-repo (/Users/ian/secret-repo/src/auth.ts) using Bearer abcdef1234567890',
        createdAt: recent + index * 1_000,
      })
      .run();
  }

  const digest = collectFailureClusters(db, { nowMs: now, windowDays: 7 });
  expect(digest.totalCorrections).toBe(3);
  expect(digest.totalFailedSteps).toBe(2);
  expect(digest.totalFailedBuilds).toBe(1);
  expect(digest.clusters.length).toBeGreaterThanOrEqual(2);

  const correctionCluster = digest.clusters.find((c) => c.source === 'memory_correction');
  expect(correctionCluster?.count).toBe(3);
  expect(correctionCluster?.inTurnIndexCount).toBe(2);

  const buildCluster = digest.clusters.find((c) => c.source === 'build_step');
  expect(buildCluster?.count).toBe(2);

  const serialized = JSON.stringify(digest);
  expect(serialized).not.toContain('/Users/ian');
  expect(serialized).not.toContain('secret-repo');
  expect(serialized).not.toContain('src/auth.ts');
  expect(serialized).not.toContain('ghp_');
  expect(serialized).not.toContain('sk-1234');
  expect(serialized).not.toContain('sk-livekey');
  expect(serialized).not.toContain('abcdef1234567890');
  expect(sanitizeSignalText('C:\\Users\\ian\\proj\\index.ts Bearer xyz123456')).not.toContain(
    'Users',
  );
});
