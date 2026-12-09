import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-stream-routes';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}` };
}

async function createSession(s: TestServer, token: string, machineId: string) {
  const response = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: `agy-${machineId}`,
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    session: { id: string; machineId: string | null; teamId: string };
  };
  return body.session;
}

describe('OAR stream routes', () => {
  test('machine runner creates and appends its own session; owner reads the redacted stream', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const session = await createSession(s, token, machineId);
    expect(session.machineId).toBe(machineId);

    const append = await s.app.request(`/api/machine/oar/sessions/${session.id}/append`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: 1,
            kind: 'assistant',
            payload: { text: 'token sk-12345678901234567890' },
          },
        ],
      }),
    });
    expect(append.status).toBe(200);
    expect(await append.json()).toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 1 });

    const read = await s.app.request(
      `/api/oar/sessions/${session.id}/records?viewKind=worker&afterSeq=0&limit=10`,
      {
        headers: ownerHeaders(),
      },
    );
    expect(read.status).toBe(200);
    const body = (await read.json()) as {
      records: Array<{ payload: { text: string } }>;
    };
    expect(body.records).toHaveLength(1);
    expect(body.records[0]?.payload.text).not.toContain('sk-12345678901234567890');
    expect(body.records[0]?.payload.text).toContain('[REDACTED]');
  });

  test('another machine cannot append to a session it does not own', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const firstId = insertMachine(s, { name: 'first' });
    const secondId = insertMachine(s, { name: 'second' });
    const firstToken = machineToken(s, firstId);
    const secondToken = machineToken(s, secondId);
    const session = await createSession(s, firstToken, firstId);
    const response = await s.app.request(`/api/machine/oar/sessions/${session.id}/append`, {
      method: 'POST',
      headers: machineHeaders(secondToken),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        records: [{ oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'foreign' } }],
      }),
    });
    expect(response.status).toBe(404);
  });

  test('machine cannot create a session for another team and owner read requires auth', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const wrongTeam = await s.app.request('/api/machine/oar/sessions', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({ teamId: 'other-team', kind: 'worker', runtime: 'antigravity' }),
    });
    expect(wrongTeam.status).toBe(403);
    const unauthenticated = await s.app.request('/api/oar/sessions/session-1/records');
    expect(unauthenticated.status).toBe(401);
  });

  test('stream sequence gaps surface as a client-visible conflict rather than a 500', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const session = await createSession(s, token, machineId);
    const response = await s.app.request(`/api/machine/oar/sessions/${session.id}/append`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        records: [{ oarSeq: 1, at: 1, kind: 'assistant', payload: { text: 'gap' } }],
      }),
    });
    expect(response.status).toBe(409);
  });
});
