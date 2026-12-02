import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, pairedDevice, team } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { issueBrowserSession } from '../src/services/browser-session.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-antigravity-login-test';
const VALID_AUTH_URL =
  'https://accounts.google.com/o/oauth2/auth?client_id=cid&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=xyz';

const disposables: (() => void)[] = [];
afterEach(() => {
  for (const d of disposables.splice(0)) d();
});

function attachRunnerStream(
  s: TestServer,
  machineId: string,
  onEvent?: (
    ev: Record<string, unknown>,
    post: (b: Record<string, unknown>) => Promise<Response>,
  ) => void,
) {
  const token = `machine-token-${machineId}-${Math.random().toString(36).slice(2)}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  const seenEvents: Array<Record<string, unknown>> = [];
  const postEvent = (body: Record<string, unknown>, customToken = token) =>
    s.app.request('/api/machine/antigravity/login/event', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
    const rec = ev as Record<string, unknown>;
    seenEvents.push(rec);
    onEvent?.(rec, async (b) => await postEvent(b));
  });
  return { token, seenEvents, release, postEvent };
}

function ownerHeaders() {
  return {
    authorization: `Bearer ${OWNER_TOKEN}`,
    'content-type': 'application/json',
  };
}

describe('remote antigravity login server routes', () => {
  test('enforces owner auth (403 for paired device), cross-team 404, and offline 409', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const vpsId = insertMachine(s, { name: 'tw-dev' });
    s.db.insert(team).values({ id: 'other-team', name: 'Other', createdAt: 1 }).run();
    const foreignId = insertMachine(s, { name: 'Foreign' });
    s.db
      .update(machineTable)
      .set({ teamId: 'other-team' })
      .where(eq(machineTable.id, foreignId))
      .run();
    s.db
      .insert(pairedDevice)
      .values({
        id: 'dev-1',
        teamId: s.team.id,
        name: 'Phone',
        tokenHash: 'syn',
        masked: 'ph',
        createdAt: 1,
      })
      .run();
    const deviceSession = issueBrowserSession(s.db, 'device', 'dev-1');
    const deviceCookie = `cairn_auth=${deviceSession.token}`;

    const base = `/api/teams/${s.team.id}/machines/${vpsId}/antigravity/login`;
    for (const [suffix, body] of [
      ['start', undefined],
      ['submit', { loginId: 'l1', code: '4/0SampleCodeValue' }],
      ['cancel', { loginId: 'l1' }],
    ] as const) {
      const res = await s.app.request(`${base}/${suffix}`, {
        method: 'POST',
        headers: {
          cookie: deviceCookie,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status).toBe(403);
    }

    const foreignRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/${foreignId}/antigravity/login/start`,
      { method: 'POST', headers: ownerHeaders() },
    );
    expect(foreignRes.status).toBe(404);

    const offlineRes = await s.app.request(`${base}/start`, {
      method: 'POST',
      headers: ownerHeaders(),
    });
    expect(offlineRes.status).toBe(409);
  });

  test('completes full login flow, rejects invalid codes/URLs without logging code, and guards cross-machine events', async () => {
    const logs: string[] = [];
    const s = bootServer({
      authToken: OWNER_TOKEN,
      logger: pino({ level: 'trace' }, { write: (line) => logs.push(line) }),
    });
    disposables.push(() => s.dispose());
    const vpsId = insertMachine(s, { name: 'tw-dev' });
    const otherId = insertMachine(s, { name: 'other-runner' });
    let activeLoginId = '';
    const vps = attachRunnerStream(s, vpsId, (ev, post) => {
      if (ev.type === 'antigravity.login.start') {
        activeLoginId = String(ev.loginId);
        void post({
          loginId: activeLoginId,
          status: 'awaiting_code',
          authUrl: VALID_AUTH_URL,
        });
      } else if (ev.type === 'antigravity.login.code') {
        void post({ loginId: String(ev.loginId), status: 'completed' });
      }
    });
    const other = attachRunnerStream(s, otherId);
    disposables.push(vps.release, other.release);

    const teamEvents: string[] = [];
    const unsubscribeSse = s.hub.subscribe(s.team.id, {
      send: async (ev) => {
        teamEvents.push((ev as { type: string }).type);
      },
    });
    disposables.push(unsubscribeSse);

    const base = `/api/teams/${s.team.id}/machines/${vpsId}/antigravity/login`;
    const started = await s.app.request(`${base}/start`, {
      method: 'POST',
      headers: ownerHeaders(),
    });
    expect(started.status).toBe(200);
    const startJson = (await started.json()) as {
      loginId: string;
      status: string;
      authUrl?: string;
    };
    expect(startJson).toEqual({
      loginId: activeLoginId,
      status: 'awaiting_code',
      authUrl: VALID_AUTH_URL,
    });

    const concurrent = await s.app.request(`${base}/start`, {
      method: 'POST',
      headers: ownerHeaders(),
    });
    expect(concurrent.status).toBe(409);

    const spoofRes = await other.postEvent({ loginId: activeLoginId, status: 'completed' });
    expect(spoofRes.status).toBe(404);

    const badCodeInput = '4/0Malicious\nInjectedCodeValue';
    const badCodeRes = await s.app.request(`${base}/submit`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ loginId: activeLoginId, code: badCodeInput }),
    });
    expect(badCodeRes.status).toBe(400);
    expect(await badCodeRes.text()).not.toContain('InjectedCodeValue');

    const submitted = await s.app.request(`${base}/submit`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        loginId: activeLoginId,
        code: 'https://antigravity.google/oauth-callback?state=xyz&code=4%2F0SecretAuthCodeValue',
      }),
    });
    expect(submitted.status).toBe(200);
    expect(await submitted.json()).toEqual({ ok: true, loginId: activeLoginId });

    const codeEv = vps.seenEvents.find((ev) => ev.type === 'antigravity.login.code');
    expect(codeEv).toEqual({
      type: 'antigravity.login.code',
      loginId: activeLoginId,
      code: '4/0SecretAuthCodeValue',
    });
    expect(teamEvents).toContain('machine_presence');
    expect(logs.join('\n')).not.toContain('4/0SecretAuthCodeValue');
    expect(logs.join('\n')).not.toContain('InjectedCodeValue');
  });

  test('rejects untrusted daemon auth URL and clears session on cancel and rate limit', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const vpsId = insertMachine(s, { name: 'tw-dev' });
    let mode: 'evil' | 'valid' = 'evil';
    const vps = attachRunnerStream(s, vpsId, (ev, post) => {
      if (ev.type === 'antigravity.login.start') {
        void post({
          loginId: String(ev.loginId),
          status: 'awaiting_code',
          authUrl: mode === 'evil' ? 'https://evil.example/oauth' : VALID_AUTH_URL,
        });
      }
    });
    disposables.push(vps.release);

    const base = `/api/teams/${s.team.id}/machines/${vpsId}/antigravity/login`;
    const evilStart = await s.app.request(`${base}/start`, {
      method: 'POST',
      headers: ownerHeaders(),
    });
    expect(evilStart.status).toBe(502);
    expect(await evilStart.json()).toMatchObject({ ok: false, reason: 'invalid_url' });
    expect(vps.seenEvents.some((ev) => ev.type === 'antigravity.login.cancel')).toBe(true);

    mode = 'valid';
    const okStart = await s.app.request(`${base}/start`, {
      method: 'POST',
      headers: ownerHeaders(),
    });
    expect(okStart.status).toBe(200);
    const { loginId } = (await okStart.json()) as { loginId: string };
    const cancelled = await s.app.request(`${base}/cancel`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ loginId }),
    });
    expect(cancelled.status).toBe(200);

    for (let i = 0; i < 3; i++) {
      const next = await s.app.request(`${base}/start`, {
        method: 'POST',
        headers: ownerHeaders(),
      });
      expect(next.status).toBe(200);
      const body = (await next.json()) as { loginId: string };
      await s.app.request(`${base}/cancel`, {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({ loginId: body.loginId }),
      });
    }
    const limited = await s.app.request(`${base}/start`, {
      method: 'POST',
      headers: ownerHeaders(),
    });
    expect(limited.status).toBe(429);
  });
});
