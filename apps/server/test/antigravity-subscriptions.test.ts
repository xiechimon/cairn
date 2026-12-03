import { DEFAULT_ANTIGRAVITY_MODELS, type MachineAntigravityVerifyBody } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  antigravitySubscription,
  build as buildTable,
  machine as machineTable,
  pairedDevice,
  step as stepTable,
  team,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import {
  antigravitySubscriptionAllowsRunner,
  openAntigravitySubscription,
} from '../src/services/antigravity-subscriptions.js';
import { issueBrowserSession } from '../src/services/browser-session.js';
import { requestAntigravityVerify } from '../src/services/machine-antigravity-verify.js';
import { MachineWakeHub } from '../src/services/machine-wake-hub.js';
import { markPresence } from '../src/services/machines.js';
import { getModelSources } from '../src/services/providers.js';
import { runnerProbeQueue } from '../src/services/runner-probe-queue.js';
import {
  bootServer,
  insertAntigravitySubscription,
  insertMachine,
  postProject,
  req,
  seedRoute,
  type TestServer,
} from './helpers.js';
import { insertStepFixture } from './step-groups-fixture.js';

function attachLiveVerifier(
  s: TestServer,
  machineId: string,
  reply: (
    checkId: string,
    token: string,
  ) =>
    | Omit<MachineAntigravityVerifyBody, 'checkId'>
    | Promise<Omit<MachineAntigravityVerifyBody, 'checkId'> | null>
    | null,
): { token: string; checkIds: string[]; release: () => void } {
  const token = `machine-token-${machineId}-${Math.random().toString(36).slice(2)}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  const checkIds: string[] = [];
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
    if (ev.type !== 'antigravity.verify') return;
    checkIds.push(ev.checkId);
    void Promise.resolve(reply(ev.checkId, token)).then(async (body) => {
      if (body === null) return;
      await s.app.request('/api/machine/antigravity/verify', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ checkId: ev.checkId, ...body }),
      });
    });
  });
  return { token, checkIds, release };
}

const disposables: (() => void)[] = [];
afterEach(() => {
  for (const d of disposables.splice(0)) d();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('model turn runner queue boundaries', () => {
  test('wrong machine and stale connection cannot claim or finish another request', async () => {
    const hub = new MachineWakeHub();
    const ids: string[] = [];
    const queue = runnerProbeQueue<string, { status: 'ok' }>((_hub, _machine, id) => {
      ids.push(id);
      return true;
    });
    const close = hub.subscribeMachine('team', 'runner', () => {});
    const connection = hub.connectionId('runner')!;
    const result = queue.dispatch(
      hub,
      ['runner'],
      () => 'private claim',
      () => true,
    );
    expect(queue.claim(hub, ids[0]!, 'other-runner', connection)).toBeUndefined();
    expect(queue.claim(hub, ids[0]!, 'runner', 'stale')).toBeUndefined();
    expect(queue.finish(hub, ids[0]!, 'runner', connection, { status: 'ok' })).toBe('missing');
    expect(queue.claim(hub, ids[0]!, 'runner', connection)).toBe('private claim');
    expect(queue.finish(hub, ids[0]!, 'runner', 'stale', { status: 'ok' })).toBe('missing');
    expect(queue.finish(hub, ids[0]!, 'runner', connection, { status: 'ok' })).toBe('accepted');
    expect(await result).toEqual({ status: 'ok' });
    close();
  });

  test('account revocation before claim or result prevents disclosure and success', async () => {
    const hub = new MachineWakeHub();
    const ids: string[] = [];
    const queue = runnerProbeQueue<string, { status: 'ok' }>((_hub, _machine, id) => {
      ids.push(id);
      return true;
    });
    const close = hub.subscribeMachine('team', 'runner', () => {});
    const connection = hub.connectionId('runner')!;
    let authorized = true;
    const read = vi.fn(() => 'secret');
    const first = queue.dispatch(hub, ['runner'], read, () => authorized);
    authorized = false;
    expect(queue.claim(hub, ids[0]!, 'runner', connection)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(await first).toEqual({ status: 'failed', failure: 'auth' });
    authorized = true;
    const second = queue.dispatch(hub, ['runner'], read, () => authorized);
    expect(queue.claim(hub, ids[1]!, 'runner', connection)).toBe('secret');
    authorized = false;
    expect(queue.finish(hub, ids[1]!, 'runner', connection, { status: 'ok' })).toBe('revoked');
    expect(await second).toEqual({ status: 'failed', failure: 'auth' });
    close();
  });

  test('disconnect releases the slot and a late reply cannot finish the replacement request', async () => {
    const hub = new MachineWakeHub();
    const ids: string[] = [];
    const queue = runnerProbeQueue<string, { status: 'ok' }>((_hub, _machine, id) => {
      ids.push(id);
      return true;
    });
    const close = hub.subscribeMachine('team', 'runner', () => {});
    const oldConnection = hub.connectionId('runner')!;
    const first = queue.dispatch(
      hub,
      ['runner'],
      () => 'first',
      () => true,
    );
    expect(queue.claim(hub, ids[0]!, 'runner', oldConnection)).toBe('first');
    close();
    expect(await first).toEqual({ status: 'failed', failure: 'network' });
    const closeReplacement = hub.subscribeMachine('team', 'runner', () => {});
    const connection = hub.connectionId('runner')!;
    const second = queue.dispatch(
      hub,
      ['runner'],
      () => 'second',
      () => true,
    );
    expect(queue.finish(hub, ids[0]!, 'runner', oldConnection, { status: 'ok' })).toBe('missing');
    expect(queue.claim(hub, ids[1]!, 'runner', oldConnection)).toBeUndefined();
    expect(queue.claim(hub, ids[1]!, 'runner', connection)).toBe('second');
    expect(queue.finish(hub, ids[1]!, 'runner', connection, { status: 'ok' })).toBe('accepted');
    expect(await second).toEqual({ status: 'ok' });
    closeReplacement();
  });

  test('no candidate or offline Runner fails without sending a request', async () => {
    const hub = new MachineWakeHub();
    const send = vi.fn(() => true);
    const queue = runnerProbeQueue<string, { status: 'ok' }>(send);
    expect(
      await queue.dispatch(
        hub,
        [],
        () => 'claim',
        () => true,
      ),
    ).toEqual({
      status: 'failed',
      failure: 'network',
    });
    expect(
      await queue.dispatch(
        hub,
        ['offline'],
        () => 'claim',
        () => true,
      ),
    ).toEqual({
      status: 'failed',
      failure: 'network',
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('total queue deadline starts at dispatch, not when the Runner claims the prompt', async () => {
    vi.useFakeTimers();
    const hub = new MachineWakeHub();
    const ids: string[] = [];
    const queue = runnerProbeQueue<string, { status: 'ok' }>((_hub, _machine, id) => {
      ids.push(id);
      return true;
    });
    const close = hub.subscribeMachine('team', 'runner', () => {});
    const connection = hub.connectionId('runner')!;
    const result = queue.dispatch(
      hub,
      ['runner'],
      () => 'claim',
      () => true,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(queue.claim(hub, ids[0]!, 'runner', connection)).toBe('claim');
    await vi.advanceTimersByTimeAsync(24_999);
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ status: 'failed', failure: 'timeout' });
    expect(queue.finish(hub, ids[0]!, 'runner', connection, { status: 'ok' })).toBe('missing');
    const replacement = queue.dispatch(
      hub,
      ['runner'],
      () => 'new',
      () => true,
    );
    expect(queue.claim(hub, ids[1]!, 'runner', connection)).toBe('new');
    expect(queue.finish(hub, ids[1]!, 'runner', connection, { status: 'ok' })).toBe('accepted');
    expect(await replacement).toEqual({ status: 'ok' });
    close();
  });
});

describe('antigravity subscriptions REST & model sources', () => {
  test('a model test reports an unavailable Runner rather than passing from the saved catalog', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, { label: 'Antigravity' });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const model = 'gemini-4-carbon';
    expect(
      (
        await req(s.app, 'PATCH', `${path}/${id}`, {
          models: [{ id: model, name: 'Gemini 4 Carbon' }],
        })
      ).status,
    ).toBe(200);
    const result = await req(s.app, 'POST', `${path}/${id}/test`, { model });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ status: 'failed', detail: null, latencyMs: null });
  });
  test('duplicate host model checks from separate requests are throttled rather than sharing the first result', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const name = 'host-turn-runner';
    const model = { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' };
    const id = insertMachine(s, {
      name,
      capabilities: {
        mcpServers: [],
        skills: [],
        modelTurnProbe: true,
        antigravity: { installed: true, authenticated: true, models: [model] },
      },
    });
    const token = 'registered-runner-fixture';
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(token) })
      .where(eq(machineTable.id, id))
      .run();
    const sent = deferred<string>();
    const close = s.machineHub.subscribeMachine(s.team.id, id, (event) => {
      if (event.type === 'provider.model-test') sent.resolve(event.requestId);
    });
    disposables.push(close);
    const connectionId = s.machineHub.connectionId(id);
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, { label: 'Antigravity', runnerId: id });
    expect(created.status).toBe(201);
    const account = (await created.json()) as { id: string };
    expect((await req(s.app, 'PATCH', `${path}/${account.id}`, { models: [model] })).status).toBe(
      200,
    );
    const result = req(s.app, 'POST', `${path}/${account.id}/test`, { model: model.id });
    const requestId = await sent.promise;
    const duplicate = await req(s.app, 'POST', `${path}/${account.id}/test`, { model: model.id });
    expect(duplicate.status).toBe(429);
    expect(await duplicate.json()).not.toMatchObject({ status: 'ok' });
    const machineRequest = (body: object) =>
      s.app.request(`/api/machine/provider/model-test/${requestId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect(
      (await machineRequest({ phase: 'claim', connectionId: 'wrong-connection' })).status,
    ).toBe(404);
    const claim = await machineRequest({ phase: 'claim', connectionId });
    expect(await claim.json()).toEqual({ mode: 'antigravity-host', model: model.id });
    expect(
      (await machineRequest({ phase: 'result', connectionId, result: { status: 'ok' } })).status,
    ).toBe(200);
    expect(await (await result).json()).toMatchObject({
      status: 'ok',
      failure: null,
      detail: null,
    });
  });

  test('deleting a host account mid-turn rejects the Runner result and fails the waiting request', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const model = { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' };
    const machineId = insertMachine(s, {
      name: 'revoked-host-turn-runner',
      capabilities: {
        mcpServers: [],
        skills: [],
        modelTurnProbe: true,
        antigravity: { installed: true, authenticated: true, models: [model] },
      },
    });
    const token = 'revoked-host-turn-token';
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(token) })
      .where(eq(machineTable.id, machineId))
      .run();
    const sent = deferred<string>();
    const close = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      if (event.type === 'provider.model-test') sent.resolve(event.requestId);
    });
    disposables.push(close);
    const connectionId = s.machineHub.connectionId(machineId);
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, { label: 'Antigravity', runnerId: machineId });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect((await req(s.app, 'PATCH', `${path}/${id}`, { models: [model] })).status).toBe(200);
    const waiting = req(s.app, 'POST', `${path}/${id}/test`, { model: model.id });
    const requestId = await sent.promise;
    const machineRequest = (body: object) =>
      s.app.request(`/api/machine/provider/model-test/${requestId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await machineRequest({ phase: 'claim', connectionId })).status).toBe(200);
    expect((await req(s.app, 'DELETE', `${path}/${id}`)).status).toBe(204);
    expect(
      (await machineRequest({ phase: 'result', connectionId, result: { status: 'ok' } })).status,
    ).toBe(409);
    expect(await (await waiting).json()).toMatchObject({ status: 'failed', failure: 'auth' });
  });

  test('supports host-keyring subscriptions without token and optional token subscriptions', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());

    const createdHost = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions`,
      {
        label: 'Mac Studio Keyring',
      },
    );
    expect(createdHost.status).toBe(201);
    const hostBody = (await createdHost.json()) as {
      id: string;
      kind: string;
      label: string;
      hasToken: boolean;
      enabled: boolean;
    };
    expect(hostBody).toMatchObject({
      kind: 'antigravity-subscription',
      label: 'Mac Studio Keyring',
      hasToken: false,
      enabled: true,
    });

    const tokenSecret = `AIzaSyA${'x'.repeat(28)}`;
    const createdToken = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions`,
      { label: 'Fallback API Key', token: tokenSecret },
    );
    expect(createdToken.status).toBe(201);
    const tokenBody = (await createdToken.json()) as {
      id: string;
      hasToken: boolean;
      enabled: boolean;
    };
    expect(tokenBody).toMatchObject({ hasToken: true, enabled: false });

    const listed = await req(s.app, 'GET', `/api/teams/${s.team.id}/antigravity-subscriptions`);
    expect(listed.status).toBe(200);
    const rawText = await listed.text();
    expect(rawText).not.toContain(tokenSecret);
    const rows = JSON.parse(rawText) as Array<{ id: string; hasToken: boolean }>;
    expect(rows).toHaveLength(2);

    const renamed = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${hostBody.id}`,
      { label: 'Workstation Keyring' },
    );
    expect(renamed.status).toBe(200);
    expect((await renamed.json()) as { label: string }).toMatchObject({
      label: 'Workstation Keyring',
    });

    const badRename = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${tokenBody.id}`,
      { label: `bad-${tokenSecret}` },
    );
    expect(badRename.status).toBe(400);
  });

  test('a step cannot fall back to host login if its subscription binding is absent, missing or expired', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const host = await req(s.app, 'POST', path, { label: 'Intentional host login' });
    const { id: hostId } = (await host.json()) as { id: string };
    const expired = await req(s.app, 'POST', path, {
      label: 'Expired key',
      token: `AIzaSyA${'e'.repeat(28)}`,
      expiresAt: Date.now() - 1000,
    });
    const { id: expiredId } = (await expired.json()) as { id: string };
    const open = (id?: string | null) =>
      openAntigravitySubscription({ db: s.db, box: s.secretBox }, s.team.id, 'antigravity', id);
    expect(open(hostId)).toBeUndefined();
    for (const id of [undefined, null, 'missing-bound-account', expiredId]) {
      expect(() => open(id)).toThrow(expect.objectContaining({ status: 409 }));
    }
  });

  test('verifies host-login connection via live probe on the bound Runner', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());

    const machineId = insertMachine(s, {
      name: 'agy-mac',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          version: '1.5.10',
          authenticated: true,
          source: 'local',
          models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
        },
      },
    });
    expect(machineId).toBeDefined();
    const verifier = attachLiveVerifier(s, machineId, () => ({
      installed: true,
      authenticated: true,
      version: '1.5.10',
      source: 'local',
      models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
      durationMs: 240,
    }));
    disposables.push(verifier.release);

    const sources = getModelSources({ db: s.db, box: s.secretBox }, s.team.id).sources;
    expect(sources).toContainEqual({
      runtime: 'antigravity',
      runnable: false,
      installed: true,
      hostname: 'agy-mac',
      machineId,
      models: [
        {
          id: 'gemini-4-carbon',
          name: 'Gemini 4 Carbon',
          slot: 'builtin',
          thinkingLevels: ['low', 'medium', 'high'],
          thinkingDefault: 'high',
        },
      ],
    });

    const created = await req(s.app, 'POST', `/api/teams/${s.team.id}/antigravity-subscriptions`, {
      label: 'Local Keyring',
    });
    const sub = (await created.json()) as { id: string };

    const okVerify = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}/verify`,
    );
    expect(okVerify.status).toBe(200);
    expect(await okVerify.json()).toMatchObject({
      ok: true,
      runnerName: 'agy-mac',
      check: { command: 'agy acp · agy-mac', durationMs: expect.any(Number) },
    });
    expect(verifier.checkIds).toHaveLength(1);

    const createdSecond = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions`,
      { label: 'Second Host Keyring' },
    );
    const second = (await createdSecond.json()) as { id: string };

    const switched = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${second.id}/enable`,
    );
    expect(switched.status).toBe(200);
    expect(verifier.checkIds).toHaveLength(2);
    const dbRows = s.db.select().from(antigravitySubscription).all();
    expect(dbRows.find((r) => r.id === sub.id)?.enabledAt).toBeNull();
    expect(dbRows.find((r) => r.id === second.id)?.enabledAt).not.toBeNull();
  });

  test('never reports pass without running a live check on the named Runner', async () => {
    const s = bootServer({
      githubFetch: async () => new Response('[]'),
      antigravityVerifyTimeoutMs: 50,
    });
    disposables.push(() => s.dispose());
    const runnerId = insertMachine(s, {
      name: 'studioMac',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
        },
      },
    });
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, { label: 'Mac', runnerId });
    const sub = (await created.json()) as { id: string };

    const disconnected = await req(s.app, 'POST', `${path}/${sub.id}/verify`);
    expect(disconnected.status).toBe(200);
    expect(await disconnected.json()).toMatchObject({
      ok: false,
      reason: 'unavailable',
      runnerName: 'studioMac',
      check: { ok: false, reason: 'unavailable', command: 'agy acp · studioMac' },
    });

    const createdSilent = await req(s.app, 'POST', path, { label: 'Silent Mac', runnerId });
    const silentSub = (await createdSilent.json()) as { id: string };
    const silent = attachLiveVerifier(s, runnerId, () => null);
    disposables.push(silent.release);

    const timedOut = await req(s.app, 'POST', `${path}/${silentSub.id}/verify`);
    expect(timedOut.status).toBe(200);
    expect(await timedOut.json()).toMatchObject({
      ok: false,
      reason: 'timeout',
      runnerName: 'studioMac',
      check: { ok: false, reason: 'timeout', command: 'agy acp · studioMac' },
    });
    expect(silent.checkIds).toHaveLength(1);
  });

  test('daemon-reported timeout and transient probe error preserve stored login and models', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const runnerId = insertMachine(s, {
      name: 'studioMac',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          version: '1.5.15',
          models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
        },
      },
    });
    let replyMode: 'timeout' | 'error' = 'timeout';
    const probe = attachLiveVerifier(s, runnerId, () =>
      replyMode === 'timeout'
        ? {
            installed: true,
            authenticated: false,
            timedOut: true,
            durationMs: 35_000,
          }
        : {
            installed: true,
            authenticated: false,
            error: 'antigravity probe exited (1)',
            durationMs: 410,
          },
    );
    disposables.push(probe.release);

    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, { label: 'Mac', runnerId });
    const sub = (await created.json()) as { id: string };

    const res = await req(s.app, 'POST', `${path}/${sub.id}/verify`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: false,
      reason: 'timeout',
      runnerName: 'studioMac',
      check: { ok: false, reason: 'timeout', command: 'agy acp · studioMac', durationMs: 35_000 },
    });
    expect(
      s.db.select().from(machineTable).where(eq(machineTable.id, runnerId)).get()?.capabilities
        ?.antigravity,
    ).toMatchObject({
      installed: true,
      authenticated: true,
      models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
    });

    replyMode = 'error';
    const created2 = await req(s.app, 'POST', path, { label: 'Mac 2', runnerId });
    const sub2 = (await created2.json()) as { id: string };
    const errRes = await req(s.app, 'POST', `${path}/${sub2.id}/verify`);
    expect(errRes.status).toBe(200);
    expect(await errRes.json()).toMatchObject({
      ok: false,
      reason: 'failed',
      runnerName: 'studioMac',
      check: { ok: false, reason: 'failed', command: 'agy acp · studioMac', durationMs: 410 },
    });
    expect(
      s.db.select().from(machineTable).where(eq(machineTable.id, runnerId)).get()?.capabilities
        ?.antigravity,
    ).toMatchObject({
      installed: true,
      authenticated: true,
      models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
    });
  });

  test('binding a Runner via PATCH clears a stale verify rate-limit window so Verify succeeds immediately', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    insertMachine(s, {
      name: 'Studio-Mac-mini',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: { installed: true, authenticated: false, models: [] },
      },
    });
    const macId = insertMachine(s, {
      name: 'studioMac',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: false,
          models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
        },
      },
    });
    const probe = attachLiveVerifier(s, macId, () => ({
      installed: true,
      authenticated: true,
      version: '1.5.15',
      source: 'managed',
      models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
      durationMs: 420,
    }));
    disposables.push(probe.release);

    s.db
      .insert(antigravitySubscription)
      .values({ id: 'legacy-unbound', label: 'Antigravity 订阅', teamId: s.team.id, createdAt: 1 })
      .run();

    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const first = await req(s.app, 'POST', `${path}/legacy-unbound/verify`);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: false, reason: 'unavailable' });

    s.db
      .update(machineTable)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          antigravity: {
            installed: true,
            authenticated: true,
            models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
          },
        },
      })
      .where(eq(machineTable.id, macId))
      .run();

    const bound = await req(s.app, 'PATCH', `${path}/legacy-unbound`, { runnerId: macId });
    expect(bound.status).toBe(200);

    const second = await req(s.app, 'POST', `${path}/legacy-unbound/verify`);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      ok: true,
      runnerName: 'studioMac',
      check: { command: 'agy acp · studioMac' },
    });
  });

  test('requestAntigravityVerify settles cleanly without TDZ error when pushAntigravityVerify fails synchronously', async () => {
    const machineHub = new MachineWakeHub();
    const release = machineHub.subscribeMachine('team-1', 'm-sync-fail', () => {
      throw new Error('stream write failed');
    });
    try {
      const outcome = await requestAntigravityVerify({ machineHub }, 'm-sync-fail');
      expect(outcome).toEqual({ ok: false, reason: 'unavailable' });
    } finally {
      release();
    }
  });

  test('names which runner is logged in or not, probes only the bound Runner, and rejects cross-runner replies', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const macId = insertMachine(s, {
      name: 'studioMac',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
        },
      },
    });
    const miniId = insertMachine(s, {
      name: 'Studio-Mac-mini',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: false,
          models: [],
        },
      },
    });
    s.db.update(team).set({ defaultMachineId: miniId }).where(eq(team.id, s.team.id)).run();

    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const createdMac = await req(s.app, 'POST', path, { label: 'Mac Sub', runnerId: macId });
    const macSub = (await createdMac.json()) as { id: string };
    const createdMini = await req(s.app, 'POST', path, { label: 'Mini Sub', runnerId: miniId });
    const miniSub = (await createdMini.json()) as { id: string };

    const listed = (await (await req(s.app, 'GET', path)).json()) as Array<Record<string, unknown>>;
    expect(listed.find((row) => row.id === macSub.id)).toMatchObject({
      runnerId: macId,
      runnerName: 'studioMac',
      runnerLogin: 'ok',
      runnerLogins: [
        { runnerId: miniId, name: 'Studio-Mac-mini', online: true, status: 'missing_local_login' },
        { runnerId: macId, name: 'studioMac', online: true, status: 'ok' },
      ],
    });
    expect(listed.find((row) => row.id === miniSub.id)).toMatchObject({
      runnerId: miniId,
      runnerName: 'Studio-Mac-mini',
      runnerLogin: 'missing_local_login',
      runnerLogins: [
        { runnerId: miniId, name: 'Studio-Mac-mini', online: true, status: 'missing_local_login' },
        { runnerId: macId, name: 'studioMac', online: true, status: 'ok' },
      ],
    });

    const miniProbe = attachLiveVerifier(s, miniId, () => ({
      installed: true,
      authenticated: false,
      version: '1.5.10',
      source: 'managed',
      models: [],
      durationMs: 185,
    }));
    disposables.push(miniProbe.release);

    let spoofStatus = 0;
    const macProbe = attachLiveVerifier(s, macId, async (checkId) => {
      const spoofed = await s.app.request('/api/machine/antigravity/verify', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${miniProbe.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          checkId,
          installed: true,
          authenticated: false,
          durationMs: 10,
        }),
      });
      spoofStatus = spoofed.status;
      return {
        installed: true,
        authenticated: true,
        version: '1.5.10',
        source: 'managed',
        models: [
          { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
        ],
        durationMs: 420,
      };
    });
    disposables.push(macProbe.release);

    const macVerified = await req(s.app, 'POST', `${path}/${macSub.id}/verify`);
    expect(macVerified.status).toBe(200);
    const macResult = (await macVerified.json()) as {
      ok: boolean;
      runnerName?: string;
      check?: { command: string; durationMs: number };
    };
    expect(macResult).toMatchObject({
      ok: true,
      runnerName: 'studioMac',
      check: { command: 'agy acp · studioMac' },
    });
    expect(macResult.check?.durationMs).toBeGreaterThanOrEqual(420);
    expect(spoofStatus).toBe(404);
    expect(macProbe.checkIds).toHaveLength(1);
    expect(miniProbe.checkIds).toHaveLength(0);

    s.db
      .update(machineTable)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          antigravity: { installed: true, authenticated: true, models: [] },
        },
      })
      .where(eq(machineTable.id, miniId))
      .run();

    const miniVerified = await req(s.app, 'POST', `${path}/${miniSub.id}/verify`);
    expect(miniVerified.status).toBe(200);
    const miniResult = (await miniVerified.json()) as {
      ok: boolean;
      reason?: string;
      runnerName?: string;
      check?: { command: string; durationMs: number };
    };
    expect(miniResult).toMatchObject({
      ok: false,
      reason: 'missing_local_login',
      runnerName: 'Studio-Mac-mini',
      check: { command: 'agy acp · Studio-Mac-mini' },
    });
    expect(miniResult.check?.durationMs).toBeGreaterThanOrEqual(185);
    expect(miniProbe.checkIds).toHaveLength(1);
    expect(
      s.db.select().from(machineTable).where(eq(machineTable.id, miniId)).get()?.capabilities
        ?.antigravity?.authenticated,
    ).toBe(false);
  });

  test.each([
    [
      'bound signed out with signed-in peer',
      true,
      true,
      false,
      true,
      'missing_local_login',
      'auth',
      'bound',
    ],
    [
      'bound offline with signed-in peer',
      true,
      false,
      true,
      true,
      'unavailable',
      'not-found',
      'bound',
    ],
    ['bound signed in with signed-in peer', true, true, true, true, 'ok', null, 'bound'],
    ['unbound signed out with signed-in peer', false, true, false, true, 'ok', null, 'other'],
    ['unbound offline with signed-in peer', false, false, true, true, 'ok', null, 'other'],
    ['unbound signed in with both peers', false, true, true, true, 'ok', null, 'bound'],
  ] as const)(
    'routes verification and models when %s',
    async (_state, bindRunner, online, authenticated, otherAuthenticated, expectedStatus, expectedFailure, expectedRunner) => {
      const s = bootServer({ githubFetch: async () => new Response('[]') });
      disposables.push(() => s.dispose());
      const ownModel = { id: 'bound-model', name: 'Bound model' };
      const otherModel = { id: 'other-model', name: 'Other model' };
      const runnerId = insertMachine(s, {
        name: 'bound',
        capabilities: {
          mcpServers: [],
          skills: [],
          antigravity: { installed: true, authenticated: true, models: [ownModel] },
        },
      });
      const otherId = insertMachine(s, {
        name: 'other',
        capabilities: {
          mcpServers: [],
          skills: [],
          antigravity: { installed: true, authenticated: otherAuthenticated, models: [otherModel] },
        },
      });
      const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
      const created = await req(s.app, 'POST', path, {
        label: bindRunner ? 'Bound' : 'Shared',
        ...(bindRunner ? { runnerId } : {}),
      });
      expect(created.status).toBe(201);
      const sub = (await created.json()) as { id: string };
      s.db
        .update(machineTable)
        .set({
          online,
          capabilities: {
            mcpServers: [],
            skills: [],
            antigravity: { installed: true, authenticated, models: [ownModel] },
          },
        })
        .where(eq(machineTable.id, runnerId))
        .run();
      if (online) {
        const boundVerifier = attachLiveVerifier(s, runnerId, () => ({
          installed: true,
          authenticated,
          models: [ownModel],
          durationMs: 120,
        }));
        disposables.push(boundVerifier.release);
      }
      const otherVerifier = attachLiveVerifier(s, otherId, () => ({
        installed: true,
        authenticated: otherAuthenticated,
        models: [otherModel],
        durationMs: 120,
      }));
      disposables.push(otherVerifier.release);

      const verified = await req(s.app, 'POST', `${path}/${sub.id}/verify`);
      expect(verified.status).toBe(200);
      expect
        .soft(await verified.json())
        .toMatchObject(
          expectedFailure === null
            ? { ok: true, runnerName: expectedRunner }
            : { ok: false, reason: expectedStatus, runnerName: 'bound' },
        );

      const catalog = await req(s.app, 'POST', `${path}/${sub.id}/upstream-models`);
      expect(catalog.status).toBe(200);
      const expectedModels =
        expectedFailure !== null
          ? []
          : bindRunner
            ? [ownModel]
            : [
                ...(online && authenticated ? [ownModel] : []),
                ...(otherAuthenticated ? [otherModel] : []),
              ];
      expect
        .soft(await catalog.json())
        .toMatchObject(
          expectedFailure === null
            ? { status: 'ok', models: expectedModels }
            : { status: 'fallback', failure: expectedFailure },
        );

      const list = await req(s.app, 'GET', path);
      const expectedRunnerId = expectedRunner === 'other' ? otherId : runnerId;
      expect.soft(await list.json()).toMatchObject([
        {
          id: sub.id,
          runnerId: expectedRunnerId,
          runnerLogin: expectedStatus,
          models: [],
          runnerModels: expectedModels,
          ...(!online && expectedFailure !== null ? { runnerOffline: true } : {}),
        },
      ]);
      const sources = getModelSources({ db: s.db, box: s.secretBox }, s.team.id).sources.filter(
        (source) => source.runtime === 'antigravity',
      );
      const expectedSources =
        expectedFailure !== null
          ? []
          : [
              ...(online && authenticated
                ? [
                    expect.objectContaining({
                      machineId: runnerId,
                      models: [{ ...ownModel, slot: 'builtin' }],
                    }),
                  ]
                : []),
              ...(!bindRunner && otherAuthenticated
                ? [
                    expect.objectContaining({
                      machineId: otherId,
                      models: [{ ...otherModel, slot: 'builtin' }],
                    }),
                  ]
                : []),
            ];
      expect(sources).toEqual(expectedSources);
    },
  );

  test('shares a legacy unbound subscription across authenticated Runners while not guessing unauthenticated ones', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const capabilities = (accountId: string, authenticated: boolean) => ({
      mcpServers: [],
      skills: [],
      antigravity: {
        installed: true,
        authenticated,
        models: [{ id: accountId, name: accountId }],
      },
    });
    const unexpectedId = insertMachine(s, {
      name: 'unexpected',
      capabilities: capabilities('unexpected', false),
    });
    const matchingRunner = insertMachine(s, {
      name: 'original',
      capabilities: capabilities('original', false),
    });
    s.db
      .insert(antigravitySubscription)
      .values({
        id: 'unknown',
        label: 'Unknown',
        teamId: s.team.id,
        createdAt: 2,
      })
      .run();

    const ambiguous = await req(s.app, 'POST', `${path}/unknown/verify`);
    expect(await ambiguous.json()).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(await (await req(s.app, 'GET', path)).json()).toMatchObject([
      { id: 'unknown', runnerId: null, runnerLogin: 'unavailable' },
    ]);

    s.db
      .update(machineTable)
      .set({ capabilities: capabilities('original', true) })
      .where(eq(machineTable.id, matchingRunner))
      .run();
    const sharedList = await (await req(s.app, 'GET', path)).json();
    expect(sharedList).toMatchObject([
      { id: 'unknown', runnerId: matchingRunner, runnerLogin: 'ok' },
    ]);

    const rebound = await req(s.app, 'PATCH', `${path}/unknown`, { runnerId: matchingRunner });
    expect(await rebound.json()).toMatchObject({ runnerId: matchingRunner });
    const catalog = await req(s.app, 'POST', `${path}/unknown/upstream-models`);
    expect(await catalog.json()).toEqual({
      status: 'ok',
      models: [{ id: 'original', name: 'original' }],
    });
    const ignored = await req(s.app, 'PATCH', `${path}/unknown`, {
      runnerId: unexpectedId,
    });
    expect(await ignored.json()).toMatchObject({ runnerId: matchingRunner });
  });

  test('a bound Runner signing out refreshes status without an online transition', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const capabilities = {
      mcpServers: [],
      skills: [],
      antigravity: { installed: true, authenticated: true },
    };
    const runnerId = insertMachine(s, { name: 'bound', capabilities });
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    expect((await req(s.app, 'POST', path, { label: 'Bound' })).status).toBe(201);
    const events: object[] = [];
    const unsubscribe = s.hub.subscribe(s.team.id, {
      nextSeq: () => 1,
      send: async (event) => {
        events.push(event);
      },
    });
    disposables.push(unsubscribe);
    const deps = {
      ...s.svc,
      box: s.secretBox,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      skillsDir: s.skillsDir,
    };
    markPresence(deps, runnerId, { capabilities });
    expect(events).toEqual([]);
    markPresence(deps, runnerId, {
      capabilities: { ...capabilities, antigravity: { installed: true, authenticated: false } },
    });
    expect(events).toEqual([{ type: 'machine_presence', machineId: runnerId, online: true }]);
    expect(await (await req(s.app, 'GET', path)).json()).toMatchObject([
      { runnerId, runnerLogin: 'missing_local_login' },
    ]);
  });

  test('refuses disabling or deleting an account with running tasks and lists step history', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, {
      name: 'agy-box',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: false,
          models: DEFAULT_ANTIGRAVITY_MODELS.map(({ id, name }) => ({ id, name })),
        },
      },
    });
    seedRoute(s, 'session', { provider: 'antigravity', modelId: 'gemini-4-carbon', machineId });
    const created = await req(s.app, 'POST', `/api/teams/${s.team.id}/antigravity-subscriptions`, {
      label: 'Token Key',
      token: `AIzaSyA${'z'.repeat(28)}`,
    });
    const sub = (await created.json()) as { id: string };

    const projectId = await postProject(s.app, 'ag-proj');
    const todo = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Task',
        spec: 'Spec',
      })
    ).json()) as { id: string };
    s.db
      .insert(buildTable)
      .values({
        id: 'b-ag',
        todoId: todo.id,
        withPlan: false,
        planDocId: null,
        triggerSource: 'user',
        createdAt: 10,
      })
      .run();
    insertStepFixture(s.db, {
      id: 's-ag',
      buildId: 'b-ag',
      kind: 'build',
      status: 'claimed',
      claimedAt: 11,
      antigravitySubscriptionId: sub.id,
      createdAt: 11,
    });

    const conflictDisable = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}/disable`,
    );
    expect(conflictDisable.status).toBe(409);

    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    s.db
      .update(antigravitySubscription)
      .set({ expiresAt: Date.now() - 1000 })
      .where(eq(antigravitySubscription.id, sub.id))
      .run();
    const replacement = await req(s.app, 'POST', path, { label: 'Replacement' });
    expect(replacement.status).toBe(201);
    expect(await replacement.json()).toMatchObject({ enabled: false });
    expect(await (await req(s.app, 'GET', path)).json()).toContainEqual(
      expect.objectContaining({ id: sub.id, enabled: true }),
    );

    s.db
      .update(antigravitySubscription)
      .set({ enabledAt: null })
      .where(eq(antigravitySubscription.id, sub.id))
      .run();
    expect((await req(s.app, 'DELETE', `${path}/${sub.id}`)).status).toBe(409);

    const stepsRes = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}/steps`,
    );
    expect(stepsRes.status).toBe(200);
    expect(((await stepsRes.json()) as { steps: Array<{ stepId: string }> }).steps[0]?.stepId).toBe(
      's-ag',
    );

    s.db
      .update(stepTable)
      .set({ status: 'done', finishedAt: 20 })
      .where(eq(stepTable.id, 's-ag'))
      .run();
    const disabled = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}/disable`,
    );
    expect(disabled.status).toBe(200);
    const removed = await req(
      s.app,
      'DELETE',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}`,
    );
    expect(removed.status).toBe(204);
  });
});

