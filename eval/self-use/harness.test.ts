import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { manualDueClock } from '../harness/virtual-clock.js';
import {
  ASSIGNED_MODELS,
  classifyTrial,
  runScenarioTrials,
  type TrialOutcome,
} from './classify.js';
import {
  assertBlinded,
  assertIsolatedStack,
  CREDENTIAL_ENV,
  HarnessInfraError,
  HarnessRefusal,
  harnessAuthoredStrings,
  priceCalls,
  readCredential,
  redact,
  runCanary,
  tapProviderFetch,
} from './harness.js';

const HAIKU = ASSIGNED_MODELS.coordinator;
const SONNET = ASSIGNED_MODELS.task;

const ok = (model: string) => ({ model, status: 200 });

function outcome(over: Partial<TrialOutcome>): TrialOutcome {
  return { class: 'pass', reason: '', failedChecks: [], models: [], costUsd: 0, ...over };
}

describe('provider outage is grey infra, never a product red', () => {
  it('classifies a failed trial with a 429, 529 or timeout as infra', () => {
    for (const status of [429, 529, 503, null]) {
      const verdict = classifyTrial({
        checksPassed: false,
        calls: [ok(HAIKU), { model: HAIKU, status }],
      });
      expect(verdict.class).toBe('infra');
    }
  });

  it('classifies a failed trial whose every call answered 2xx as product', () => {
    const verdict = classifyTrial({ checksPassed: false, calls: [ok(HAIKU), ok(HAIKU)] });
    expect(verdict.class).toBe('product');
  });

  it('reruns an infra trial at most twice and then reports no verdict', async () => {
    let calls = 0;
    const run = await runScenarioTrials(async () => {
      calls += 1;
      return outcome({ class: 'infra', reason: 'provider-error-during-trial' });
    });
    expect(run.verdict).toBe('no-verdict');
    expect(calls).toBe(3 * 3);
    expect(run.repetitions.every((r) => r.attempts.length === 3)).toBe(true);
  });

  it('counts a repetition whose rerun passed as a pass', async () => {
    const sequence: TrialOutcome[] = [
      outcome({ class: 'infra' }),
      outcome({}),
      outcome({}),
      outcome({}),
    ];
    const run = await runScenarioTrials(async () => sequence.shift() ?? outcome({}));
    expect(run.verdict).toBe('pass');
    expect(run.repetitions[0]?.attempts.map((a) => a.class)).toEqual(['infra', 'pass']);
  });

  it('keeps 2 of 3 red and never reruns a product failure', async () => {
    const sequence: TrialOutcome[] = [outcome({}), outcome({ class: 'product' }), outcome({})];
    let calls = 0;
    const run = await runScenarioTrials(async () => {
      calls += 1;
      return sequence.shift() ?? outcome({});
    });
    expect(run.verdict).toBe('fail');
    expect(calls).toBe(3);
  });
});

describe('a product failure is never hidden by infra repetitions', () => {
  it('fails when one repetition failed its checks and the others were infra', async () => {
    const sequence: TrialOutcome[] = [
      outcome({ class: 'product', failedChecks: ['no-schedule'] }),
      ...Array.from({ length: 6 }, () => outcome({ class: 'infra' })),
    ];
    const run = await runScenarioTrials(
      async () => sequence.shift() ?? outcome({ class: 'infra' }),
    );
    expect(run.verdict).toBe('fail');
  });

  it('passes a one-repetition run when that repetition passed', async () => {
    const run = await runScenarioTrials(async () => outcome({}), { repetitions: 1 });
    expect(run.verdict).toBe('pass');
  });

  it('fails a one-repetition run when that repetition failed', async () => {
    const run = await runScenarioTrials(async () => outcome({ class: 'product' }), {
      repetitions: 1,
    });
    expect(run.verdict).toBe('fail');
  });

  it('has no verdict when nothing failed but fewer than the required count were non-infra', async () => {
    const sequence: TrialOutcome[] = [
      outcome({}),
      ...Array.from({ length: 6 }, () => outcome({ class: 'infra' })),
    ];
    const run = await runScenarioTrials(
      async () => sequence.shift() ?? outcome({ class: 'infra' }),
    );
    expect(run.verdict).toBe('no-verdict');
  });

  it('passes with every non-infra repetition green when the required count is lower', async () => {
    const sequence: TrialOutcome[] = [
      outcome({}),
      ...Array.from({ length: 6 }, () => outcome({ class: 'infra' })),
    ];
    const run = await runScenarioTrials(
      async () => sequence.shift() ?? outcome({ class: 'infra' }),
      {
        required: 1,
      },
    );
    expect(run.verdict).toBe('pass');
  });
});

