import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OWNER_CHANNEL_HEADER } from '@cairn/shared';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { provider } from '../../server/src/db/schema.js';
import { AUTH_COOKIE, issueBrowserSession } from '../../server/src/services/browser-session.js';
import { bootServer } from '../../server/test/helpers.js';
import { desktopCredentialActions } from '../src/local-credential-actions.js';
import { readLocalProviders, scanLocalProviders } from '../src/local-providers.js';

const origin = 'http://localhost:3210';
const owner = 'synthetic-owner-token';
const channel = 'synthetic-owner-channel';
const opencodeKey = 'sk-synthetic-opencode-go';
const deepseekKey = 'sk-synthetic-deepseek';
const ultraKey = 'sk-synthetic-anthropic-ultra';
const staleKey = 'sk-synthetic-stale-ultra';

let home: string;
let appData: string;
let actions: ReturnType<typeof desktopCredentialActions>;

function writeJson(path: string, value: unknown) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

beforeEach(() => {
  home = makeTestTempDir('local-provider-import-');
  appData = makeTestTempDir('local-provider-import-data-');
  actions = desktopCredentialActions(origin, owner, channel, appData);
  vi.stubEnv('HOME', home);
  writeJson(join(home, '.local', 'share', 'opencode', 'auth.json'), {
    'opencode-go': { type: 'api', key: opencodeKey },
    deepseek: { type: 'api', key: deepseekKey },
    'github-copilot': { type: 'oauth', access: 'synthetic-oauth' },
  });
  writeJson(join(home, '.pi', 'agent', 'auth.json'), {
    'anthropic-ultra': { type: 'api_key', key: ultraKey },
    anthropic: { type: 'oauth', access: 'synthetic-oauth' },
  });
  writeJson(join(home, '.pi', 'agent', 'models.json'), {
    providers: {
      relay: {
        api: 'openai-completions',
        baseUrl: 'https://relay.example.test/v1',
        apiKey: 'sk-synthetic-relay',
        models: [{ id: 'fixture-model' }],
      },
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function server() {
  const s = bootServer({ authToken: owner, ownerChannel: { key: channel } });
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => s.app.request(url, init)),
  );
  return s;
}

test('the desktop scans both tools and maps only importable ids', () => {
  const found = scanLocalProviders();
  expect(found).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        providerId: 'opencode-go',
        label: 'OpenCode Go',
        source: 'opencode',
        state: 'ready',
      }),
      expect.objectContaining({
        providerId: 'deepseek',
        source: 'opencode',
        state: 'ready',
      }),
      expect.objectContaining({
        providerId: 'anthropic-ultra',
        label: 'anthropic-ultra',
        source: 'pi',
        state: 'key-only',
      }),
      expect.objectContaining({ providerId: 'github-copilot', state: 'needs-login' }),
      expect.objectContaining({ providerId: 'anthropic', state: 'needs-login' }),
    ]),
  );
  expect(JSON.stringify(found)).not.toContain(opencodeKey);
  expect(JSON.stringify(found)).not.toContain(ultraKey);
});

