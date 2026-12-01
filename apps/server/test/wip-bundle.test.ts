import { Buffer } from 'node:buffer';
import type { Hono } from 'hono';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  team as teamTable,
} from '../src/db/schema.js';
import { bootServer, issueApiKey, seedRoute } from './helpers.js';

const disposables: (() => void)[] = [];
afterEach(() => {
  for (const d of disposables.splice(0)) d();
});

async function enrollRunner(app: Hono, cred: string, teamId: string, name: string) {
  const res = await app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${cred}`, 'content-type': 'application/json' },
    body: JSON.stringify(readyMachine({ teamId, name, cliVersion: '9.9.9' })),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { token: string; machineId: string };
}

function makeFakeBundle(label: string): Uint8Array {
  return new Uint8Array(
    Buffer.from(`# v2 git bundle\n${'a'.repeat(40)} HEAD\n\nPACK-${label}`, 'utf8'),
  );
}

describe('WIP bundle machine endpoints (R3)', () => {
  test('supports monotonic optimistic lock, binary download, 25 MiB cap, and cross-team isolation', async () => {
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
      .values({ id: 'chief-wip-1', userId: s.user.id, teamId: s.team.id, createdAt: now })
      .run();
    const convId = 'chief-thread-wip-1';
    s.db
      .insert(chiefThreadTable)
      .values({
        id: convId,
        chiefId: 'chief-wip-1',
        userId: s.user.id,
        teamId: s.team.id,
        sessionId: 'sess-wip-1',
        sessionOpenedAt: now,
        title: 'WIP thread',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const meta0 = await s.app.request(`/api/machine/workspaces/${convId}/wip-bundle/meta`, {
      headers: { authorization: `Bearer ${b.token}` },
    });
    expect(meta0.status).toBe(200);
    expect(await meta0.json()).toEqual({
      version: 0,
      updatedAt: 0,
      updatedByMachineId: null,
      headSha: null,
      baseSha: null,
      hasWipCommit: false,
      bundleSizeBytes: 0,
    });

    const headA = '1'.repeat(40);
    const baseA = `${'0'.repeat(39)}2`;
    const bundle1 = makeFakeBundle('runner-a');
    const put1 = await s.app.request(`/api/machine/workspaces/${convId}/wip-bundle`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${a.token}`,
        'content-type': 'application/octet-stream',
        'x-cairn-wip-expected-version': '0',
        'x-cairn-wip-head-sha': headA,
        'x-cairn-wip-base-sha': baseA,
        'x-cairn-wip-dirty': '1',
      },
      body: bundle1,
    });
    expect(put1.status).toBe(200);
    expect(await put1.json()).toEqual({ ok: true, version: 1 });

    const download = await s.app.request(`/api/machine/workspaces/${convId}/wip-bundle?version=1`, {
      headers: { authorization: `Bearer ${b.token}` },
    });
    expect(download.status).toBe(200);
    expect(download.headers.get('x-cairn-wip-version')).toBe('1');
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bundle1);

    const skewDownload = await s.app.request(
      `/api/machine/workspaces/${convId}/wip-bundle?version=2`,
      {
        headers: { authorization: `Bearer ${b.token}` },
      },
    );
    expect(skewDownload.status).toBe(409);
    expect(await skewDownload.json()).toMatchObject({ currentVersion: 1 });

    const stalePut = await s.app.request(`/api/machine/workspaces/${convId}/wip-bundle`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${a.token}`,
        'content-type': 'application/octet-stream',
        'x-cairn-wip-expected-version': '0',
        'x-cairn-wip-head-sha': headA,
        'x-cairn-wip-base-sha': baseA,
        'x-cairn-wip-dirty': '1',
      },
      body: makeFakeBundle('stale'),
    });
    expect(stalePut.status).toBe(409);
    expect(await stalePut.json()).toMatchObject({ currentVersion: 1 });

    const oversized = await s.app.request(`/api/machine/workspaces/${convId}/wip-bundle`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${b.token}`,
        'content-type': 'application/octet-stream',
        'x-cairn-wip-expected-version': '1',
        'x-cairn-wip-head-sha': headA,
        'x-cairn-wip-base-sha': baseA,
        'x-cairn-wip-dirty': '1',
      },
      body: new Uint8Array(25 * 1024 * 1024 + 1),
    });
    expect(oversized.status).toBe(413);

    s.db
      .insert(teamTable)
      .values({ id: 'team-other', name: 'Other', plan: 'free', createdAt: now })
      .run();
    s.db
      .insert(chiefTable)
      .values({ id: 'chief-other', userId: s.user.id, teamId: 'team-other', createdAt: now })
      .run();
    s.db
      .insert(chiefThreadTable)
      .values({
        id: 'chief-thread-other',
        chiefId: 'chief-other',
        userId: s.user.id,
        teamId: 'team-other',
        sessionId: 'sess-other',
        sessionOpenedAt: now,
        title: 'Foreign',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const cross = await s.app.request(
      '/api/machine/workspaces/chief-thread-other/wip-bundle/meta',
      {
        headers: { authorization: `Bearer ${a.token}` },
      },
    );
    expect(cross.status).toBe(404);
  });
});
