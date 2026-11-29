import { type ClaimedStep, claimedStepSchema } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { provider as providerTable } from '../src/db/schema.js';
import {
  bootServer,
  issueApiKey,
  postProject,
  req,
  seedSessionRoute,
  startLegacyBuild,
} from './helpers.js';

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
  test('endpoint and claim carry the owner locale after switching to English', async () => {
    const s = bootServer({ claimHoldMs: 50 });
    try {
      s.db
        .insert(providerTable)
        .values({
          id: 'prov-locale',
          teamId: s.team.id,
          kind: 'custom',
          providerId: 'stub-gw',
          label: 'Stub Gateway',
          baseUrl: 'http://127.0.0.1:9/v1',
          api: 'openai-completions',
          authHeader: true,
          compat: { supportsDeveloperRole: false },
          models: [{ id: 'stub-model', name: 'stub-model' }],
          createdBy: s.user.id,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();
      seedSessionRoute(s, { provider: 'stub-gw', modelId: 'stub-model' });
      const token = await machineToken(s);

      expect((await req(s.app, 'PATCH', '/api/user/me', { locale: 'en' })).status).toBe(200);
      const localeRes = await machineRequest(s, token, 'GET', '/api/machine/locale');
      expect(localeRes.status).toBe(200);
      expect(await localeRes.json()).toEqual({ locale: 'en' });

      const projectId = await postProject(s.app);
      const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Locale claim',
        spec: 'Check the claimed locale',
      });
      const todoId = ((await todoRes.json()) as { id: string }).id;
      startLegacyBuild(s, todoId, { withPlan: true });

      const claimRes = await machineRequest(s, token, 'POST', '/api/machine/tasks/claim', {});
      expect(claimRes.status).toBe(200);
      const body = (await claimRes.json()) as { step: ClaimedStep | null };
      expect(body.step?.locale).toBe('en');
      expect(claimedStepSchema.parse(body.step).locale).toBe('en');

      expect((await req(s.app, 'PATCH', '/api/user/me', { locale: 'zh' })).status).toBe(200);
      const zhRes = await machineRequest(s, token, 'GET', '/api/machine/locale');
      expect(await zhRes.json()).toEqual({ locale: 'zh' });
    } finally {
      s.dispose();
    }
  });
});
