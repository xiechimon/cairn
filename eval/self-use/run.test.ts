import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_EVAL_HISTORY,
  evalSection,
  formatEvalSection,
} from '../../scripts/ops/self-use-eval-section.mjs';
import type { TrialReport } from './harness.js';
import {
  appendRun,
  assertSandboxWhenRequired,
  type Budget,
  budgetFrom,
  CAPS_USD,
  DEFAULT_RESULTS_PATH,
  executeRun,
  exitCodeOf,
  HISTORY_LIMIT,
  parseArgs,
  REQUIRE_SANDBOX_ENV,
  type RunEntry,
  readHistory,
  SCENARIOS,
  scenariosAffectedBy,
  UsageError,
  WEEKLY_BUDGET_ENV,
} from './run.js';

const plan = (...argv: string[]) => parseArgs(argv, { changedPaths: () => [] });

describe('the schedule the owner approved', () => {
  it('runs the affected scenario once on a change', () => {
    expect(plan('--scenario', 'mail')).toMatchObject({
      mode: 'change',
      scenarios: ['mail'],
      repetitions: 1,
      required: 1,
    });
    expect(plan('--scenario', 'computer,mail').scenarios).toEqual(['mail', 'computer']);
  });

  it('runs all five once each in the weekly run', () => {
    const weekly = plan('--weekly');
    expect(weekly).toMatchObject({ mode: 'weekly', repetitions: 1, required: 1 });
    expect(weekly.scenarios).toEqual([...SCENARIOS]);
    expect(weekly.maxCostUsd).toBeCloseTo(4.6);
  });

  it('uses three repetitions, all of which must pass, only for sign-off or a flake check', () => {
    expect(plan('--signoff')).toMatchObject({
      mode: 'signoff',
      repetitions: 3,
      required: 3,
      scenarios: [...SCENARIOS],
    });
    expect(plan('--flake-check', '--scenario', 'mail')).toMatchObject({
      mode: 'flake-check',
      repetitions: 3,
      required: 3,
      scenarios: ['mail'],
    });
  });

  it('has no daily model run and no free-form repetition count', () => {
    for (const argv of [['--daily'], ['--repetitions', '3'], ['--weekly', '--repetitions', '3']])
      expect(() => plan(...argv), argv.join(' ')).toThrow(UsageError);
    expect(() => plan('--weekly', '--signoff')).toThrow(UsageError);
    expect(() => plan('--scenario', 'mail', '--weekly')).toThrow(UsageError);
    expect(() => plan()).toThrow(UsageError);
    expect(() => plan('--scenario', 'nope')).toThrow(UsageError);
    expect(() => plan('--flake-check')).toThrow(UsageError);
    expect(() => plan('--flake-check', '--scenario', 'mail,digest')).toThrow(UsageError);
  });

  it('caps the code task at 1 USD a run and sums the caps into the plan ceiling', () => {
    expect(CAPS_USD['code-task']).toBe(1);
    expect(plan('--scenario', 'code-task').maxCostUsd).toBe(1);
    expect(plan('--signoff').maxCostUsd).toBeCloseTo(13.8);
  });

  it('keeps the results path in step with the scorecard', () => {
    expect(DEFAULT_RESULTS_PATH).toBe(DEFAULT_EVAL_HISTORY);
  });
});

describe('what a change runs', () => {
  it('selects the scenario a path belongs to and never all five', () => {
    expect(scenariosAffectedBy(['apps/server/src/services/schedules.ts'])).toEqual(['digest']);
    expect(scenariosAffectedBy(['apps/server/src/services/mail-imap.ts'])).toEqual(['mail']);
    expect(scenariosAffectedBy(['apps/server/src/services/im/core.ts'])).toEqual(['wechat']);
    expect(scenariosAffectedBy(['apps/daemon/src/computer/host.ts'])).toEqual(['computer']);
    expect(scenariosAffectedBy(['apps/daemon/src/workspace.ts'])).toEqual(['code-task']);
    expect(scenariosAffectedBy(['apps/server/src/coordinator/turn.ts'])).toEqual([
      'digest',
      'mail',
    ]);
    const everything = scenariosAffectedBy([
      'apps/server/src/coordinator/turn.ts',
      'apps/server/src/services/im/core.ts',
    ]);
    expect(everything.length).toBeLessThan(SCENARIOS.length);
  });

  it('selects nothing for a change no scenario covers', () => {
    expect(scenariosAffectedBy(['apps/web/src/pages/Home.tsx', 'README.md'])).toEqual([]);
    expect(
      parseArgs(['--changed', 'origin/main'], { changedPaths: () => ['README.md'] }).scenarios,
    ).toEqual([]);
  });

  it('reads the paths of the given ref into a one-repetition plan', () => {
    const selected = parseArgs(['--changed', 'origin/main'], {
      changedPaths: (ref) => (ref === 'origin/main' ? ['apps/server/src/routes-mail.ts'] : []),
    });
    expect(selected).toMatchObject({ mode: 'change', scenarios: ['mail'], repetitions: 1 });
  });
});