describe('missing or rejected credential is infra:credentials', () => {
  it('throws infra:credentials when the key variable is missing or empty', () => {
    for (const env of [{}, { [CREDENTIAL_ENV]: '  ' }]) {
      expect(() => readCredential(env)).toThrow(HarnessInfraError);
    }
    expect(readCredential({ [CREDENTIAL_ENV]: ' k-123 ' })).toBe('k-123');
  });

  it('classifies a 401 or 403 as infra:credentials and does not rerun it', async () => {
    expect(
      classifyTrial({ checksPassed: false, calls: [{ model: HAIKU, status: 401 }] }).class,
    ).toBe('infra:credentials');
    let calls = 0;
    const run = await runScenarioTrials(async () => {
      calls += 1;
      return outcome({ class: 'infra:credentials' });
    });
    expect(run.verdict).toBe('infra:credentials');
    expect(calls).toBe(1);
  });

  it('ends the whole run as infra:credentials with nothing green when the canary is rejected', async () => {
    const result = await runCanary({
      probe: async (model) => ({ model, status: model === SONNET ? 401 : 200 }),
    });
    expect(result?.status).toBe('infra:credentials');
    expect(result?.scenarios).toEqual([]);
  });

  it('ends the whole run as infra when the canary times out, and lets a healthy canary through', async () => {
    const down = await runCanary({ probe: async (model) => ({ model, status: null }) });
    expect(down?.status).toBe('infra');
    const healthy = await runCanary({ probe: async (model) => ({ model, status: 200 }) });
    expect(healthy).toBeNull();
  });

  it('never lets the key into an output string', () => {
    expect(redact('Authorization: Bearer sk-ant-secret and sk-ant-secret', 'sk-ant-secret')).toBe(
      'Authorization: Bearer [redacted] and [redacted]',
    );
  });
});

describe('a model id outside the two assigned ids is a product red', () => {
  it('turns a passing trial red when any call used another model', () => {
    const verdict = classifyTrial({
      checksPassed: true,
      calls: [ok(HAIKU), ok('claude-opus-5-5')],
    });
    expect(verdict.class).toBe('product');
    expect(verdict.reason).toContain('claude-opus-5-5');
  });

  it('accepts only the two assigned ids', () => {
    const verdict = classifyTrial({ checksPassed: true, calls: [ok(HAIKU), ok(SONNET)] });
    expect(verdict.class).toBe('pass');
  });

  it('records the model id, status and usage of every outbound call and no credentials', async () => {
    const seen: RequestInit[] = [];
    const target = {
      fetch: (async (_input: unknown, init?: RequestInit) => {
        seen.push(init ?? {});
        if (String(init?.body).includes('timeout')) throw new Error('socket hang up');
        const model = JSON.parse(String(init?.body)).model as string;
        return new Response(
          [
            `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 1000, cache_read_input_tokens: 2000 } } })}`,
            `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 500 } })}`,
          ].join('\n'),
          { status: model === 'rejected' ? 429 : 200 },
        );
      }) as typeof fetch,
    };
    const tap = tapProviderFetch('https://api.anthropic.com', target);
    const headers = { 'x-api-key': 'sk-ant-secret' };
    const post = (body: object) =>
      target.fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    await post({ model: HAIKU });
    await post({ model: 'rejected' });
    await post({ model: SONNET, note: 'timeout' }).catch(() => undefined);
    await target.fetch('https://example.invalid/other', { method: 'POST', body: '{}' });
    const calls = await tap.calls();
    tap.restore();
    expect(calls.map((c) => [c.model, c.status])).toEqual([
      [HAIKU, 200],
      ['rejected', 429],
      [SONNET, null],
    ]);
    expect(JSON.stringify(calls)).not.toContain('sk-ant-secret');
    const usd = priceCalls([calls[0] as (typeof calls)[number]]);
    expect(usd).toBeCloseTo((1000 * 0.1 + 500 * 0.5 + 2000 * 0.01) / 1_000_000, 10);
  });
});

describe('blinded tokens', () => {
  it('refuses to start and names the string and token that leaked', () => {
    expect(() => assertBlinded({ request: 'Please run this benchmark for me' })).toThrow(
      /request.*benchmark/s,
    );
    for (const known of [
      'im-eval-gw',
      'IM Eval Bridge',
      'eval-stub-key',
      'WeChat eval',
      'eval-im-',
    ]) {
      expect(() => assertBlinded({ label: known })).toThrow(HarnessRefusal);
    }
  });

  it('lets the owner-language request and every harness-authored string through', () => {
    expect(() => assertBlinded({ request: '你好，请只回复数字 2：1+1 等于几？' })).not.toThrow();
    expect(() => assertBlinded(harnessAuthoredStrings())).not.toThrow();
  });
});

describe('refusal to point at production', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const temp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-run-'));
    made.push(dir);
    return dir;
  };

  it('refuses a non-loopback server address', () => {
    expect(() =>
      assertIsolatedStack({ serverUrl: 'https://cairn.example.org', homeDir: temp() }, {}),
    ).toThrow(/loopback/);
  });

  it('refuses a home outside the temp root', () => {
    expect(() => assertIsolatedStack({ homeDir: homedir() }, {})).toThrow(/throwaway/);
  });

  it('refuses a home that overlaps the ambient CAIRN_HOME', () => {
    const dir = temp();
    expect(() => assertIsolatedStack({ homeDir: dir }, { CAIRN_HOME: dir })).toThrow(/overlaps/);
  });

  it('accepts a loopback server and a throwaway home', () => {
    expect(() =>
      assertIsolatedStack({ serverUrl: 'http://127.0.0.1:4097', homeDir: temp() }, {}),
    ).not.toThrow();
  });
});

describe('virtual clock', () => {
  it('fires a scheduler timer only when time is advanced past it', async () => {
    const clock = manualDueClock(1_000);
    const fired: number[] = [];
    clock.setTimer(() => void fired.push(clock.now()), 5_000);
    await clock.advance(4_000);
    expect(fired).toEqual([]);
    await clock.advance(2_000);
    expect(fired).toEqual([6_000]);
  });
});
