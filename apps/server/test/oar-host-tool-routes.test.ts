import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { designVersion, machine, project, todo } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-host-tools';

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machine.id, machineId))
    .run();
  return token;
}

function headers(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

async function seedSession(s: TestServer, machineId: string): Promise<string> {
  const response = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: headers(machineToken(s, machineId)),
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: `agy-${machineId}`,
    }),
  });
  const body = (await response.json()) as { session: { id: string } };
  return body.session.id;
}

function seedTodo(s: TestServer, sessionId: string): string {
  const id = newRecordId();
  const projectId = newRecordId();
  const at = nowMs();
  s.db.insert(project).values({ id: projectId, name: 'host-tools', teamId: s.team.id }).run();
  s.db
    .insert(todo)
    .values({
      id,
      teamId: s.team.id,
      projectId,
      title: 'host tool artifact',
      phase: 'building',
      phaseAt: at,
      seqNum: 1,
      latestBuildId: sessionId,
    })
    .run();
  return id;
}

describe('OAR worker host-tool routes', () => {
  test('ask_user and request_approval forward owner-visible cards', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-host-tools' });
    const token = machineToken(s, machineId);

    const question = await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        requestId: 'req-question-1',
        questions: [{ header: 'Choice', question: 'Which?', options: [{ label: 'A' }] }],
      }),
    });
    expect(question.status).toBe(200);
    expect(await question.json()).toMatchObject({ requestId: 'req-question-1' });

    const approval = await s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ requestId: 'req-approval-1', text: 'Deploy?' }),
    });
    expect(approval.status).toBe(200);
    expect(await approval.json()).toMatchObject({ cardId: expect.any(String) });
  });

  test('attach_file records a version against the runner active session', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-host-attach' });
    const token = machineToken(s, machineId);
    const sessionId = await seedSession(s, machineId);
    const todoId = seedTodo(s, sessionId);

    const response = await s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        fileName: 'report.html',
        caption: 'report',
        contentBase64: Buffer.from('<html><body>v1</body></html>', 'utf8').toString('base64'),
      }),
    });
    expect(response.status).toBe(200);
    const attached = (await response.json()) as { token: string; sha256: string };
    expect(attached.token).toContain('![report]');
    expect(attached.token).toContain('.html');

    const versions = await s.db.select().from(designVersion).all();
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ scopeKey: todoId, seq: 1, todoId });

    const repeat = await s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        fileName: 'report.html',
        contentBase64: Buffer.from('<html><body>v2</body></html>', 'utf8').toString('base64'),
      }),
    });
    expect(repeat.status).toBe(200);
    expect((await s.db.select().from(designVersion).all()).map((row) => row.seq)).toEqual([1, 2]);
  });
});