describe('antigravity token verification via Google API', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('verifies a token by calling the Google models endpoint with the key header', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const token = `AIzaSyA${'t'.repeat(28)}`;
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const created = await req(s.app, 'POST', `/api/teams/${s.team.id}/antigravity-subscriptions`, {
      label: 'API Key',
      token,
    });
    const sub = (await created.json()) as { id: string };
    const res = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}/verify`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(url).not.toContain(token);
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(token);
  });

  test('maps Google failures to verify reasons', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const fetchMock = vi.fn(async () => new Response('{}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const created = await req(s.app, 'POST', `/api/teams/${s.team.id}/antigravity-subscriptions`, {
      label: 'Bad Key',
      token: `AIzaSyA${'u'.repeat(28)}`,
    });
    const sub = (await created.json()) as { id: string };
    const res = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}/verify`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, reason: 'auth' });
  });

  test('treats a network failure as unavailable', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    const created = await req(s.app, 'POST', `/api/teams/${s.team.id}/antigravity-subscriptions`, {
      label: 'Offline Key',
      token: `AIzaSyA${'v'.repeat(28)}`,
    });
    const sub = (await created.json()) as { id: string };
    const res = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}/verify`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, reason: 'unavailable' });
  });

  test('a key that no longer decrypts reads as a failed check, not a server error', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, {
      label: 'Tampered Key',
      token: `AIzaSyA${'t'.repeat(28)}`,
    });
    const sub = (await created.json()) as { id: string };
    s.db
      .update(antigravitySubscription)
      .set({ tokenCipher: 'v1:tampered' })
      .where(eq(antigravitySubscription.id, sub.id))
      .run();
    const res = await req(s.app, 'POST', `${path}/${sub.id}/verify`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, reason: 'failed' });
    const list = (await (await req(s.app, 'GET', path)).json()) as { lastCheck: unknown }[];
    expect(list[0]?.lastCheck).toMatchObject({ ok: false, reason: 'failed' });
  });
});

describe('antigravity upstream models', () => {
  test('paired-device diagnostics run with owner-initiated access to the subscription credential', async () => {
    const ownerToken = 'owner-test-0123456789abcdef';
    const s = bootServer({
      authToken: ownerToken,
      providerTestFetch: async (url, init) => {
        expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/models');
        expect(new Headers(init?.headers).get('x-goog-api-key')).toMatch(/^AIzaSyA/);
        return Response.json({
          models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' }],
        });
      },
    });
    disposables.push(() => s.dispose());
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await s.app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Owner account', token: `AIzaSyA${'o'.repeat(28)}` }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    s.db
      .insert(pairedDevice)
      .values({
        id: 'catalog-phone',
        teamId: s.team.id,
        name: 'Phone',
        tokenHash: 'synthetic',
        masked: 'phone',
        createdAt: 1,
      })
      .run();
    const session = issueBrowserSession(s.db, 'device', 'catalog-phone');
    const open = vi.spyOn(s.secretBox, 'open');
    try {
      const response = await s.app.request(`${path}/${id}/upstream-models`, {
        method: 'POST',
        headers: { cookie: `cairn_auth=${session.token}`, 'sec-fetch-site': 'same-origin' },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: 'ok',
        models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
      });
      expect(open).toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  test('lists upstream models via x-goog-api-key for API key subscriptions, strips internal/echoed entries, and maps auth failures', async () => {
    const token = `AIzaSyA${'p'.repeat(28)}`;
    let nextStatus = 200;
    const s = bootServer({
      githubFetch: async () => new Response('[]'),
      providerTestFetch: async (_url, init) => {
        expect(new Headers(init?.headers).get('x-goog-api-key')).toBe(token);
        if (nextStatus !== 200) return new Response('{}', { status: nextStatus });
        return Response.json({
          models: [
            { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
            { name: 'models/chat_20706', displayName: 'Internal' },
            { name: 'models/gemini-echo', displayName: `Echo ${token}` },
          ],
        });
      },
    });
    disposables.push(() => s.dispose());
    const created = await req(s.app, 'POST', `/api/teams/${s.team.id}/antigravity-subscriptions`, {
      label: 'Paid subscription',
      token,
    });
    const sub = (await created.json()) as { id: string };
    const okRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}/upstream-models`,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      status: 'ok',
      models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
    });

    const rateLimited = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}/upstream-models`,
    );
    expect(rateLimited.status).toBe(429);

    nextStatus = 403;
    const secondCreated = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions`,
      { label: 'Bad key', token },
    );
    const bad = (await secondCreated.json()) as { id: string };
    const authFail = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${bad.id}/upstream-models`,
    );
    expect(authFail.status).toBe(200);
    expect(await authFail.json()).toEqual({
      status: 'fallback',
      failure: 'auth',
      httpStatus: 403,
      models: DEFAULT_ANTIGRAVITY_MODELS.map(({ id, name }) => ({ id, name })),
    });
  });

  test('lists distinct models from the explicitly selected Runner', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const runnerId = insertMachine(s, {
      name: 'agy-one',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          models: [
            { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
            { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
          ],
        },
      },
    });
    insertMachine(s, {
      name: 'agy-two',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          models: [
            { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
            { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
          ],
        },
      },
    });
    const created = await req(s.app, 'POST', `/api/teams/${s.team.id}/antigravity-subscriptions`, {
      label: 'Keyring',
      runnerId,
    });
    const sub = (await created.json()) as { id: string };
    const res = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}/upstream-models`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'ok',
      models: [
        { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
      ],
    });

    const rateLimited = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}/upstream-models`,
    );
    expect(rateLimited.status).toBe(429);
  });

  test('labels the built-in list as fallback for no probe runner or no stored credential', async () => {
    const s = bootServer({
      githubFetch: async () => new Response('[]'),
      providerTestFetch: async () => new Response('{}', { status: 404 }),
    });
    disposables.push(() => s.dispose());
    insertMachine(s, {
      name: 'plain-box',
      capabilities: { mcpServers: [], skills: [] },
    });
    const created = await req(s.app, 'POST', `/api/teams/${s.team.id}/antigravity-subscriptions`, {
      label: 'Token without runner',
      token: `AIzaSyA${'q'.repeat(28)}`,
    });
    const sub = (await created.json()) as { id: string };
    const res = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}/upstream-models`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: 'fallback',
      failure: 'not-found',
      models: expect.arrayContaining([{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }]),
    });
    insertMachine(s, {
      name: 'agy-signed-out',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: false,
          models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
        },
      },
    });
    const second = await req(s.app, 'POST', `/api/teams/${s.team.id}/antigravity-subscriptions`, {
      label: 'Second',
      runnerId: 'machine-agy-signed-out',
    });
    const other = (await second.json()) as { id: string };
    const signedOut = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${other.id}/upstream-models`,
    );
    expect(await signedOut.json()).toMatchObject({ status: 'fallback', failure: 'auth' });
  });

  test('lists the full CLI model catalog reported by an authenticated Runner for a host-login subscription while ignoring retired Runners', async () => {
    const s = bootServer({
      githubFetch: async () => new Response('[]'),
      providerTestFetch: async () => new Response('{}', { status: 404 }),
    });
    disposables.push(() => s.dispose());
    const fullCliModels = [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
      { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
    ];
    const retiredId = insertMachine(s, {
      name: 'agy-retired',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          models: [{ id: 'retired-only-model', name: 'Retired Only' }],
        },
      },
    });
    s.db.update(machineTable).set({ retiredAt: 1 }).where(eq(machineTable.id, retiredId)).run();
    insertMachine(s, {
      name: 'agy-full-cli',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          version: '1.5.16',
          authenticated: true,
          models: fullCliModels,
        },
      },
    });
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const createdHost = await req(s.app, 'POST', path, { label: 'Host login' });
    expect(createdHost.status).toBe(201);
    const host = (await createdHost.json()) as { id: string };
    const upstream = await req(s.app, 'POST', `${path}/${host.id}/upstream-models`);
    expect(upstream.status).toBe(200);
    expect(await upstream.json()).toEqual({ status: 'ok', models: fullCliModels });

    const createdKey = await req(s.app, 'POST', path, {
      label: 'Separate key',
      token: `AIzaSyA${'m'.repeat(28)}`,
    });
    const keyed = (await createdKey.json()) as { id: string };
    const keyedUpstream = await req(s.app, 'POST', `${path}/${keyed.id}/upstream-models`);
    expect(keyedUpstream.status).toBe(200);
    expect(await keyedUpstream.json()).toMatchObject({ status: 'fallback', failure: 'not-found' });
  });

  test('stores a curated model subset and offers it in model sources', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    insertMachine(s, {
      name: 'agy-mac',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          models: [
            { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
            { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
          ],
        },
      },
    });
    const created = await req(s.app, 'POST', `/api/teams/${s.team.id}/antigravity-subscriptions`, {
      label: 'Curated',
    });
    const sub = (await created.json()) as { id: string; enabled: boolean };
    expect(sub.enabled).toBe(true);

    const patched = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/antigravity-subscriptions/${sub.id}`,
      {
        models: [
          { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        ],
      },
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      models: [
        { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      ],
    });
    expect(
      await (await req(s.app, 'GET', `/api/teams/${s.team.id}/antigravity-subscriptions`)).json(),
    ).toMatchObject([
      {
        models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
        runnerModels: [
          { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
        ],
      },
    ]);

    const sources = getModelSources({ db: s.db, box: s.secretBox }, s.team.id).sources;
    expect(sources).toContainEqual({
      runtime: 'antigravity',
      runnable: true,
      installed: true,
      hostname: 'agy-mac',
      machineId: 'machine-agy-mac',
      models: [
        {
          id: 'gemini-4-carbon',
          name: 'Gemini 4 Carbon',
          slot: 'builtin',
          thinkingLevels: ['low', 'medium', 'high'],
          thinkingDefault: 'high',
        },
      ],
    });
  });

  test('token model choices retain built-in thinking levels without borrowing Runner models', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    insertMachine(s, {
      name: 'token-runner',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: { installed: true, models: [{ id: 'runner-only', name: 'Runner Only' }] },
      },
    });
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, {
      label: 'Token',
      token: `AIzaSyA${'x'.repeat(28)}`,
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect(
      (
        await req(s.app, 'PATCH', `${path}/${id}`, {
          models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
        })
      ).status,
    ).toBe(200);
    expect(
      getModelSources({ db: s.db, box: s.secretBox }, s.team.id).sources.find(
        (s) => s.runtime === 'antigravity',
      )?.models,
    ).toMatchObject([{ id: 'gemini-3.8-flash', thinkingLevels: ['low', 'medium', 'high'] }]);
  });

  test('an offline antigravity-capable Runner still contributes its model source', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, {
      name: 'agy-asleep',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
        },
      },
    });
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, machineId)).run();
    const sources = getModelSources({ db: s.db, box: s.secretBox }, s.team.id).sources;
    expect(sources).toContainEqual({
      runtime: 'antigravity',
      runnable: false,
      installed: true,
      hostname: 'agy-asleep',
      machineId,
      models: [
        {
          id: 'gemini-4-carbon',
          name: 'Gemini 4 Carbon',
          slot: 'builtin',
          thinkingLevels: ['low', 'medium', 'high'],
          thinkingDefault: 'high',
        },
      ],
    });
  });

  test('PATCH rotates API key token in place and rejects token patches on host connections', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const hostCreated = await req(s.app, 'POST', path, { label: 'Host account' });
    expect(hostCreated.status).toBe(201);
    const { id: hostId } = (await hostCreated.json()) as { id: string };
    const rejectHostToken = await req(s.app, 'PATCH', `${path}/${hostId}`, {
      token: `AIzaSyA${'x'.repeat(28)}`,
    });
    expect(rejectHostToken.status).toBe(400);

    const initialKey = `AIzaSyA${'a'.repeat(28)}`;
    const created = await req(s.app, 'POST', path, {
      label: 'Gemini Key Account',
      token: initialKey,
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const beforeRow = s.db
      .select()
      .from(antigravitySubscription)
      .where(eq(antigravitySubscription.id, id))
      .get();

    const rotatedKey = `AIzaSyB${'b'.repeat(28)}`;
    const patched = await req(s.app, 'PATCH', `${path}/${id}`, { token: rotatedKey });
    expect(patched.status).toBe(200);
    const rawBody = await patched.text();
    expect(rawBody).not.toContain(rotatedKey);
    expect(rawBody).not.toContain(initialKey);
    const afterRow = s.db
      .select()
      .from(antigravitySubscription)
      .where(eq(antigravitySubscription.id, id))
      .get();
    expect(afterRow?.tokenCipher).not.toBe(beforeRow?.tokenCipher);
  });

  test('shares a host-login subscription across all online authenticated Runners in the team while blocking unsigned Runners', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const macId = insertMachine(s, {
      name: 'studioMac',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
        },
      },
    });
    const vpsId = insertMachine(s, {
      name: 'tw-dev',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
      },
    });
    const unsignedId = insertMachine(s, {
      name: 'Mini',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: { installed: true, authenticated: false, models: [] },
      },
    });

    const macProbe = attachLiveVerifier(s, macId, () => ({
      installed: true,
      authenticated: true,
      models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
      durationMs: 20,
    }));
    disposables.push(macProbe.release);

    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, { label: 'Team Host' });
    expect(created.status).toBe(201);
    const { id: subId } = (await created.json()) as { id: string };
    expect((await req(s.app, 'POST', `${path}/${subId}/enable`)).status).toBe(200);

    expect(antigravitySubscriptionAllowsRunner(s.db, s.team.id, macId)).toBe(true);
    expect(antigravitySubscriptionAllowsRunner(s.db, s.team.id, vpsId)).toBe(true);
    expect(antigravitySubscriptionAllowsRunner(s.db, s.team.id, unsignedId)).toBe(false);

    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, macId)).run();
    const listed = (await (await req(s.app, 'GET', path)).json()) as Array<Record<string, unknown>>;
    expect(listed[0]).toMatchObject({
      id: subId,
      runnerLogin: 'ok',
      runnerName: 'tw-dev',
      runnerModels: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    });
  });

  test('exposes sanitized runner-reported accountName without exporting secrets', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const macId = insertMachine(s, {
      name: 'studioMac',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          accountName: 'ian@gmail.com',
          models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
        },
      },
    });
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, { label: 'Antigravity', runnerId: macId });
    expect(created.status).toBe(201);
    expect(((await created.json()) as { accountName?: string | null }).accountName).toBe(
      'ian@gmail.com',
    );

    const listed = (await (await req(s.app, 'GET', path)).json()) as Array<{
      accountName?: string | null;
      runnerLogins?: Array<{ runnerId: string; accountName?: string | null }>;
    }>;
    expect(listed[0]?.accountName).toBe('ian@gmail.com');
    expect(listed[0]?.runnerLogins?.[0]?.accountName).toBe('ian@gmail.com');

    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, macId)).run();
    const offlineList = (await (await req(s.app, 'GET', path)).json()) as Array<{
      accountName?: string | null;
      runnerLogins?: Array<{ runnerId: string; accountName?: string | null }>;
    }>;
    expect(offlineList[0]?.accountName).toBe('ian@gmail.com');
    expect(offlineList[0]?.runnerLogins?.[0]?.accountName).toBeUndefined();
  });
});

describe('provider-scoped model catalog', () => {
  test('host mode offers only the subscription models, not the runner catalog extras', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const runnerId = insertMachine(s, {
      name: 'catalog-runner',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          models: [
            { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { id: 'gpt-extra', name: 'GPT Extra' },
          ],
        },
      },
    });
    const id = insertAntigravitySubscription(s, { token: null });
    s.db
      .update(antigravitySubscription)
      .set({
        enabledAt: 1,
        runnerId,
        models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      })
      .where(eq(antigravitySubscription.id, id))
      .run();

    const source = getModelSources({ db: s.db, box: s.secretBox }, s.team.id).sources.find(
      (entry) => entry.runtime === 'antigravity' && entry.machineId === runnerId,
    );
    expect(source?.models.map((model) => model.id)).toEqual(['gemini-4-neon']);
  });
});
