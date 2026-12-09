import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { project } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

async function openChannel(projectId: string = H.projectId) {
  const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/channels/${projectId}`);
  return { status: res.status, body: (await res.json()) as { id: string; projectId: string } };
}

describe('Coordinator project channels (docs/design/coordinator-project-channels.md)', () => {
  test('an archived project or one outside the team cannot open a channel', async () => {
    H.s.db.update(project).set({ archivedAt: nowMs() }).where(eq(project.id, H.projectId)).run();
    expect((await openChannel()).status).toBe(409);
    expect((await openChannel('missing-project')).status).toBe(404);
  });
});
