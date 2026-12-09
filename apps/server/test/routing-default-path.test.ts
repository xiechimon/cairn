import { CHIEF_TOOLS_REMOVED_UNDER_D60 } from '@cairn/shared';
import { beforeEach, describe, expect, test } from 'vitest';
import { build, routingRule, todo, workPolicy } from '../src/db/schema.js';
import { seedDefaultRouting } from '../src/services/routing-migration.js';
import { H, registerChiefHarness, relay } from './chief-harness.js';

registerChiefHarness();

beforeEach(() => {
  H.s.db.delete(routingRule).run();
  H.s.db.delete(workPolicy).run();
  seedDefaultRouting(H.s.db);
});

function seedTodo(id: string) {
  H.s.db
    .insert(todo)
    .values({
      id,
      teamId: H.teamId,
      projectId: H.projectId,
      title: 'Export the board',
      spec: 'Add an export.',
      phase: 'todo',
      phaseAt: 1,
      seqNum: 1,
    })
    .run();
  return id;
}

describe('tools removed under D60', () => {
  test.each(Object.keys(CHIEF_TOOLS_REMOVED_UNDER_D60))(
    '%s answers 410 removed under D60 and changes nothing',
    async (name) => {
      const id = seedTodo('keep-me');
      await expect(
        relay(name, {
          todoIds: [id],
          todoId: id,
          subtodos: [{ title: 't', spec: 's' }],
        }),
      ).rejects.toMatchObject({
        status: 410,
        message: expect.stringMatching(new RegExp(`${name} was removed under D60`)),
      });
      expect(H.s.db.select().from(build).all()).toHaveLength(0);
    },
  );
});
