import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { antigravityProbedCatalog } from '../src/services/antigravity-entitlements.js';
import { openAntigravitySubscription } from '../src/services/antigravity-subscriptions.js';
import { antigravityUsable } from '../src/services/dispatch-eligibility.js';
import { bootServer, insertMachine, req } from './helpers.js';

const ACCESS_TOKEN = 'ya29.fake-personal-subscription-token';
const SECOND_TOKEN = 'ya29.fake-second-subscription-token';
const GOOGLE_SUBJECT = '102900000000000000001';
const OTHER_GOOGLE_SUBJECT = '102900000000000000002';
const PAID_VARIANTS = ['neon', 'carbon', 'argon'].flatMap((family) =>
  ['low', 'medium', 'high', 'xhigh'].map((effort) => ({
    id: `gemini-4-${family}-${effort}`,
    displayName: `Gemini 4 ${family} ${effort}`,
  })),
);

let prevAgyBin: string | undefined;
const tempBinDirs: string[] = [];

function installFakeAgyByToken(
  catalogByToken: Record<string, Array<{ value: string; name: string }> | 'auth-error'>,
  refreshMint?: { refreshToken: string; mintedAccess: string },
): void {
  const binDir = makeTestTempDir('agy-oauth-fake-');
  tempBinDirs.push(binDir);
  const fakeBin = join(binDir, 'fake-agy.sh');
  writeFileSync(
    fakeBin,
    [
      '#!/bin/sh',
      `exec "${process.execPath}" --input-type=module -e '`,
      'import { readFileSync, writeFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      'const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");',
      'const tokenPath = process.env.HOME + "/.gemini/antigravity-acp/antigravity-oauth-token";',
      'const tok = JSON.parse(readFileSync(tokenPath, "utf8"));',
      `const catalogs = ${JSON.stringify(catalogByToken)};`,
      `const refreshMint = ${JSON.stringify(refreshMint ?? null)};`,
      'for await (const line of createInterface({ input: process.stdin })) {',
      '  const m = JSON.parse(line);',
      '  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1 } });',
      '  if (m.method === "session/new") {',
      '    if (refreshMint && tok.token?.refresh_token === refreshMint.refreshToken) {',
      '      tok.token.access_token = refreshMint.mintedAccess;',
      '      tok.token.expiry = new Date(Date.now() + 3600000).toISOString();',
      '      writeFileSync(tokenPath, JSON.stringify(tok));',
      '    }',
      '    const key = tok.token?.access_token ?? "";',
      '    const entry = catalogs[key] ?? catalogs["*"];',
      '    if (entry === "auth-error" || !entry) {',
      '      process.stderr.write("Open the following link to authenticate\\n");',
      '      process.exit(1);',
      '    }',
      '    send({ id: m.id, result: { sessionId: "s1", configOptions: [{ id: "model", category: "model", type: "select", currentValue: entry[0]?.value ?? "gemini-4-neon", options: entry }] } });',
      '  }',
      '}',
      "'",
    ].join('\n'),
    { mode: 0o755 },
  );
  process.env.AGY_BIN = fakeBin;
}

beforeEach(() => {
  prevAgyBin = process.env.AGY_BIN;
  process.env.AGY_BIN = '/nonexistent/agy';
});

afterEach(() => {
  if (prevAgyBin === undefined) delete process.env.AGY_BIN;
  else process.env.AGY_BIN = prevAgyBin;
  while (tempBinDirs.length > 0) {
    const dir = tempBinDirs.pop();
    if (dir !== undefined) releaseTestTempDir(dir);
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test.each([undefined, null])(
  'creates a personal OAuth subscription from the dialog payload with expiry %s using tokeninfo',
  async (expiresAt) => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const upstream = vi.fn(async (_url: string) =>
      Response.json({ expires_in: '3599', sub: GOOGLE_SUBJECT }),
    );
    vi.stubGlobal('fetch', upstream);
    const response = await req(s.app, 'POST', path, {
      label: 'Personal',
      token: ACCESS_TOKEN,
      ...(expiresAt === null ? { expiresAt: null } : {}),
    });
    expect(response.status).toBe(201);
    const created = (await response.json()) as {
      id: string;
      enabled: boolean;
      hasToken: boolean;
      oauthPersonal?: boolean;
      expiresAt: number | null;
    };
    expect(created).toMatchObject({
      enabled: true,
      hasToken: true,
      oauthPersonal: true,
      expiresAt: now + 3_599_000,
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(upstream.mock.calls[0]?.[0]).toBe('https://oauth2.googleapis.com/tokeninfo');
    s.dispose();
  },
);

test('rejects invalid or expired Google OAuth access tokens during creation', async () => {
  const s = bootServer({ githubFetch: async () => new Response('[]') });
  const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 400 })),
  );
  const response = await req(s.app, 'POST', path, { label: 'Personal', token: ACCESS_TOKEN });
  expect(response.status).toBe(400);
  expect(await (await req(s.app, 'GET', path)).json()).toEqual([]);
  s.dispose();
});

