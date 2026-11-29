import { eq } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { build, chiefThread, provider } from '../src/db/schema.js';
import {
  bootServer,
  insertDevinSubscription,
  ownBuildConversation,
  req,
  type TestServer,
} from './helpers.js';
import { insertStepFixture } from './step-groups-fixture.js';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 28, 4);
const ACCESS = 'fixture-access-not-a-secret';
const RESET = NOW + HOUR;
const endpoint = (s: TestServer, kind: string, id: string) =>
  `/api/teams/${s.team.id}/subscription-quota/${kind}/${id}`;

function chatgpt(s: TestServer, expires = NOW + 7 * HOUR) {
  s.db
    .insert(provider)
    .values({
      id: 'chatgpt',
      teamId: s.team.id,
      providerId: 'openai-codex',
      label: 'ChatGPT',
      baseUrl: 'https://invalid.invalid',
      api: 'openai-responses',
      compat: {},
      apiKeyCipher: s.secretBox.seal(
        JSON.stringify({
          kind: 'codex-oauth',
          access: ACCESS,
          refresh: 'fixture-refresh',
          expires,
          accountId: 'fixture-account',
        }),
      ),
      createdBy: s.user.id,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
}

const weekly = {
  used_percent: 39,
  limit_window_seconds: 604800,
  reset_after_seconds: 3600,
  reset_at: RESET / 1000,
};
const empty = {
  fiveHour: { runs: 0, limited: 0 },
  sevenDay: { runs: 0, limited: 0 },
  resetsAt: null,
};

test.each([null, { ...weekly, used_percent: 100, limit_window_seconds: 18000 }])(
  'ChatGPT recorded response uses the selected login and real window durations (secondary %j)',
  async (secondary) => {
    const fetch = vi.fn(async () =>
      Response.json({
        rate_limit: { primary_window: weekly, secondary_window: secondary },
      }),
    );
    const s = bootServer({ oauthFetch: fetch });
    chatgpt(s, Date.now() + HOUR);
    const res = await req(s.app, 'GET', endpoint(s, 'codex', 'chatgpt'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(fetch).toHaveBeenCalledWith(
      'https://chatgpt.com/backend-api/wham/usage',
      expect.objectContaining({
        redirect: 'error',
        headers: { authorization: `Bearer ${ACCESS}`, 'chatgpt-account-id': 'fixture-account' },
      }),
    );
    const data = await res.json();
    expect(data).toEqual({
      source: 'vendor',
      balances: [],
      activity: empty,
      windows: [
        { name: 'seven_day', utilization: 0.39, resetsAt: RESET, observedAt: expect.any(Number) },
        ...(secondary === null
          ? []
          : [
              {
                name: 'five_hour',
                utilization: 1,
                resetsAt: RESET,
                observedAt: expect.any(Number),
              },
            ]),
      ],
    });
    expect(JSON.stringify(data)).not.toMatch(/fixture-(access|account|refresh)/);
  },
);

test('devin recorded activity is scoped and uses rolling claim times', async () => {
  const fetch = vi.fn();
  const s = bootServer({ oauthFetch: fetch });
  const id = insertDevinSubscription(s);
  const now = Date.now();
  const claimed = (key: string, hours: number, account = id) => ({
    id: key,
    buildId: key,
    kind: 'build' as const,
    createdAt: 1,
    claimedAt: now - hours * HOUR,
    devinSubscriptionId: account,
  });
  for (const row of [
    {
      ...claimed('recent', 1),
      status: 'failed' as const,
      failureCode: 'rate_limit' as const,
      finishedAt: now - HOUR / 2,
    },
    { ...claimed('yesterday', 24), status: 'done' as const },
    { ...claimed('old', 170), status: 'done' as const },
    { ...claimed('other', 1, 'other'), status: 'done' as const },
    { ...claimed('future', -1), status: 'done' as const },
    { ...claimed('unclaimed', 1), status: 'pending' as const, claimedAt: null },
  ]) {
    insertStepFixture(s.db, row);
  }
  const res = await req(s.app, 'GET', endpoint(s, 'devin', id));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    source: 'cairn',
    balances: [],
    windows: [],
    activity: {
      fiveHour: { runs: 1, limited: 1 },
      sevenDay: { runs: 2, limited: 1 },
      resetsAt: null,
    },
  });
  expect(fetch).not.toHaveBeenCalled();
});

test('recorded activity shows an explicit reset from the attributable Devin failure', async () => {
  const s = bootServer();
  const id = insertDevinSubscription(s);
  ownBuildConversation(s, 'quota-build');
  const now = Date.now();
  s.db
    .update(build)
    .set({
      errorMessage: 'HTTP 429; retry in 60 seconds',
      failureCode: 'rate_limit',
    })
    .where(eq(build.id, 'quota-build'))
    .run();
  insertStepFixture(s.db, {
    id: 'quota-step',
    buildId: 'quota-build',
    kind: 'build',
    status: 'failed',
    createdAt: now - 2000,
    claimedAt: now - 1500,
    finishedAt: now - 1000,
    failureCode: 'rate_limit',
    devinSubscriptionId: id,
  });
  const res = await req(s.app, 'GET', endpoint(s, 'devin', id));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ activity: { resetsAt: now + 59_000 } });
});

