import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { type AntigravitySignInOutcome, OWNER_CHANNEL_HEADER } from '@cairn/shared';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { antigravitySubscription } from '../../server/src/db/schema.js';
import { openAntigravitySubscription } from '../../server/src/services/antigravity-subscriptions.js';
import { bootServer, insertMachine } from '../../server/test/helpers.js';
import { antigravitySignIn } from '../src/antigravity-auth.js';
import { desktopCredentialActions } from '../src/local-credential-actions.js';
import { scanLocalProviders } from '../src/local-providers.js';

const origin = 'http://localhost:3210';
const owner = 'synthetic-owner-token';
const channel = 'synthetic-owner-channel';
let actions: ReturnType<typeof desktopCredentialActions>;
let appData: string;
const tokenFor = (value: string) => `ya29.${value.repeat(64)}`;
let home: string;

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

function offlineServer() {
  const s = bootServer({ authToken: owner, ownerChannel: { key: channel } });
  const runnerId = insertMachine(s, {
    id: 'runner-1',
    name: 'runner-1',
    capabilities: {
      mcpServers: [],
      skills: [],
      antigravity: { installed: true, authenticated: true },
    },
  });
  expect(runnerId).toBe('machine-runner-1');
  const toServer = vi.fn((url: string, init: RequestInit) => s.app.request(url, init));
  vi.stubGlobal('fetch', toServer);
  return s;
}

function oauthFile(home: string, token: string, expiresAt: number, malformed = false) {
  const dir = join(home, '.gemini', 'antigravity-acp');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'antigravity-oauth-token'),
    malformed
      ? 'not-json'
      : JSON.stringify({
          token: {
            access_token: token,
            expiry: new Date(expiresAt).toISOString(),
            refresh_token: 'synthetic-refresh',
          },
        }),
  );
}

function mockLogin() {
  const stdin = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => {
      queueMicrotask(() => child.emit('close', 0, null));
      return true;
    }),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

beforeEach(() => {
  home = makeTestTempDir('agy-desktop-tests-');
  appData = makeTestTempDir('agy-desktop-data-');
  actions = desktopCredentialActions(
    origin,
    owner,
    channel,
    appData,
    undefined,
    undefined,
    () => 'machine-runner-1',
  );
  vi.stubEnv('HOME', home);
  vi.stubEnv('TMPDIR', home);
  vi.stubEnv('CAIRN_AGY_PATH', process.execPath);
  vi.stubEnv('GEMINI_API_KEY', '');
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('host desktop sign-in authenticates via ACP on host HOME without exporting secrets', async () => {
  const phases: string[] = [];
  const child = mockLogin();
  const pending: Promise<AntigravitySignInOutcome> = antigravitySignIn(
    'runner-1',
    (phase) => phases.push(phase),
    new AbortController().signal,
  );
  const spawnCall = vi.mocked(spawn).mock.calls.at(-1);
  const options = spawnCall?.[2] as { cwd: string; env?: Record<string, string> } | undefined;
  expect(options?.cwd).toBe(home);
  expect(options?.env?.HOME).toBe(home);
  expect(options?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
  child.stdout.write('{"id":1,"result":{"authMethods":[{"id":"oauth-personal"}]}}\n');
  child.stdout.write('{"id":2,"result":{}}\n');
  expect(await pending).toEqual({ ok: true, runnerId: 'runner-1' });
  expect(phases).toEqual(['authenticating']);
});

test('local Antigravity, Devin and Pi imports return metadata only and use the bundled owner channel', async () => {
  const s = offlineServer();
  const input = { teamId: s.team.id, label: 'Imported subscription' };
  const token = tokenFor('c');
  oauthFile(home, token, Date.now() + 60_000);
  mkdirSync(join(home, '.local', 'share', 'devin'), { recursive: true });
  writeFileSync(
    join(home, '.local', 'share', 'devin', 'credentials.toml'),
    'windsurf_api_key = "wsk-synthetic-devin-12345"\n',
  );
  mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
  writeFileSync(
    join(home, '.pi', 'agent', 'models.json'),
    JSON.stringify({
      providers: {
        relay: {
          api: 'openai-completions',
          baseUrl: 'https://relay.example.test/v1',
          apiKey: 'synthetic-pi-key',
          models: [{ id: 'fixture-model' }],
        },
      },
    }),
  );
  expect(scanLocalProviders()).toEqual([
    { providerId: 'relay', label: 'relay', state: 'ready', source: 'pi' },
  ]);
  expect(await actions.importAntigravity(input)).toEqual({
    ok: true,
    runnerId: 'machine-runner-1',
    subscription: { id: expect.any(String), label: input.label },
  });
  expect(await actions.importDevin(input)).toEqual({
    ok: true,
    subscription: { id: expect.any(String), label: input.label },
  });
  expect(
    await actions.importProviders({ teamId: input.teamId, providerIds: ['relay', 'missing'] }),
  ).toEqual([
    { providerId: 'relay', status: 'saved', id: expect.any(String), action: 'created' },
    { providerId: 'missing', status: 'missing' },
  ]);
  const desktopCalls = vi
    .mocked(fetch)
    .mock.calls.filter(([url]) => String(url).startsWith(origin));
  expect(desktopCalls).toHaveLength(4);
  for (const [url, init] of desktopCalls) {
    expect(String(url)).toMatch(/^http:\/\/localhost:3210\/api\/teams\//);
    expect(new Headers(init?.headers).get(OWNER_CHANNEL_HEADER)).toBe(channel);
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${owner}`);
    expect(init?.redirect).toBe('error');
  }
});

test('local Antigravity import supports API key and host acp_token.json without exporting OAuth tokens', async () => {
  const s = offlineServer();
  mkdirSync(join(home, '.gemini', 'antigravity-acp'), { recursive: true });
  writeFileSync(
    join(home, '.gemini', 'antigravity-acp', 'acp_token.json'),
    JSON.stringify({ refresh_token: `1//0gLegacyAcpImport_${'l'.repeat(32)}` }),
  );
  const hostImport = await actions.importAntigravity({
    teamId: s.team.id,
    label: 'Host Imported',
  });
  expect(hostImport).toEqual({
    ok: true,
    runnerId: 'machine-runner-1',
    subscription: { id: expect.any(String), label: 'Host Imported' },
  });
  if (!hostImport.ok) return;
  expect(
    openAntigravitySubscription(
      { db: s.db, box: s.secretBox },
      s.team.id,
      'antigravity',
      hostImport.subscription.id,
    ),
  ).toBeUndefined();
  const hostRow = s.db
    .select()
    .from(antigravitySubscription)
    .all()
    .find((entry) => entry.id === hostImport.subscription.id);
  expect(hostRow?.tokenCipher).toBeNull();

  writeFileSync(join(home, '.gemini', 'antigravity-acp', 'acp_token.json'), 'not-json');
  const apiKey = `AIzaSyA${'k'.repeat(28)}`;
  vi.stubEnv('GEMINI_API_KEY', apiKey);
  const keyImport = await actions.importAntigravity({
    teamId: s.team.id,
    label: 'Key Imported',
  });
  expect(keyImport).toEqual({
    ok: true,
    runnerId: 'machine-runner-1',
    subscription: { id: expect.any(String), label: 'Key Imported' },
  });
  if (!keyImport.ok) return;
  expect(
    openAntigravitySubscription(
      { db: s.db, box: s.secretBox },
      s.team.id,
      'antigravity',
      keyImport.subscription.id,
    ),
  ).toBe(apiKey);
});
