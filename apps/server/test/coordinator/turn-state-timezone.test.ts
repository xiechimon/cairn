import { chiefIdFormat } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { chief, coordinatorTurnSnapshot, machine } from '../../src/db/schema.js';
import { setCoordinatorInServer } from '../../src/services/coordinator-context.js';
import { claimStep } from '../../src/services/machine-claim.js';
import { finishStepForClaim } from '../helpers.js';
import { KEY, world } from './runner-world.js';

const CHATHAM = 'Pacific/Chatham';

it('writes the turn state in the timezone the page sent, not the machine the server runs on', async () => {
  const w = await world('what time is it?', KEY, { tz: CHATHAM });
  const chiefRow = w.s.db
    .select()
    .from(chief)
    .where(eq(chief.id, chiefIdFormat(w.s.user.id, w.teamId)))
    .get();
  expect(chiefRow?.tz).toBe(CHATHAM);

  setCoordinatorInServer(false);
  const machineRow = w.s.db.select().from(machine).where(eq(machine.teamId, w.teamId)).get();
  const deps = {
    ...w.s.svc,
    box: w.s.secretBox,
    reposDir: w.s.reposDir,
    attachmentsDir: w.s.attachmentsDir,
  };
  const claimed = await claimStep(deps, machineRow!.id, w.teamId, 10, 'http://localhost');
  expect(claimed).not.toBeNull();
  await finishStepForClaim(deps, machineRow!.id, w.stepId, { status: 'success', usage: [] });

  const snapshot = w.s.db
    .select()
    .from(coordinatorTurnSnapshot)
    .where(eq(coordinatorTurnSnapshot.turnId, w.stepId))
    .get();
  const payload = JSON.parse(snapshot?.payload ?? 'null') as {
    claim?: { volatileText?: string };
  };
  expect(payload.claim?.volatileText).toContain(`(${CHATHAM})`);
});