test('bounds Google tokeninfo verification with an 8s timeout', async () => {
  const s = bootServer({ githubFetch: async () => new Response('[]') });
  const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
  const deadline = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValue(AbortSignal.abort(new DOMException('Timeout', 'TimeoutError')));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      init.signal?.throwIfAborted();
      throw new Error('Expected the deadline to abort');
    }),
  );
  const response = await req(s.app, 'POST', path, { label: 'Personal', token: ACCESS_TOKEN });
  expect(response.status).toBe(502);
  expect(deadline).toHaveBeenCalledWith(8_000);
  expect(await (await req(s.app, 'GET', path)).json()).toEqual([]);
  s.dispose();
});

test('discovers each account’s models via isolated agy acp without calling cloudcode-pa.googleapis.com', async () => {
  const s = bootServer({ githubFetch: async () => new Response('[]') });
  try {
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    installFakeAgyByToken({
      [ACCESS_TOKEN]: [
        { value: 'gemini-flash', name: 'Gemini Flash' },
        { value: 'claude-paid', name: 'Claude Paid' },
        { value: 'gpt-paid', name: 'GPT Paid' },
        ...PAID_VARIANTS.map(({ id, displayName }) => ({ value: id, name: displayName })),
      ],
      [SECOND_TOKEN]: [{ value: 'gemini-flash', name: 'Gemini Flash' }],
    });
    const upstream = vi.fn(async (url: string, init: RequestInit) => {
      if (url !== 'https://oauth2.googleapis.com/tokeninfo') {
        throw new Error(`Unexpected upstream call: ${url}`);
      }
      const bearer = new Headers(init.headers).get('Authorization');
      const paid = bearer === `Bearer ${ACCESS_TOKEN}`;
      if (!paid && bearer !== `Bearer ${SECOND_TOKEN}`) return new Response('{}', { status: 401 });
      return Response.json({
        expires_in: '3600',
        sub: paid ? GOOGLE_SUBJECT : OTHER_GOOGLE_SUBJECT,
      });
    });
    vi.stubGlobal('fetch', upstream);

    const gemini = { id: 'gemini-flash', name: 'Gemini Flash' };
    for (const [token, models] of [
      [
        ACCESS_TOKEN,
        [
          gemini,
          { id: 'claude-paid', name: 'Claude Paid' },
          { id: 'gpt-paid', name: 'GPT Paid' },
          ...PAID_VARIANTS.map(({ id, displayName }) => ({
            id,
            name: displayName,
          })),
        ],
      ],
      [SECOND_TOKEN, [gemini]],
    ] as const) {
      const created = await req(s.app, 'POST', path, {
        label: 'Google account',
        token,
        expiresAt: Date.now() + 600_000,
      });
      expect(created.status).toBe(201);
      const { id, enabled } = (await created.json()) as { id: string; enabled: boolean };
      expect(enabled).toBe(token === ACCESS_TOKEN);
      const response = await req(s.app, 'POST', `${path}/${id}/upstream-models`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'ok', models });
    }
    expect(upstream).toHaveBeenCalledTimes(2);
    for (const [url, init] of upstream.mock.calls) {
      expect(new URL(url).origin).toBe('https://oauth2.googleapis.com');
      expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    }
  } finally {
    s.dispose();
  }
});

