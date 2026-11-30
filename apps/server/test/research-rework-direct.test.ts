import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  build as buildTable,
  project as projectTable,
  step as stepTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { applyBuildStepAction } from '../src/services/build-step-action.js';
import { bootServer } from './helpers.js';

const SRC = join(import.meta.dirname, '..', 'src', 'services');

describe('a second rework is not held behind a research task', () => {
  test('the stuck-research trigger is gone and a build rework is rejected', async () => {
    expect(existsSync(join(SRC, 'research-stuck.ts'))).toBe(false);
    expect(existsSync(join(SRC, 'research-trigger.ts'))).toBe(false);

    const s = bootServer();
    try {
      s.db
        .insert(projectTable)
        .values({ id: 'proj-rework', teamId: s.team.id, name: 'Rework' })
        .run();
      s.db
        .insert(todoTable)
        .values({
          id: 'todo-rework',
          teamId: s.team.id,
          projectId: 'proj-rework',
          title: 'Rework target',
          phase: 'done',
          phaseAt: 1,
          seqNum: 1,
          latestBuildId: 'build-rework',
        })
        .run();
      s.db
        .insert(buildTable)
        .values({
          id: 'build-rework',
          todoId: 'todo-rework',
          withPlan: false,
          triggerSource: 'user',
          createdAt: 1,
        })
        .run();
      s.db
        .insert(stepTable)
        .values({
          id: 'step-rework',
          buildId: 'build-rework',
          kind: 'session',
          status: 'done',
          createdAt: 1,
        })
        .run();

      await expect(
        applyBuildStepAction(s.svc, 'build-rework', {
          action: 'revision',
          feedback: 'the export still drops rows',
          clientMessageId: 'rework-1',
        }),
      ).rejects.toMatchObject({ status: 409 });

      expect(
        s.db.select().from(todoTable).where(eq(todoTable.sourceKind, 'research-stuck')).all(),
      ).toEqual([]);
      expect(
        s.db
          .select()
          .from(stepTable)
          .where(
            and(eq(stepTable.buildId, 'build-rework'), eq(stepTable.holdReason, 'research-wait')),
          )
          .all(),
      ).toEqual([]);
    } finally {
      s.dispose();
    }
  });
});
