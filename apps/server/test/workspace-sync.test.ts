import { createHash } from 'node:crypto';
import type { Hono } from 'hono';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  chiefMessage as chiefMessageTable,
  chief as chiefTable,
  chiefThread as chiefThreadTable,
} from '../src/db/schema.js';
import { bootServer, issueApiKey, seedRoute } from './helpers.js';

const disposables: (() => void)[] = [];
afterEach(() => {
  for (const d of disposables.splice(0)) d();
});

function sha256Hex(buf: Uint8Array | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function enrollRunner(app: Hono, cred: string, teamId: string, name: string) {
  const res = await app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${cred}`, 'content-type': 'application/json' },
    body: JSON.stringify(readyMachine({ teamId, name, cliVersion: '9.9.9' })),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { token: string; machineId: string };
}

async function setupServerWithThread() {
  const s = bootServer({ claimHoldMs: 100 });
  disposables.push(() => s.dispose());
  const a = await enrollRunner(s.app, await issueApiKey(s), s.team.id, 'runner-a');
  const b = await enrollRunner(s.app, await issueApiKey(s), s.team.id, 'runner-b');
  seedRoute(s, 'coordinator', {
    provider: 'stub-gw',
    modelId: 'stub-model',
    machineId: a.machineId,
  });
  const now = Date.now();
  s.db
    .insert(chiefTable)
    .values({ id: 'chief-1', userId: s.user.id, teamId: s.team.id, createdAt: now })
    .run();
  s.db
    .insert(chiefThreadTable)
    .values({
      id: 'chief-thread-sync-1',
      chiefId: 'chief-1',
      userId: s.user.id,
      teamId: s.team.id,
      sessionId: 'sess-sync-1',
      sessionOpenedAt: now,
      title: 'Ordinary chat',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return { s, a, b, threadId: 'chief-thread-sync-1' };
}

function machineReq(app: Hono, token: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  let rawBody: ArrayBuffer | string | undefined;
  if (body instanceof Uint8Array) {
    headers['content-type'] = 'application/octet-stream';
    rawBody = BodyBytes(body);
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    rawBody = JSON.stringify(body);
  }
  return Promise.resolve(app.request(path, { method, headers, body: rawBody }));
}

function BodyBytes(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

describe('R2 conversation workspace incremental sync API', () => {
  test('supports incremental blob deduplication, monotonic commit versions, and offline message file fallback', async () => {
    const { s, a, b, threadId } = await setupServerWithThread();

    const initRes = await machineReq(
      s.app,
      a.token,
      'GET',
      `/api/machine/workspaces/${threadId}/manifest`,
    );
    expect(initRes.status).toBe(200);
    expect(await initRes.json()).toMatchObject({ version: 0, files: [] });

    const content = new TextEncoder().encode('hello from runner A\n');
    const digest = sha256Hex(content);

    const miss1 = await machineReq(
      s.app,
      a.token,
      'POST',
      `/api/machine/workspaces/${threadId}/missing-blobs`,
      { digests: [digest] },
    );
    expect(miss1.status).toBe(200);
    expect(await miss1.json()).toEqual({ missing: [digest] });

    const putRes = await machineReq(
      s.app,
      a.token,
      'PUT',
      `/api/machine/workspaces/${threadId}/blobs/${digest}`,
      content,
    );
    expect(putRes.status).toBe(200);

    const commitRes = await machineReq(
      s.app,
      a.token,
      'POST',
      `/api/machine/workspaces/${threadId}/commit`,
      {
        expectedVersion: 0,
        files: [
          {
            path: 'notes/summary.md',
            sha256: digest,
            sizeBytes: content.byteLength,
            mtimeMs: 1000,
          },
        ],
      },
    );
    expect(commitRes.status).toBe(200);
    expect(await commitRes.json()).toMatchObject({ ok: true, version: 1 });

    const miss2 = await machineReq(
      s.app,
      b.token,
      'POST',
      `/api/machine/workspaces/${threadId}/missing-blobs`,
      { digests: [digest] },
    );
    expect(miss2.status).toBe(200);
    expect(await miss2.json()).toEqual({ missing: [] });

    const blobGet = await machineReq(
      s.app,
      b.token,
      'GET',
      `/api/machine/workspaces/${threadId}/blobs/${digest}`,
    );
    expect(blobGet.status).toBe(200);
    expect(new TextDecoder().decode(await blobGet.arrayBuffer())).toBe('hello from runner A\n');

    s.db
      .insert(chiefMessageTable)
      .values({
        id: 'msg-sync-1',
        threadId,
        role: 'assistant',
        content: [{ type: 'text', text: 'Saved output to notes/summary.md.' }],
        fileSource: {
          stepId: 'step-sync-1',
          machineId: a.machineId,
          generation: 1,
          workspace: 'w'.repeat(40),
        },
        createdAt: Date.now(),
      })
      .run();
    const offlineRead = await s.app.request(
      `/api/conversations/${threadId}/messages/msg-sync-1/file`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'notes/summary.md' }),
      },
    );
    expect(offlineRead.status).toBe(200);
    expect(await offlineRead.json()).toEqual({ status: 'ok', text: 'hello from runner A\n' });

    const unreferencedRead = await s.app.request(
      `/api/conversations/${threadId}/messages/msg-sync-1/file`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'notes/other.md' }),
      },
    );
    expect(unreferencedRead.status).toBe(404);
  });

  test('rejects stale version commits with 409 conflict without losing newer runner state', async () => {
    const { s, a, b, threadId } = await setupServerWithThread();
    const contentA = new TextEncoder().encode('v1');
    const digestA = sha256Hex(contentA);
    await machineReq(
      s.app,
      a.token,
      'PUT',
      `/api/machine/workspaces/${threadId}/blobs/${digestA}`,
      contentA,
    );
    const v1 = await machineReq(
      s.app,
      a.token,
      'POST',
      `/api/machine/workspaces/${threadId}/commit`,
      {
        expectedVersion: 0,
        files: [
          { path: 'state.txt', sha256: digestA, sizeBytes: contentA.byteLength, mtimeMs: 1000 },
        ],
      },
    );
    expect(v1.status).toBe(200);

    const contentB = new TextEncoder().encode('v2 from B');
    const digestB = sha256Hex(contentB);
    await machineReq(
      s.app,
      b.token,
      'PUT',
      `/api/machine/workspaces/${threadId}/blobs/${digestB}`,
      contentB,
    );
    const v2 = await machineReq(
      s.app,
      b.token,
      'POST',
      `/api/machine/workspaces/${threadId}/commit`,
      {
        expectedVersion: 1,
        files: [
          { path: 'state.txt', sha256: digestB, sizeBytes: contentB.byteLength, mtimeMs: 2000 },
        ],
      },
    );
    expect(v2.status).toBe(200);

    const stale = await machineReq(
      s.app,
      a.token,
      'POST',
      `/api/machine/workspaces/${threadId}/commit`,
      {
        expectedVersion: 1,
        files: [
          { path: 'state.txt', sha256: digestA, sizeBytes: contentA.byteLength, mtimeMs: 1500 },
        ],
      },
    );
    expect(stale.status).toBe(409);

    const latest = await machineReq(
      s.app,
      a.token,
      'GET',
      `/api/machine/workspaces/${threadId}/manifest`,
    );
    expect(await latest.json()).toMatchObject({
      version: 2,
      files: [{ path: 'state.txt', sha256: digestB }],
    });
  });

  test('rejects path traversal, excluded/bad digests, unuploaded blobs, and size/count caps', async () => {
    const { s, a, threadId } = await setupServerWithThread();
    const sample = new TextEncoder().encode('ok');
    const sampleSha = sha256Hex(sample);
    await machineReq(
      s.app,
      a.token,
      'PUT',
      `/api/machine/workspaces/${threadId}/blobs/${sampleSha}`,
      sample,
    );

    for (const badPath of [
      '../escape.txt',
      '/abs/path.txt',
      'a/../../b.txt',
      'C:/win.txt',
      'bad\0.txt',
    ]) {
      const res = await machineReq(
        s.app,
        a.token,
        'POST',
        `/api/machine/workspaces/${threadId}/commit`,
        {
          expectedVersion: 0,
          files: [{ path: badPath, sha256: sampleSha, sizeBytes: sample.byteLength, mtimeMs: 1 }],
        },
      );
      expect(res.status).toBe(400);
    }

    const mismatch = await machineReq(
      s.app,
      a.token,
      'PUT',
      `/api/machine/workspaces/${threadId}/blobs/${'0'.repeat(64)}`,
      sample,
    );
    expect(mismatch.status).toBe(400);

    const missingCommit = await machineReq(
      s.app,
      a.token,
      'POST',
      `/api/machine/workspaces/${threadId}/commit`,
      {
        expectedVersion: 0,
        files: [{ path: 'ghost.txt', sha256: 'f'.repeat(64), sizeBytes: 10, mtimeMs: 1 }],
      },
    );
    expect(missingCommit.status).toBe(400);

    const bigFiles = Array.from({ length: 6 }, (_, i) => ({
      path: `part-${i}.bin`,
      sha256: sampleSha,
      sizeBytes: 5 * 1024 * 1024,
      mtimeMs: 1,
    }));
    const overTotal = await machineReq(
      s.app,
      a.token,
      'POST',
      `/api/machine/workspaces/${threadId}/commit`,
      { expectedVersion: 0, files: bigFiles },
    );
    expect(overTotal.status).toBe(400);
  });
});
