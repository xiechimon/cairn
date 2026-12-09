import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, workPolicy } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { createSecret } from '../src/services/secrets.js';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-worker-secrets';
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setupServer() {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'runner-1' });
  const mToken = 'machine-token-secrets-test';
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(mToken) })
    .where(eq(machineTable.id, machineId))
    .run();
  const sent: unknown[] = [];
  const detach = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    sent.push(event);
  });
  disposables.push(detach);
  return { s, machineId, machineToken: mToken, sent };
}

describe('OAR worker Topic 4C secrets & get_secret HostTool', () => {
  test('dispatch injects kind: env grants onto oar.worker.env and withholds kind: secret for get_secret', async () => {
    const { s, machineId, machineToken, sent } = setupServer();
    const deps = { db: s.db, box: s.secretBox };

    const envGrant = createSecret(deps, {
      teamId: s.team.id,
      name: 'SAFE_BUILD_ENV',
      value: 'production',
      kind: 'env',
    });
    const secretGrant = createSecret(deps, {
      teamId: s.team.id,
      name: 'DEPLOY_API_KEY',
      value: 'super-secret-token-value',
      kind: 'secret',
    });
    const ungranted = createSecret(deps, {
      teamId: s.team.id,
      name: 'OTHER_SECRET',
      value: 'do-not-read',
      kind: 'secret',
    });
    const mailSecret = createSecret(deps, {
      teamId: s.team.id,
      name: 'mail.gmail.refresh',
      value: 'mail-refresh-value',
      kind: 'secret',
    });
    const imSecret = createSecret(deps, {
      teamId: s.team.id,
      name: 'im.slack.bot_token',
      value: 'xoxb-secret-value',
      kind: 'secret',
    });
    const oauthSecret = createSecret(deps, {
      teamId: s.team.id,
      name: 'oauth.anthropic.refresh',
      value: 'rt-secret-value',
      kind: 'secret',
    });

    s.db
      .insert(workPolicy)
      .values({
        id: 'wp-session-test',
        teamId: s.team.id,
        use: 'session',
        tools: [],
        mcpServers: [],
        skillsAllowlist: null,
        defaultSkill: null,
        secrets: [envGrant.id, secretGrant.id, mailSecret.id, imSecret.id, oauthSecret.id],
        seededFromAgentId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        machineId,
        prompt: 'Deploy app',
        cwd: '/tmp/project',
        clientMessageId: 'client-secret-1',
      }),
    });
    expect(dispatchRes.status).toBe(200);

    const workerEvent = sent.find(
      (item): item is { type: string; env?: Record<string, string> } =>
        typeof item === 'object' &&
        item !== null &&
        (item as { type?: string }).type === 'oar.worker',
    );
    expect(workerEvent).toBeDefined();
    expect(workerEvent?.env).toEqual({ SAFE_BUILD_ENV: 'production' });
    expect(workerEvent?.env?.DEPLOY_API_KEY).toBeUndefined();
    expect(workerEvent?.env?.['mail.gmail.refresh']).toBeUndefined();
    expect(workerEvent?.env?.['im.slack.bot_token']).toBeUndefined();
    expect(workerEvent?.env?.['oauth.anthropic.refresh']).toBeUndefined();

    // Runner calls get_secret for granted kind: 'secret' -> 200
    const secretRes = await s.app.request('/api/machine/oar/secrets', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'DEPLOY_API_KEY' }),
    });
    expect(secretRes.status).toBe(200);
    expect(await secretRes.json()).toEqual({
      name: 'DEPLOY_API_KEY',
      value: 'super-secret-token-value',
    });

    // Runner calls get_secret for ungranted secret -> 403
    const deniedRes = await s.app.request('/api/machine/oar/secrets', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: ungranted.name }),
    });
    expect(deniedRes.status).toBe(403);

    // Runner calls get_secret for unknown/ungranted secret -> 403
    const deniedUnknownRes = await s.app.request('/api/machine/oar/secrets', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'UNGRANTED_SECRET' }),
    });
    expect(deniedUnknownRes.status).toBe(403);

    // Reserved secret prefixes (mail.* / im.* / oauth.*) must be rejected (403) even when listed in grants
    for (const reservedName of [
      'mail.gmail.refresh',
      'im.slack.bot_token',
      'oauth.anthropic.refresh',
    ]) {
      const reservedRes = await s.app.request('/api/machine/oar/secrets', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${machineToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: reservedName }),
      });
      expect(reservedRes.status).toBe(403);
    }
  });
});