test('falls back cleanly without calling cloudcode-pa.googleapis.com when agy is unavailable', async () => {
  const s = bootServer({ githubFetch: async () => new Response('[]') });
  try {
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const upstream = vi.fn(async (url: string) => {
      if (url === 'https://oauth2.googleapis.com/tokeninfo') {
        return Response.json({ expires_in: '3600', sub: GOOGLE_SUBJECT });
      }
      throw new Error(`Unexpected HTTP call when agy is unavailable: ${url}`);
    });
    vi.stubGlobal('fetch', upstream);
    const created = await req(s.app, 'POST', path, {
      label: 'Personal offline agy',
      token: ACCESS_TOKEN,
      expiresAt: Date.now() + 600_000,
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const modelsRes = await req(s.app, 'POST', `${path}/${id}/upstream-models`);
    expect(modelsRes.status).toBe(200);
    expect(await modelsRes.json()).toMatchObject({ status: 'fallback', failure: 'upstream' });

    const verifyRes = await req(s.app, 'POST', `${path}/${id}/verify`);
    expect(verifyRes.status).toBe(200);
    expect(await verifyRes.json()).toMatchObject({
      ok: false,
      reason: 'unavailable',
      check: { via: 'cli', command: 'agy acp · Google OAuth' },
    });
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally {
    s.dispose();
  }
});

test('attaches OAuth only to the selected credentialless subscription and never overwrites a saved credential', async () => {
  const s = bootServer();
  try {
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, { label: 'Host account' });
    const { id } = (await created.json()) as { id: string };
    const credential = {
      kind: 'oauth-personal',
      token: ACCESS_TOKEN,
      expiresAt: Date.now() + 60_000,
    };
    expect((await req(s.app, 'POST', `${path}/missing/attach-oauth`, credential)).status).toBe(404);
    expect(
      (
        await req(s.app, 'POST', `${path}/${id}/attach-oauth`, {
          ...credential,
          expiresAt: Date.now() - 1000,
        })
      ).status,
    ).toBe(400);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ expires_in: '3600', sub: GOOGLE_SUBJECT })),
    );
    const attached = await req(s.app, 'POST', `${path}/${id}/attach-oauth`, credential);
    expect(attached.status).toBe(200);
    expect(await attached.json()).toMatchObject({
      id,
      label: 'Host account',
      enabled: true,
      hasToken: true,
      expiresAt: credential.expiresAt,
    });
    const overwrite = await req(s.app, 'POST', `${path}/${id}/attach-oauth`, {
      ...credential,
      token: SECOND_TOKEN,
    });
    expect(overwrite.status).toBe(409);
    const records = await (await req(s.app, 'GET', path)).json();
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain(ACCESS_TOKEN);
    expect(
      openAntigravitySubscription({ db: s.db, box: s.secretBox }, s.team.id, 'antigravity', id),
    ).toBe(JSON.stringify(credential));
  } finally {
    s.dispose();
  }
});

test('renews expired desktop OAuth in place before probing the same account catalog', async () => {
  const s = bootServer();
  try {
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    installFakeAgyByToken({
      [SECOND_TOKEN]: [{ value: 'claude-renewed', name: 'Claude Renewed' }],
    });
    const upstream = vi.fn(async (url: string) => {
      if (url === 'https://oauth2.googleapis.com/tokeninfo') {
        return Response.json({ expires_in: '3600', sub: GOOGLE_SUBJECT });
      }
      throw new Error(`Unexpected upstream call: ${url}`);
    });
    vi.stubGlobal('fetch', upstream);
    const created = await req(s.app, 'POST', path, {
      label: 'Desktop account',
      token: ACCESS_TOKEN,
      expiresAt: start + 60_000,
    });
    expect(created.status).toBe(201);
    const { id, enabledAt } = (await created.json()) as { id: string; enabledAt: number };
    const models = [{ id: 'claude-renewed', name: 'Claude Renewed' }];
    expect((await req(s.app, 'PATCH', `${path}/${id}`, { models })).status).toBe(200);

    clock.mockReturnValue(start + 60_001);
    expect(await (await req(s.app, 'POST', `${path}/${id}/upstream-models`)).json()).toMatchObject({
      status: 'fallback',
      failure: 'auth',
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    const credential = { kind: 'oauth-personal', token: SECOND_TOKEN, expiresAt: start + 120_000 };
    const renewed = await req(s.app, 'POST', `${path}/${id}/attach-oauth`, credential);
    expect(renewed.status).toBe(200);
    const records = await (await req(s.app, 'GET', path)).json();
    expect(records).toMatchObject([
      {
        id,
        enabledAt,
        label: 'Desktop account',
        models,
        expiresAt: credential.expiresAt,
        oauthPersonal: true,
      },
    ]);
    expect(JSON.stringify(records)).not.toContain(SECOND_TOKEN);
    expect(await (await req(s.app, 'POST', `${path}/${id}/upstream-models`)).json()).toEqual({
      status: 'ok',
      models,
    });
    expect(upstream).toHaveBeenCalledTimes(2);
  } finally {
    s.dispose();
  }
});

test.each([
  ['a different account', OTHER_GOOGLE_SUBJECT, 409],
  ['no verifiable account', undefined, 502],
] as const)(
  'refuses to renew expired OAuth with %s without changing the row',
  async (_case, sub, status) => {
    const s = bootServer();
    try {
      const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init: RequestInit) => {
          expect(url).toBe('https://oauth2.googleapis.com/tokeninfo');
          return Response.json({
            expires_in: '3600',
            sub:
              new Headers(init.headers).get('authorization') === `Bearer ${ACCESS_TOKEN}`
                ? GOOGLE_SUBJECT
                : sub,
          });
        }),
      );
      const created = await req(s.app, 'POST', path, {
        label: 'Desktop account',
        token: ACCESS_TOKEN,
        expiresAt: start + 60_000,
      });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };
      const models = [{ id: 'gemini-account-a', name: 'Account A model' }];
      expect((await req(s.app, 'PATCH', `${path}/${id}`, { models })).status).toBe(200);
      const before = await (await req(s.app, 'GET', path)).json();
      clock.mockReturnValue(start + 60_001);
      const result = await req(s.app, 'POST', `${path}/${id}/attach-oauth`, {
        kind: 'oauth-personal',
        token: SECOND_TOKEN,
        expiresAt: start + 120_000,
      });
      expect(result.status).toBe(status);
      expect(await (await req(s.app, 'GET', path)).json()).toEqual(before);
    } finally {
      s.dispose();
    }
  },
);