test('one click creates new providers, replaces an existing key, and skips what it cannot map', async () => {
  const s = server();
  const headers = {
    authorization: `Bearer ${owner}`,
    [OWNER_CHANNEL_HEADER]: channel,
    'content-type': 'application/json',
  };
  const created = await s.app.request(`/api/teams/${s.team.id}/providers`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      providerId: 'anthropic-ultra',
      label: 'Anthropic Ultra',
      baseUrl: 'https://api.anthropic.com',
      api: 'anthropic-messages',
      models: [{ id: 'claude-ultra', name: 'Claude Ultra' }],
      apiKey: staleKey,
    }),
  });
  expect(created.status).toBe(201);
  const stale = (await created.json()) as { id: string };

  const logged: unknown[][] = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });
  }

  const results = await actions.importProviders({
    teamId: s.team.id,
    providerIds: ['deepseek', 'anthropic-ultra', 'not-in-any-file', 'github-copilot'],
  });
  expect(results).toEqual([
    { providerId: 'deepseek', status: 'saved', id: expect.any(String), action: 'created' },
    { providerId: 'anthropic-ultra', status: 'saved', id: stale.id, action: 'updated' },
    { providerId: 'not-in-any-file', status: 'missing' },
    { providerId: 'github-copilot', status: 'missing' },
  ]);

  const rows = s.db.select().from(provider).all();
  const ultra = rows.find((row) => row.providerId === 'anthropic-ultra');
  const added = rows.find((row) => row.providerId === 'deepseek');
  expect(rows.filter((row) => row.providerId === 'anthropic-ultra')).toHaveLength(1);
  expect(ultra?.label).toBe('Anthropic Ultra');
  expect(ultra?.apiKeyCipher).not.toContain(staleKey);
  expect(ultra?.apiKeyCipher).not.toContain(ultraKey);
  expect(s.secretBox.open(ultra?.apiKeyCipher ?? '')).toBe(ultraKey);
  expect(added?.label).toBe('DeepSeek');
  expect(added?.apiKeyCipher).not.toContain(deepseekKey);
  expect(s.secretBox.open(added?.apiKeyCipher ?? '')).toBe(deepseekKey);

  const calls = vi.mocked(fetch).mock.calls;
  for (const [url] of calls) {
    expect(String(url)).not.toContain(deepseekKey);
    expect(String(url)).not.toContain(ultraKey);
  }
  expect(calls.some(([, init]) => JSON.stringify(init?.body ?? '').includes(deepseekKey))).toBe(
    true,
  );
  expect(calls.some(([, init]) => JSON.stringify(init?.body ?? '').includes(ultraKey))).toBe(true);
  expect(JSON.stringify(results)).not.toContain(deepseekKey);
  expect(JSON.stringify(results)).not.toContain(ultraKey);
  expect(JSON.stringify(logged)).not.toContain(deepseekKey);
  expect(JSON.stringify(logged)).not.toContain(ultraKey);
});

test('a key with no preset and no existing provider is reported without touching the server', async () => {
  const s = server();
  writeJson(join(home, '.local', 'share', 'opencode', 'auth.json'), {
    acme: { type: 'api', key: 'sk-synthetic-unmapped' },
  });
  const results = await actions.importProviders({
    teamId: s.team.id,
    providerIds: ['acme'],
  });
  expect(results).toEqual([{ providerId: 'acme', status: 'unsupported' }]);
  expect(s.db.select().from(provider).all()).toEqual([]);
  expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

test('a remote server import authenticates with the session cookie instead of a bearer token', async () => {
  const s = server();
  const session = issueBrowserSession(s.db, 'owner', null);
  const sessionFetch = vi.fn(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('origin')).toBe(origin);
    headers.set('cookie', `${AUTH_COOKIE}=${session.token}`);
    headers.set('sec-fetch-site', 'none');
    return s.app.request(url, { ...init, headers });
  });
  const remote = desktopCredentialActions(
    origin,
    '',
    channel,
    appData,
    undefined,
    sessionFetch as unknown as typeof fetch,
  );

  const results = await remote.importProviders({
    teamId: s.team.id,
    providerIds: ['deepseek'],
  });

  expect(results).toEqual([
    { providerId: 'deepseek', status: 'saved', id: expect.any(String), action: 'created' },
  ]);
  expect(sessionFetch).toHaveBeenCalled();
  const row = s.db
    .select()
    .from(provider)
    .all()
    .find((entry) => entry.providerId === 'deepseek');
  expect(s.secretBox.open(row?.apiKeyCipher ?? '')).toBe(deepseekKey);
});

test('an opencode credential stored in its database wins over a stale auth.json entry', () => {
  const dbKey = 'sk-synthetic-opencode-go-current';
  const dbPath = join(home, '.local', 'share', 'opencode', 'opencode.db');
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text NOT NULL, value text NOT NULL, active integer, time_created integer NOT NULL, time_updated integer NOT NULL)',
  );
  db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'cred_1',
    'opencode-go',
    'OpenCode Go',
    JSON.stringify({ type: 'key', key: dbKey }),
    1,
    1,
    1,
  );
  db.close();

  const imported = readLocalProviders(['opencode-go', 'deepseek']);
  expect(imported.find((p) => p.providerId === 'opencode-go')?.apiKey).toBe(dbKey);
  expect(imported.find((p) => p.providerId === 'deepseek')?.apiKey).toBe(deepseekKey);
});