const report = (overrides: Partial<TrialReport> = {}): TrialReport => ({
  failedChecks: [],
  calls: [
    {
      model: 'claude-sonnet-5-5',
      origin: 'coordinator' as const,
      url: 'https://api.anthropic.com/v1/messages',
      status: 200,
      inputTokens: 10,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  ],
  costUsd: 0.01,
  checksRan: true,
  evidence: {},
  ...overrides,
});

const noCanary = async () => null;

async function run(argv: string[], reports: (n: number) => TrialReport | Error) {
  let n = 0;
  const done = await executeRun(plan(...argv), {
    apiKey: 'unused',
    canary: noCanary,
    startedAt: '2026-12-04T10:00:00.000Z',
    runner: async () => async () => {
      n += 1;
      const next = reports(n);
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { ...done, trials: () => n };
}

describe('the pass rule', () => {
  it('passes a sign-off when all three repetitions pass', async () => {
    const { entry, trials } = await run(['--flake-check', '--scenario', 'mail'], () => report());
    expect(trials()).toBe(3);
    expect(entry.scenarios[0]?.verdict).toBe('pass');
    expect(exitCodeOf(entry)).toBe(0);
  });

  it('fails when 2 of 3 pass, without averaging or an extra repetition', async () => {
    const { entry, trials } = await run(['--flake-check', '--scenario', 'mail'], (n) =>
      n === 2 ? report({ failedChecks: ['wrong-fact'] }) : report(),
    );
    expect(trials()).toBe(3);
    expect(entry.scenarios[0]?.verdict).toBe('fail');
    expect(entry.status).toBe('complete');
    expect(exitCodeOf(entry)).toBe(1);
  });

  it('records a run that hit a cap as incomplete, never as pass', async () => {
    const { entry } = await run(['--scenario', 'code-task'], () => report({ checksRan: false }));
    expect(entry.scenarios[0]?.verdict).toBe('incomplete');
    expect(entry.status).toBe('incomplete');
    expect(exitCodeOf(entry)).toBe(1);
  });

  it('counts a trial that throws as infra and reruns it, not as a product failure', async () => {
    const { entry, trials } = await run(['--scenario', 'mail'], (n) =>
      n === 1 ? new Error('fixture crashed') : report(),
    );
    expect(trials()).toBe(2);
    expect(entry.scenarios[0]?.verdict).toBe('pass');
    expect(entry.scenarios[0]?.repetitions[0]?.attempts[0]?.class).toBe('infra');
  });

  it('records the cost of every attempt of a scenario', async () => {
    const { entry } = await run(['--weekly'], () => report({ costUsd: 0.25 }));
    expect(entry.scenarios).toHaveLength(5);
    for (const scenario of entry.scenarios) expect(scenario.costUsd).toBeCloseTo(0.25);
  });

  it('stops at the provider canary and runs no scenario', async () => {
    const done = await executeRun(plan('--weekly'), {
      apiKey: 'unused',
      canary: async () => ({
        schema: 'self-use-run/1',
        status: 'infra',
        startedAt: '2026-12-04T10:00:00.000Z',
        scenarios: [],
      }),
      runner: async () => async () => {
        throw new Error('no scenario may start');
      },
    });
    expect(done.entry.scenarios).toEqual([]);
    expect(exitCodeOf(done.entry)).toBe(2);
  });
});

const spentRun = (startedAt: string, costUsd: number): RunEntry => ({
  schema: 'self-use-run/1',
  status: 'complete',
  startedAt,
  mode: 'change',
  scenarios: [{ scenario: 'mail', verdict: 'pass', repetitions: [], costUsd }],
});

describe('the weekly spend limit', () => {
  const now = Date.parse('2026-12-06T12:00:00.000Z');

  it('adds up the trailing seven days of history and nothing older', () => {
    const history = [
      spentRun('2026-11-28T11:00:00.000Z', 9),
      spentRun('2026-11-30T12:00:00.000Z', 1.5),
      spentRun('2026-12-05T08:00:00.000Z', 0.5),
    ];
    expect(budgetFrom({ [WEEKLY_BUDGET_ENV]: '6' }, history, now)).toEqual({
      limitUsd: 6,
      spentBeforeUsd: 2,
    });
    expect(budgetFrom({}, history, now)).toBeNull();
    expect(() => budgetFrom({ [WEEKLY_BUDGET_ENV]: 'lots' }, history, now)).toThrow(UsageError);
  });

  async function weekly(budget: Budget | null, costUsd: number) {
    const started: string[] = [];
    let spendOf = 0;
    const done = await executeRun(plan('--weekly'), {
      apiKey: 'unused',
      canary: noCanary,
      budget,
      startedAt: '2026-12-06T12:00:00.000Z',
      runner: async (name) => async () => {
        started.push(name);
        spendOf += costUsd;
        return report({ costUsd });
      },
    });
    return { ...done, started, spendOf };
  }

  it('stops before a scenario whose cap would take the week past the limit', async () => {
    const { entry, started, budgetStop } = await weekly({ limitUsd: 6, spentBeforeUsd: 4 }, 0.1);
    expect(started).toEqual(['digest', 'mail', 'wechat']);
    expect(budgetStop).toMatchObject({ scenario: 'computer', limitUsd: 6 });
    expect(budgetStop?.wouldSpendUsd).toBeGreaterThan(6);
    expect(entry.status).toBe('incomplete');
    expect(entry.scenarios.map((s) => s.scenario)).toEqual(['digest', 'mail', 'wechat']);
  });

  it('refuses the first scenario when the week has already used the limit', async () => {
    const { started, budgetStop, entry } = await weekly({ limitUsd: 6, spentBeforeUsd: 5.9 }, 0.1);
    expect(started).toEqual([]);
    expect(budgetStop?.scenario).toBe('digest');
    expect(entry.scenarios).toEqual([]);
  });

  it('runs all five when the week has room for every cap, and with no limit set', async () => {
    const roomy = await weekly({ limitUsd: 6, spentBeforeUsd: 1 }, 0.1);
    expect(roomy.started).toHaveLength(5);
    expect(roomy.budgetStop).toBeNull();
    const unlimited = await weekly(null, 0.1);
    expect(unlimited.started).toHaveLength(5);
  });
});

describe('the sandbox requirement', () => {
  it('refuses to run when the flag is set and the host cannot sandbox', () => {
    expect(() => assertSandboxWhenRequired({ [REQUIRE_SANDBOX_ENV]: '1' }, () => false)).toThrow(
      /bubblewrap/,
    );
  });

  it('passes with a working sandbox, and without the flag', () => {
    expect(() =>
      assertSandboxWhenRequired({ [REQUIRE_SANDBOX_ENV]: '1' }, () => true),
    ).not.toThrow();
    expect(() => assertSandboxWhenRequired({}, () => false)).not.toThrow();
  });
});

describe('the history file and the scorecard section', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const entry = (at: string, verdict: RunEntry['scenarios'][number]['verdict']): RunEntry => ({
    schema: 'self-use-run/1',
    status: verdict === 'pass' ? 'complete' : 'incomplete',
    startedAt: at,
    mode: 'weekly',
    scenarios: [
      {
        scenario: 'mail',
        verdict,
        costUsd: 0.002,
        repetitions: [
          {
            final: verdict === 'pass' ? 'pass' : 'infra',
            attempts: [
              {
                class: verdict === 'pass' ? 'pass' : 'infra',
                reason: '',
                failedChecks: [],
                models: [],
                costUsd: 0.002,
              },
            ],
          },
        ],
      },
    ],
  });

  it('is empty before any run, and keeps the most recent runs', () => {
    dir = mkdtempSync(join(tmpdir(), 'self-use-history-'));
    const path = join(dir, 'nested', 'daily.json');
    expect(readHistory(path)).toEqual([]);
    for (let i = 0; i < HISTORY_LIMIT + 3; i += 1)
      appendRun(path, entry(`2026-12-04T10:${String(i % 60).padStart(2, '0')}:00.000Z`, 'pass'));
    const runs = readHistory(path);
    expect(runs).toHaveLength(HISTORY_LIMIT);
  });

  it('prints the last 7 runs of a scenario with infra kept apart from failures', () => {
    const runs = [
      ...Array.from({ length: 8 }, (_, i) => entry(`2026-12-0${i + 1}T00:00:00Z`, 'pass')),
      entry('2026-12-09T00:00:00Z', 'no-verdict'),
    ];
    const section = evalSection(runs);
    const mail = section.scenarios.find((s) => s.scenario === 'mail');
    expect(mail?.last).toHaveLength(7);
    const text = formatEvalSection(section).join('\n');
    expect(text).toContain('mail: pass pass pass pass pass pass infra+infra');
    expect(text).toContain('digest: never run');
    expect(text).not.toContain('FAIL');
    expect(formatEvalSection(evalSection([]))[0]).toContain('no run recorded yet');
  });
});
