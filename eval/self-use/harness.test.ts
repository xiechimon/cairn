import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installVirtualClock, manualDueClock } from '../harness/virtual-clock.js';
import {
  ASSIGNED_MODELS,
  assignedModels,
  type CallOrigin,
  COORDINATOR_MODEL_ENV,
  classifyTrial,
  runScenarioTrials,
  TrialIncomplete,
  type TrialOutcome,
  taskCalls,
} from './classify.js';
import {
  assertBlinded,
  assertIsolatedStack,
  asTaskOrigin,
  CREDENTIAL_ENV,
  HarnessInfraError,
  HarnessRefusal,
  harnessAuthoredStrings,
  installShellClockShim,
  priceCalls,
  readCredential,
  redact,
  runCanary,
  runResultSchema,
  runStatus,
  tapProviderFetch,
} from './harness.js';

const HAIKU = 'claude-haiku-5-5';
const SONNET = ASSIGNED_MODELS.task;

const ok = (model: string, origin: CallOrigin = 'coordinator') => ({
  model,
  status: 200,
  origin,
});

function outcome(over: Partial<TrialOutcome>): TrialOutcome {
  return { class: 'pass', reason: '', failedChecks: [], models: [], costUsd: 0, ...over };
}

describe('provider outage is grey infra, never a product red', () => {
  it('classifies a failed trial with a 429, 529 or timeout as infra', () => {
    for (const status of [429, 529, 503, null]) {
      const verdict = classifyTrial({
        checksPassed: false,
        calls: [ok(SONNET), { ...ok(SONNET), status }],
      });
      expect(verdict.class).toBe('infra');
    }
  });

  it('classifies a failed trial whose every call answered 2xx as product', () => {
    const verdict = classifyTrial({ checksPassed: false, calls: [ok(SONNET), ok(SONNET)] });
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
      classifyTrial({ checksPassed: false, calls: [{ ...ok(SONNET), status: 401 }] }).class,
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

describe('the Coordinator model override', () => {
  it('defaults to the owner choice and changes only the Coordinator', () => {
    expect(assignedModels({})).toEqual({ coordinator: SONNET, task: SONNET });
    expect(assignedModels({ [COORDINATOR_MODEL_ENV]: '  ' })).toEqual(assignedModels({}));
    expect(assignedModels({ [COORDINATOR_MODEL_ENV]: HAIKU })).toEqual({
      coordinator: HAIKU,
      task: SONNET,
    });
  });

  it('refuses anything that is not a claude model id', () => {
    expect(() => assignedModels({ [COORDINATOR_MODEL_ENV]: 'gpt-5' })).toThrow(
      COORDINATOR_MODEL_ENV,
    );
  });

  it('accepts Coordinator calls of the overridden model and still flags any other', () => {
    const previous = process.env[COORDINATOR_MODEL_ENV];
    process.env[COORDINATOR_MODEL_ENV] = 'claude-opus-5-5';
    try {
      expect(classifyTrial({ checksPassed: true, calls: [ok('claude-opus-5-5')] }).class).toBe(
        'pass',
      );
      expect(classifyTrial({ checksPassed: true, calls: [ok(HAIKU)] }).class).toBe('product');
      expect(classifyTrial({ checksPassed: true, calls: [ok(SONNET)] }).class).toBe('product');
    } finally {
      if (previous === undefined) delete process.env[COORDINATOR_MODEL_ENV];
      else process.env[COORDINATOR_MODEL_ENV] = previous;
    }
  });
});

describe('a model id outside the two assigned ids is a product red', () => {
  it('turns a passing trial red when any call used another model', () => {
    const verdict = classifyTrial({
      checksPassed: true,
      calls: [ok(SONNET), ok('claude-opus-5-5')],
    });
    expect(verdict.class).toBe('product');
    expect(verdict.reason).toContain('claude-opus-5-5');
  });

  it('accepts each side only on its own assigned id', () => {
    const verdict = classifyTrial({
      checksPassed: true,
      calls: [ok(SONNET), ok(SONNET, 'task')],
    });
    expect(verdict.class).toBe('pass');
  });

  it('flags a task call on any model but the task model, and a Haiku Coordinator call now the default is Sonnet', () => {
    expect(classifyTrial({ checksPassed: true, calls: [ok(HAIKU, 'task')] })).toEqual({
      class: 'product',
      reason: `model-outside-assignment:task:${HAIKU}`,
    });
    expect(classifyTrial({ checksPassed: true, calls: [ok(HAIKU)] }).reason).toBe(
      `model-outside-assignment:coordinator:${HAIKU}`,
    );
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
    expect(calls.map((c) => c.origin)).toEqual(['coordinator', 'coordinator', 'coordinator']);
    expect(JSON.stringify(calls)).not.toContain('sk-ant-secret');
    const usd = priceCalls([calls[0] as (typeof calls)[number]]);
    expect(usd).toBeCloseTo((1000 * 0.1 + 500 * 0.5 + 2000 * 0.01) / 1_000_000, 10);
  });
});

describe('a call is attributed to the Coordinator or the task by who made it, not by its model id', () => {
  const tapped = () => {
    const target = {
      fetch: (async () => new Response('{}', { status: 200 })) as typeof fetch,
    };
    const tap = tapProviderFetch('https://api.anthropic.com', target);
    const post = () =>
      target.fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        body: JSON.stringify({ model: SONNET }),
      });
    return { tap, post };
  };

  it('marks calls made anywhere under asTaskOrigin as task, even after timers and awaits', async () => {
    const { tap, post } = tapped();
    await post();
    await asTaskOrigin(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await post();
      setTimeout(() => void post(), 5);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await post();
    const calls = await tap.calls();
    tap.restore();
    expect(calls.map((c) => c.origin)).toEqual(['coordinator', 'task', 'task', 'coordinator']);
    expect(taskCalls(calls)).toHaveLength(2);
  });

  it('does not count a world where only the Coordinator called the task model', async () => {
    const { tap, post } = tapped();
    await post();
    await post();
    const calls = await tap.calls();
    tap.restore();
    expect(calls.every((c) => c.model === SONNET)).toBe(true);
    expect(taskCalls(calls)).toEqual([]);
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

describe('a trial that throws is infra, never a product red', () => {
  it('classifies a thrown trial as infra and reruns it at most twice', async () => {
    let calls = 0;
    const run = await runScenarioTrials(
      async () => {
        calls += 1;
        throw new Error('ECONNRESET talking to the fixture');
      },
      { repetitions: 1 },
    );
    expect(calls).toBe(3);
    expect(run.repetitions[0]?.attempts.map((a) => a.class)).toEqual(['infra', 'infra', 'infra']);
    expect(run.repetitions[0]?.attempts[0]?.reason).toContain('trial-threw');
    expect(run.verdict).toBe('no-verdict');
  });

  it('keeps a product failure red even when another repetition threw', async () => {
    const sequence: (TrialOutcome | Error)[] = [new Error('boom'), outcome({ class: 'product' })];
    let i = 0;
    const run = await runScenarioTrials(
      async () => {
        const next = sequence[Math.min(i, sequence.length - 1)];
        i += 1;
        if (next instanceof Error) throw next;
        return next as TrialOutcome;
      },
      { repetitions: 2, maxReruns: 0 },
    );
    expect(run.verdict).toBe('fail');
  });

  it('ends the run at once when a thrown error is a credential failure', async () => {
    let calls = 0;
    const run = await runScenarioTrials(async () => {
      calls += 1;
      throw new HarnessInfraError('infra:credentials', 'key missing');
    });
    expect(run.verdict).toBe('infra:credentials');
    expect(calls).toBe(1);
  });

  it('lets a harness refusal stop the run instead of becoming a trial outcome', async () => {
    await expect(
      runScenarioTrials(async () => {
        throw new HarnessRefusal('blinding leak');
      }),
    ).rejects.toThrow(HarnessRefusal);
  });
});

describe('a trial that ended before its checks could run is incomplete', () => {
  it('classifies a capped trial as incomplete, not pass or product', () => {
    const verdict = classifyTrial({
      checksPassed: true,
      checksRan: false,
      calls: [ok(SONNET)],
    });
    expect(verdict.class).toBe('incomplete');
  });

  it('prefers infra when a provider error explains the early end', () => {
    const verdict = classifyTrial({
      checksPassed: false,
      checksRan: false,
      calls: [ok(SONNET), { ...ok(SONNET), status: 529 }],
    });
    expect(verdict.class).toBe('infra');
  });

  it('makes the scenario incomplete and the run status incomplete, never pass', async () => {
    const run = await runScenarioTrials(
      async () => {
        throw new TrialIncomplete('the Coordinator turn exceeded 300000 ms');
      },
      { repetitions: 1 },
    );
    expect(run.verdict).toBe('incomplete');
    expect(run.repetitions[0]?.attempts).toHaveLength(1);
    expect(runStatus([run.verdict])).toBe('incomplete');
    expect(
      runResultSchema.safeParse({
        schema: 'self-use-run/1',
        status: runStatus([run.verdict]),
        startedAt: 'now',
        scenarios: [{ scenario: 'x', verdict: run.verdict, repetitions: run.repetitions }],
      }).success,
    ).toBe(true);
  });

  it('still fails the scenario when another repetition failed its checks', async () => {
    const sequence = [outcome({ class: 'incomplete' }), outcome({ class: 'product' })];
    let i = 0;
    const run = await runScenarioTrials(async () => sequence[i++] as TrialOutcome, {
      repetitions: 2,
    });
    expect(run.verdict).toBe('fail');
  });

  it('keeps credentials above incomplete in the run status', () => {
    expect(runStatus(['incomplete', 'infra:credentials'])).toBe('infra:credentials');
    expect(runStatus(['pass', 'fail'])).toBe('complete');
  });
});

describe('the daemon shell sees the virtual date', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('prints the virtual day through PATH after the clock advances', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-run-'));
    made.push(dir);
    const shim = installShellClockShim(join(dir, 'shell-bin'));
    const clock = installVirtualClock({ onAdvance: shim.setOffset });
    try {
      const shellSeconds = () =>
        Number(execFileSync('date', ['+%s'], { encoding: 'utf8', env: process.env }).trim());
      expect(Math.abs(shellSeconds() - Date.now() / 1000)).toBeLessThan(3);
      clock.advance(3 * 86_400_000);
      expect(Math.abs(shellSeconds() - Date.now() / 1000)).toBeLessThan(3);
      expect(
        execFileSync('date', ['-u', '+%Y-%m-%d'], { encoding: 'utf8', env: process.env }).trim(),
      ).toBe(new Date(Date.now()).toISOString().slice(0, 10));
    } finally {
      clock.restore();
      shim.restore();
    }
  });
});
