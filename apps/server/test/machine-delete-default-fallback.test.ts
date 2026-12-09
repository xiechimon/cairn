import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { machine as machineTable, team as teamTable } from '../src/db/schema.js';
import { bootServer, issueApiKey, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function call(
  app: TestServer['app'],
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
  );
}

async function enroll(
  s: TestServer,
  name: string,
  opts: { online?: boolean } = {},
): Promise<{ id: string; token: string }> {
  const key = await issueApiKey(s);
  const res = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: key,
    body: readyMachine({ teamId: s.team.id, name, cliVersion: '0.2.5' }),
  });
  expect(res.status).toBe(200);
  const { machineId, token } = (await res.json()) as { machineId: string; token: string };
  s.db
    .update(machineTable)
    .set({ online: opts.online ?? true, lastSeenAt: Date.now() })
    .where(eq(machineTable.id, machineId))
    .run();
  return { id: machineId, token };
}

function defaultMachineOf(s: TestServer): string | null {
  return (
    s.db.select().from(teamTable).where(eq(teamTable.id, s.team.id)).get()?.defaultMachineId ?? null
  );
}

describe('DELETE /api/machines/:id default Runner reassignment', () => {
  test('deleting a non-default machine leaves defaultMachineId unchanged', async () => {
    const s = bootServer({ claimHoldMs: 50 });
    servers.push(s);
    const first = await enroll(s, 'runner-1');
    const second = await enroll(s, 'runner-2');

    expect(defaultMachineOf(s)).toBe(first.id);
    expect((await call(s.app, 'DELETE', `/api/machines/${second.id}`)).status).toBe(204);
    expect(defaultMachineOf(s)).toBe(first.id);
  });
});
