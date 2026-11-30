import { statSync } from 'node:fs';
import { BROWSER_AUTH_HEADER } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { runServerCommand } from '../src/server-command.js';
import { createPairedDevice } from '../src/services/paired-devices.js';
import { bootServer, type TestServer } from './helpers.js';

const OWNER = 'owner-password-token-0123456789abcdef';
const PASSWORD = 'correct horse battery';

let server: TestServer | null = null;

afterEach(() => {
  server?.dispose();
  server = null;
});

function boot(options: Parameters<typeof bootServer>[0] = {}): TestServer {
  server = bootServer({ authToken: OWNER, ...options });
  return server;
}

function signIn(s: TestServer, password: string, peer = '203.0.113.7'): Promise<Response> {
  return Promise.resolve(
    s.app.request(
      '/api/auth/password',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [BROWSER_AUTH_HEADER]: '1',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ password }),
      },
      { incoming: { socket: { remoteAddress: peer } } },
    ),
  );
}

function setPassword(s: TestServer, headers: Record<string, string>): Promise<Response> {
  return Promise.resolve(
    s.app.request('/api/remote/sign-in-password', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers },
      body: JSON.stringify({ password: PASSWORD }),
    }),
  );
}

function cookieOf(res: Response): string {
  const auth = res.headers.getSetCookie().find((line) => line.startsWith('cairn_auth='));
  return auth?.split(';')[0] ?? '';
}

describe('signing in to a server with its password', () => {
  test('the owner sets a password, and any browser signs in with it without another device', async () => {
    const s = boot();
    expect((await signIn(s, PASSWORD)).status).toBe(409);

    expect((await setPassword(s, { authorization: `Bearer ${OWNER}` })).status).toBe(204);
    expect(statSync(`${s.ctx.homeDir}/owner-password.json`).mode & 0o777).toBe(0o600);

    const res = await signIn(s, PASSWORD);
    expect(res.status).toBe(204);
    const cookie = cookieOf(res);
    expect(cookie).toMatch(/^cairn_auth=.+/);
    const teams = await s.app.request('/api/teams', { headers: { cookie } });
    expect(teams.status).toBe(200);
  });

  test('a wrong password is refused, and repeated guesses are slowed', async () => {
    const s = boot();
    await setPassword(s, { authorization: `Bearer ${OWNER}` });
    for (let attempt = 0; attempt < 10; attempt++) {
      expect((await signIn(s, 'not the password')).status).toBe(401);
    }
    expect((await signIn(s, PASSWORD)).status).toBe(429);
    expect((await signIn(s, PASSWORD, '198.51.100.4')).status).toBe(204);
  });

  test('only the owner sets the password; a paired device and a signed-out browser cannot', async () => {
    const s = boot();
    const { token } = createPairedDevice(s.db, { teamId: s.team.id, name: 'Phone' });
    const device = { authorization: `Bearer ${token}` };
    const owner = { authorization: `Bearer ${OWNER}` };
    const state = async (headers: Record<string, string>) =>
      (await s.app.request('/api/remote/sign-in-password', { headers })).json();
    expect(await state(owner)).toEqual({ available: true, set: false });
    expect(await state(device)).toEqual({ available: false, set: false });
    expect((await setPassword(s, {})).status).toBe(401);
    expect((await setPassword(s, device)).status).toBe(403);
    expect((await signIn(s, PASSWORD)).status).toBe(409);
    expect((await setPassword(s, owner)).status).toBe(204);
    expect(await state(owner)).toEqual({ available: true, set: true });
  });

  test('changing the password signs out other password sessions and keeps the one that changed it', async () => {
    const s = boot();
    await setPassword(s, { authorization: `Bearer ${OWNER}` });
    const stolen = cookieOf(await signIn(s, PASSWORD));
    const mine = cookieOf(await signIn(s, PASSWORD, '198.51.100.4'));
    const changed = await s.app.request('/api/remote/sign-in-password', {
      method: 'PUT',
      headers: {
        cookie: mine,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ password: 'a different password' }),
    });
    expect(changed.status).toBe(204);
    const renewed = cookieOf(changed);
    expect(renewed).toMatch(/^cairn_auth=.+/);
    expect((await s.app.request('/api/teams', { headers: { cookie: stolen } })).status).toBe(401);
    expect((await s.app.request('/api/teams', { headers: { cookie: renewed } })).status).toBe(200);
  });

  test('a password session writes on a server the Mac app hosts', async () => {
    const s = boot({ ownerChannel: { key: 'channel-key' } });
    await setPassword(s, {
      authorization: `Bearer ${OWNER}`,
      'x-cairn-owner-channel': 'channel-key',
    });
    const cookie = cookieOf(await signIn(s, PASSWORD));
    const res = await s.app.request('/api/projects', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ name: 'From a phone' }),
    });
    expect(res.status).toBe(201);
  });

  test('cairn password prints a new password that signs in', async () => {
    const s = boot();
    let out = '';
    const code = runServerCommand(['password'], {
      env: { CAIRN_HOME: s.ctx.homeDir },
      writeOut: (text) => {
        out += text;
      },
      writeErr: () => undefined,
    });
    expect(code).toBe(0);
    const printed = /New sign-in password: (\S+)/.exec(out)?.[1] ?? '';
    expect((await signIn(s, printed)).status).toBe(204);
  });
});

describe('sign-in never waits on another device', () => {
  test('the approval and access-token sign-in routes are gone', async () => {
    const s = boot();
    const owner = { authorization: `Bearer ${OWNER}` };
    const json = { 'content-type': 'application/json', [BROWSER_AUTH_HEADER]: '1' };
    const gone = [
      ['POST', '/api/remote/pair/request', json, { name: 'Chrome' }],
      ['POST', '/api/remote/pair/claim', json, { id: 'x', secret: 'y' }],
      ['GET', '/api/remote/pairing-requests', owner, undefined],
      ['POST', '/api/remote/pairing-requests/x/approve', owner, undefined],
      ['POST', '/api/auth/session', { ...owner, [BROWSER_AUTH_HEADER]: '1' }, undefined],
    ] as const;
    for (const [method, path, headers, body] of gone) {
      const res = await s.app.request(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect([401, 404], `${method} ${path}`).toContain(res.status);
      expect(res.headers.get('set-cookie') ?? '', `${method} ${path}`).not.toContain('cairn_auth=');
    }
  });
});