test('recorded quota block supplies the latest limit and reset from the side table', async () => {
  const s = bootServer();
  const id = insertDevinSubscription(s);
  const now = Date.now();
  insertStepFixture(s.db, {
    id: 'blocked-step',
    buildId: 'blocked-build',
    kind: 'build',
    status: 'waiting_quota',
    createdAt: now - 2000,
    claimedAt: now - 1500,
    devinSubscriptionId: id,
    quotaBlock: {
      kind: 'quota',
      providerId: 'claude-subscription',
      label: 'max',
      reason: 'rejected',
      retryAfterMs: 60_000,
      firstSeenAt: now - 1000,
      lastAt: now - 1000,
      attempts: 1,
      probeAt: now,
      source: 'claude_rate_limit',
    },
  });
  const res = await req(s.app, 'GET', endpoint(s, 'devin', id));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    source: 'cairn',
    balances: [],
    windows: [],
    activity: {
      fiveHour: { runs: 1, limited: 1 },
      sevenDay: { runs: 1, limited: 1 },
      resetsAt: now + 59_000,
    },
  });
});

test('ChatGPT counts both tasks and Coordinator turns from the selected team', async () => {
  const s = bootServer();
  chatgpt(s, 1);
  ownBuildConversation(s, 'quota-task');
  const now = Date.now();
  for (const [id, teamId] of [
    ['local-chief', s.team.id],
    ['foreign-chief', 'foreign-team'],
  ] as const) {
    s.db
      .insert(chiefThread)
      .values({
        id,
        teamId,
        chiefId: id,
        userId: s.user.id,
        title: id,
        createdAt: now,
        updatedAt: now,
        sessionId: id,
        sessionOpenedAt: now,
      })
      .run();
  }
  for (const buildId of ['quota-task', 'local-chief', 'foreign-chief']) {
    insertStepFixture(s.db, {
      id: buildId,
      buildId,
      kind: buildId === 'quota-task' ? 'build' : 'chief',
      status: 'done',
      claimedAt: now,
      createdAt: now,
      ranModel: { provider: 'openai-codex', modelId: 'fixture' },
    });
  }
  const res = await req(s.app, 'GET', endpoint(s, 'codex', 'chatgpt'));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    source: 'cairn',
    balances: [],
    windows: [],
    activity: {
      fiveHour: { runs: 2, limited: 0 },
      sevenDay: { runs: 2, limited: 0 },
      resetsAt: null,
    },
  });
});