test('reports auth fallback when agy acp rejects OAuth credentials', async () => {
  const s = bootServer({ githubFetch: async () => new Response('[]') });
  try {
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    installFakeAgyByToken({ [ACCESS_TOKEN]: 'auth-error' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        expect(url).toBe('https://oauth2.googleapis.com/tokeninfo');
        return Response.json({ expires_in: '3600', sub: GOOGLE_SUBJECT });
      }),
    );
    const created = await req(s.app, 'POST', path, {
      label: 'Denied account',
      token: ACCESS_TOKEN,
      expiresAt: Date.now() + 600_000,
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const response = await req(s.app, 'POST', `${path}/${id}/upstream-models`);
    expect(await response.json()).toMatchObject({ status: 'fallback', failure: 'auth' });
  } finally {
    s.dispose();
  }
});

test('binds OAuth execution with an explicit expiration to a compatible runner', async () => {
  const s = bootServer({ githubFetch: async () => new Response('[]') });
  try {
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ expires_in: '3600', sub: GOOGLE_SUBJECT })),
    );
    const body = { label: 'Google account', token: ACCESS_TOKEN };
    const expiresAt = Date.now() + 600_000;
    const created = await req(s.app, 'POST', path, { ...body, expiresAt });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const caps = {
      mcpServers: [],
      skills: [],
      antigravity: { installed: true, authenticated: true },
    };
    insertMachine(s, { capabilities: caps });
    expect(antigravityUsable(s.db, s.team.id)).toBe(false);
    insertMachine(s, { capabilities: { ...caps, antigravityOAuthProfile: true } });
    expect(antigravityUsable(s.db, s.team.id)).toBe(true);
    expect(
      openAntigravitySubscription({ db: s.db, box: s.secretBox }, s.team.id, 'antigravity', id),
    ).toBe(JSON.stringify({ kind: 'oauth-personal', token: ACCESS_TOKEN, expiresAt }));
  } finally {
    s.dispose();
  }
});

test('personal OAuth returns the full CLI catalog even when an online Runner reports only gemini-3.8-flash', async () => {
  const s = bootServer({ githubFetch: async () => new Response('[]') });
  try {
    insertMachine(s, {
      name: 'legacy-1-5-2-runner',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          version: '1.5.2',
          authenticated: true,
          models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
        },
      },
    });
    const fullCliEntries = [
      ['gemini-4-neon', 'Gemini 4 Neon'],
      ['gemini-4-carbon', 'Gemini 4 Carbon'],
      ['gemini-4-argon', 'Gemini 4 Argon'],
      ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
      ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
      ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'],
      ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'],
      ['gemini-3.8-flash', 'Gemini 3.8 Flash'],
      ['claude-opus-5-5', 'Claude Opus 5.5'],
      ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
      ['gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)'],
    ] as const;
    installFakeAgyByToken({
      [ACCESS_TOKEN]: fullCliEntries.map(([value, name]) => ({ value, name })),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        expect(url).toBe('https://oauth2.googleapis.com/tokeninfo');
        return Response.json({ expires_in: '3600', sub: GOOGLE_SUBJECT });
      }),
    );
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, {
      label: 'Personal full catalog',
      token: ACCESS_TOKEN,
      expiresAt: Date.now() + 600_000,
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const response = await req(s.app, 'POST', `${path}/${id}/upstream-models`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; models: { id: string }[] };
    expect(body.status).toBe('ok');
    expect(body.models.map((m) => m.id)).toEqual(fullCliEntries.map(([modelId]) => modelId));
  } finally {
    s.dispose();
  }
});

