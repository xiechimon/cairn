import { describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { bootServer, issueApiKey, req } from './helpers.js';

type TestServer = ReturnType<typeof bootServer>;

async function machineToken(s: TestServer): Promise<string> {
  const apiKey = await issueApiKey(s);
  const res = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(
      readyMachine({ teamId: s.team.id, name: 'locale-runner', cliVersion: '0.1.0' }),
    ),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

function machineRequest(
  s: TestServer,
  token: string,
  method: string,
  path: string,
  body?: unknown,
) {
  return s.app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe('machine locale delivery', () => {
  test('endpoint carries the owner locale after switching to English', async () => {
    const s = bootServer({ claimHoldMs: 50 });
    try {
      const token = await machineToken(s);

      expect((await req(s.app, 'PATCH', '/api/user/me', { locale: 'en' })).status).toBe(200);
      const localeRes = await machineRequest(s, token, 'GET', '/api/machine/locale');
      expect(localeRes.status).toBe(200);
      expect(await localeRes.json()).toEqual({ locale: 'en' });

      expect((await req(s.app, 'PATCH', '/api/user/me', { locale: 'zh' })).status).toBe(200);
      const zhRes = await machineRequest(s, token, 'GET', '/api/machine/locale');
      expect(await zhRes.json()).toEqual({ locale: 'zh' });
    } finally {
      s.dispose();
    }
  });
});