test('usage deadline preserves confirmed local activity', async () => {
  const deadline = vi.spyOn(AbortSignal, 'timeout');
  try {
    const s = bootServer({
      oauthFetch: async (_url, options) => {
        const signal = options?.signal;
        if (!signal) throw new Error('Missing timeout signal');
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    });
    chatgpt(s, Date.now() + HOUR);
    const res = await req(s.app, 'GET', endpoint(s, 'codex', 'chatgpt'));
    expect(res.status).toBe(200);
    expect(deadline).toHaveBeenCalledWith(6000);
    expect(await res.json()).toEqual({
      source: 'cairn',
      balances: [],
      windows: [],
      activity: empty,
    });
  } finally {
    deadline.mockRestore();
  }
}, 12_000);

test('scoped read refuses an unknown team, record, or kind and does not touch upstream', async () => {
  const fetch = vi.fn();
  const s = bootServer({ oauthFetch: fetch });
  chatgpt(s);
  for (const path of [
    endpoint(s, 'codex', 'foreign'),
    endpoint(s, 'custom', 'chatgpt'),
    endpoint(s, 'codex', 'chatgpt').replace(s.team.id, 'unknown-team'),
  ]) {
    expect((await req(s.app, 'GET', path)).status).toBe(404);
  }
  expect(fetch).not.toHaveBeenCalled();
});

test('confirmed empty: an expired login keeps local counts without sending a credential', async () => {
  const fetch = vi.fn();
  const s = bootServer({ oauthFetch: fetch });
  chatgpt(s, 1);
  const res = await req(s.app, 'GET', endpoint(s, 'codex', 'chatgpt'));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    source: 'cairn',
    balances: [],
    windows: [],
    activity: empty,
  });
  expect(fetch).not.toHaveBeenCalled();
});

test.each([401, 429, 502, 200])(
  'upstream failures: status %s or bad body still returns local activity',
  async (status) => {
    const s = bootServer({ oauthFetch: async () => new Response('bad body', { status }) });
    chatgpt(s, Date.now() + HOUR);
    const res = await req(s.app, 'GET', endpoint(s, 'codex', 'chatgpt'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      source: 'cairn',
      balances: [],
      windows: [],
      activity: empty,
    });
  },
);

function apiProvider(
  s: TestServer,
  values: { id: string; providerId: string; baseUrl: string },
): void {
  s.db
    .insert(provider)
    .values({
      id: values.id,
      teamId: s.team.id,
      providerId: values.providerId,
      label: values.providerId,
      baseUrl: values.baseUrl,
      api: 'openai-completions',
      compat: {},
      apiKeyCipher: s.secretBox.seal('fixture-api-key-not-a-secret'),
      createdBy: s.user.id,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
}

function countedStep(s: TestServer, providerId: string): void {
  ownBuildConversation(s, 'quota-task');
  insertStepFixture(s.db, {
    id: 'quota-task',
    buildId: 'quota-task',
    kind: 'build',
    status: 'done',
    createdAt: Date.now(),
    claimedAt: Date.now(),
    ranModel: { provider: providerId, modelId: 'fixture' },
  });
}

test('a provider with no vendor usage endpoint answers with Cairn counts, not a read failure', async () => {
  const fetch = vi.fn();
  const s = bootServer({ oauthFetch: fetch });
  apiProvider(s, {
    id: 'kimi',
    providerId: 'kimi-coding',
    baseUrl: 'https://api.kimi.com/coding/v1',
  });
  countedStep(s, 'kimi-coding');
  const res = await req(s.app, 'GET', endpoint(s, 'kimi-coding', 'kimi'));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    source: 'cairn',
    balances: [],
    windows: [],
    activity: {
      fiveHour: { runs: 1, limited: 0 },
      sevenDay: { runs: 1, limited: 0 },
      resetsAt: null,
    },
  });
  expect(fetch).not.toHaveBeenCalled();
});