test('filters internal entries and echoed secrets in antigravityProbedCatalog and CLI probes', () => {
  expect(antigravityProbedCatalog([{ id: 'gemini-3.8-flash', name: 'Flash' }], '')).toEqual([]);
  expect(
    antigravityProbedCatalog(
      [
        { id: 'chat_20706', name: 'Internal chat' },
        { id: 'tab_jump_flash_lite_preview', name: 'Tab' },
        { id: 'gemini-echo', name: `leak-${ACCESS_TOKEN}` },
        { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
        { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6 (Thinking)' },
      ],
      ACCESS_TOKEN,
    ),
  ).toEqual([
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
    { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6 (Thinking)' },
  ]);
});

test('verifying an OAuth subscription via agy acp enables its usable models by default without overwriting custom picks', async () => {
  const s = bootServer({ githubFetch: async () => new Response('[]') });
  try {
    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    installFakeAgyByToken({
      [ACCESS_TOKEN]: [
        { value: 'chat_20706', name: 'chat_20706' },
        { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
        { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6 (Thinking)' },
        { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
      ],
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        expect(url).toBe('https://oauth2.googleapis.com/tokeninfo');
        return Response.json({ expires_in: '3600', sub: GOOGLE_SUBJECT });
      }),
    );

    const created = await req(s.app, 'POST', path, {
      label: 'Newcomer Antigravity',
      token: ACCESS_TOKEN,
      expiresAt: Date.now() + 600_000,
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const verified = await req(s.app, 'POST', `${path}/${id}/verify`);
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({
      ok: true,
      check: { via: 'cli', command: 'agy acp · Google OAuth' },
    });

    const listed = (await (await req(s.app, 'GET', path)).json()) as Array<{
      id: string;
      models: Array<{ id: string; name: string }>;
    }>;
    expect(listed[0]?.models).toEqual([
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6 (Thinking)' },
      { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
    ]);

    const custom = [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }];
    expect((await req(s.app, 'PATCH', `${path}/${id}`, { models: custom })).status).toBe(200);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15_000);
    expect((await req(s.app, 'POST', `${path}/${id}/verify`)).status).toBe(200);
    const afterReverify = (await (await req(s.app, 'GET', path)).json()) as Array<{
      models: Array<{ id: string; name: string }>;
    }>;
    expect(afterReverify[0]?.models).toEqual(custom);
  } finally {
    s.dispose();
  }
});

test('probes portable refresh-token OAuth subscriptions via agy acp and seeds models on create and verify', async () => {
  const s = bootServer({ githubFetch: async () => new Response('[]') });
  const refreshToken = `1//0gCatalogRefresh_${'r'.repeat(32)}`;
  const mintedAccess = `ya29.${'m'.repeat(64)}`;
  installFakeAgyByToken(
    {
      '*': [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
        { value: 'chat_20706', name: 'chat_20706' },
      ],
    },
    { refreshToken, mintedAccess },
  );
  try {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === 'https://oauth2.googleapis.com/tokeninfo') {
          return Response.json({ expires_in: '3600', sub: GOOGLE_SUBJECT });
        }
        throw new Error(`Unexpected HTTP fetch when agy CLI catalog is available: ${url}`);
      }),
    );

    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const expected = [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
    ];

    const createdPortable = await req(s.app, 'POST', path, {
      label: 'Portable Antigravity',
      refreshToken,
      authMethod: 'consumer',
    });
    expect(createdPortable.status).toBe(201);
    const portable = (await createdPortable.json()) as {
      id: string;
      models: Array<{ id: string; name: string }>;
    };
    expect(portable.models).toEqual(expected);

    const portableUpstream = await req(s.app, 'POST', `${path}/${portable.id}/upstream-models`);
    expect(portableUpstream.status).toBe(200);
    expect(await portableUpstream.json()).toEqual({ status: 'ok', models: expected });
  } finally {
    s.dispose();
  }
});