test('OpenCode Go reads its official usage meters with the saved key', async () => {
  const fetch = vi.fn(async () =>
    Response.json({
      usage: {
        rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-29T10:00:00.000Z' },
        weekly: { status: 'ok', percent: 55, resetsAt: '2026-12-01T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 20, resetsAt: '2026-12-05T00:00:00.000Z' },
      },
    }),
  );
  const s = bootServer({ oauthFetch: fetch });
  apiProvider(s, {
    id: 'go',
    providerId: 'opencode-go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  });
  countedStep(s, 'opencode-go');
  const res = await req(s.app, 'GET', endpoint(s, 'opencode-go', 'go'));
  expect(res.status).toBe(200);
  expect(fetch).toHaveBeenCalledWith(
    'https://opencode.ai/inference/go/v1/usage',
    expect.objectContaining({
      redirect: 'error',
      headers: { authorization: 'Bearer fixture-api-key-not-a-secret' },
    }),
  );
  const data = (await res.json()) as Record<string, unknown>;
  expect(data.source).toBe('vendor');
  expect(data.windows).toEqual([
    {
      name: 'five_hour',
      utilization: 0.3,
      resetsAt: Date.parse('2026-11-29T10:00:00.000Z'),
      observedAt: expect.any(Number),
    },
    {
      name: 'seven_day',
      utilization: 0.55,
      resetsAt: Date.parse('2026-12-01T00:00:00.000Z'),
      observedAt: expect.any(Number),
    },
    {
      name: 'billing_period',
      utilization: 0.2,
      resetsAt: Date.parse('2026-12-05T00:00:00.000Z'),
      observedAt: expect.any(Number),
    },
  ]);
  expect(JSON.stringify(data)).not.toMatch(/fixture-api-key/);
});

test('OpenRouter reads the key cap, and its balance when the key has no cap', async () => {
  for (const [body, expected] of [
    [
      { data: { limit: 100, usage: 25, limit_remaining: 75 } },
      {
        source: 'vendor',
        balances: [],
        windows: [
          { name: 'credit', utilization: 0.25, resetsAt: null, observedAt: expect.any(Number) },
        ],
      },
    ],
    [
      { data: { limit: null, usage: 25, limit_remaining: 75 } },
      { source: 'vendor', windows: [], balances: [{ currency: 'USD', total: 75 }] },
    ],
  ] as const) {
    const s = bootServer({ oauthFetch: async () => Response.json(body) });
    apiProvider(s, {
      id: 'router',
      providerId: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
    });
    const res = await req(s.app, 'GET', endpoint(s, 'openrouter', 'router'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject(expected);
  }
});

test('DeepSeek reports its account balance', async () => {
  const fetch = vi.fn(async () =>
    Response.json({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00' }],
    }),
  );
  const s = bootServer({ oauthFetch: fetch });
  apiProvider(s, { id: 'ds', providerId: 'deepseek', baseUrl: 'https://api.deepseek.com' });
  const res = await req(s.app, 'GET', endpoint(s, 'deepseek', 'ds'));
  expect(res.status).toBe(200);
  expect(fetch).toHaveBeenCalledWith(
    'https://api.deepseek.com/user/balance',
    expect.objectContaining({ redirect: 'error' }),
  );
  expect(await res.json()).toMatchObject({
    source: 'vendor',
    balances: [{ currency: 'CNY', total: 110 }],
  });
});

test('a failing vendor probe keeps the recorded counts instead of an error', async () => {
  const s = bootServer({ oauthFetch: async () => new Response('nope', { status: 500 }) });
  apiProvider(s, {
    id: 'go-down',
    providerId: 'opencode-go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  });
  countedStep(s, 'opencode-go');
  const res = await req(s.app, 'GET', endpoint(s, 'opencode-go', 'go-down'));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    source: 'cairn',
    windows: [],
    balances: [],
    activity: { fiveHour: { runs: 1, limited: 0 } },
  });
});
