import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  EXPERIMENT_POLICY_ENV,
  parseExperimentPolicy,
  policyDigest,
} from '@cairn/shared/experiment-policy';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../scripts/test-tmpdir.mjs';
import { EXAM } from '../exam/index.js';
import type { CliCaseOutcome, CliModel, runCliCase } from './cli-arm.js';
import {
  budgetExhausted,
  holdoutSet,
  openCampaign,
  pairsFor,
  propose,
  readCampaign,
  recordConfirmation,
  recordHoldout,
  recordScreen,
  reserveHoldout,
  runPolicyArm,
  screenSet,
  withLock,
} from './experiment.js';
import { runCampaign } from './experiment-cli.js';
import { decide, type Pair } from './paired.js';
import { writeCampaignScorecard } from './scorecard.js';

const arm = vi.hoisted(() => ({
  runCase: (async () => {
    throw new Error('no arm case runner set for this test');
  }) as typeof runCliCase,
}));
vi.mock('./cli-arm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cli-arm.js')>()),
  runCliCase: ((task, options) => arm.runCase(task, options)) as typeof runCliCase,
}));

const dirs: string[] = [];
function scratch(): string {
  const dir = makeTestTempDir('campaign-');
  dirs.push(dir);
  return join(dir, 'campaign');
}
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

function pairs(wins: number, losses: number, ties: number): Pair[] {
  const rows: Pair[] = [];
  for (let i = 0; i < wins; i += 1)
    rows.push({ caseId: `w${i}`, baseline: false, candidate: true });
  for (let i = 0; i < losses; i += 1)
    rows.push({ caseId: `l${i}`, baseline: true, candidate: false });
  for (let i = 0; i < ties; i += 1) rows.push({ caseId: `t${i}`, baseline: true, candidate: true });
  return rows;
}

const spend = (starts: number) => ({ starts, wallMs: starts * 1_000, costUsd: starts * 0.0006 });

function open(dir: string) {
  return openCampaign(dir, { exam: EXAM, model: 'opencode-go/deepseek-v4.1-flash' });
}

const candidate = parseExperimentPolicy({
  version: 1,
  runnerAppendix: 'Read the failing test before editing and run it again afterwards.',
});

describe('campaign controller', () => {
  test('a second campaign cannot open over the first, and the lock refuses a nested writer', () => {
    const dir = scratch();
    const state = open(dir);
    expect(state.stage).toBe('ready');
    expect(state.retained.policy).toBeNull();
    expect(() => open(dir)).toThrow(/already exists/);
    expect(() => withLock(dir, () => withLock(dir, () => 1))).toThrow(/locked/);
    expect(withLock(dir, () => 7)).toBe(7);
  });

  test('a proposal that names a case or a repository path is refused before any start', () => {
    const dir = scratch();
    open(dir);
    const named = parseExperimentPolicy({
      version: 1,
      runnerAppendix: `Always run test/${EXAM.families[0]!.id}.test.mjs first.`,
    });
    expect(() => propose(dir, EXAM, named)).toThrow(/rejected/);
    expect(() => propose(dir, EXAM, candidate)).not.toThrow();
    expect(() => propose(dir, EXAM, candidate)).toThrow(/identical policy/);
  });

  test('a nonpositive screen stops the proposal without touching the retained policy', () => {
    const dir = scratch();
    open(dir);
    propose(dir, EXAM, candidate);
    const { state, decision } = recordScreen(dir, EXAM, pairs(1, 1, 6), spend(16));
    expect(decision.wins).toBe(1);
    expect(state.stage).toBe('discarded');
    expect(state.retained.policy).toBeNull();
    expect(state.consecutiveNonKeeps).toBe(1);
    expect(state.budget.starts).toBe(16);
  });

  test('a screened-in proposal that wins confirmation becomes the retained policy', () => {
    const dir = scratch();
    open(dir);
    propose(dir, EXAM, candidate);
    const screen = recordScreen(dir, EXAM, pairs(2, 0, 6), spend(16));
    expect(screen.state.stage).toBe('screened');
    const confirmation = recordConfirmation(dir, pairs(8, 0, 32), spend(80));
    expect(confirmation.decision.kind).toBe('keep');
    expect(confirmation.state.stage).toBe('kept');
    expect(confirmation.state.retained.digest).toBe(policyDigest(candidate));
    expect(confirmation.state.consecutiveNonKeeps).toBe(0);
  });

  test('three successive non-keeps stop the campaign', () => {
    const dir = scratch();
    open(dir);
    for (let round = 0; round < 3; round += 1) {
      const policy = parseExperimentPolicy({
        version: 1,
        runnerAppendix: `Attempt ${round}: read the failing test first.`,
      });
      propose(dir, EXAM, policy);
      recordScreen(dir, EXAM, pairs(0, 1, 7), spend(16));
    }
    const state = readCampaign(dir);
    expect(state.stopReason).toBe('3 successive non-keeps');
    expect(state.stage).toBe('discarded');
  });

  test('the start cap stops the campaign even when the run is otherwise green', () => {
    const dir = scratch();
    openCampaign(dir, {
      exam: EXAM,
      model: 'm',
      budget: { maxStarts: 10, maxWallMinutes: 600, maxCostUsd: 1 },
    });
    propose(dir, EXAM, candidate);
    const { state } = recordScreen(dir, EXAM, pairs(0, 1, 7), spend(16));
    expect(state.stopReason).toBe('start cap reached');
    expect(budgetExhausted(state)).toBe('start cap reached');
  });

  test('the holdout is reserved once, consumed once, and qualifies only on the keep rule', () => {
    const dir = scratch();
    open(dir);
    propose(dir, EXAM, candidate);
    recordScreen(dir, EXAM, pairs(2, 0, 6), spend(16));
    expect(() => recordHoldout(dir, pairs(8, 0, 32), spend(80))).toThrow(/never reserved/);
    reserveHoldout(dir);
    expect(() => reserveHoldout(dir)).toThrow(/already reserved/);
    const first = recordHoldout(dir, pairs(8, 0, 32), spend(80));
    expect(first.decision.kind).toBe('keep');
    expect(first.state.stage).toBe('qualified');
    expect(() => recordHoldout(dir, pairs(8, 0, 32), spend(80))).toThrow(/already used/);
  });

  test('an unfavorable holdout is final for the campaign and cannot be retried', () => {
    const dir = scratch();
    open(dir);
    propose(dir, EXAM, candidate);
    recordScreen(dir, EXAM, pairs(2, 0, 6), spend(16));
    reserveHoldout(dir);
    const result = recordHoldout(dir, pairs(3, 1, 36), spend(80));
    expect(result.decision.kind).toBe('discard');
    expect(result.state.stage).toBe('not-qualified');
    expect(() => recordHoldout(dir, pairs(8, 0, 32), spend(80))).toThrow(/already used/);
  });

  test('pairs pair the two arms case by case and skip a missing case', () => {
    const baseline = new Map([
      ['a', true],
      ['b', false],
    ]);
    const other = new Map([['a', true]]);
    const rows = pairsFor(baseline, other);
    expect(rows).toEqual([{ caseId: 'a', baseline: true, candidate: true }]);
    expect(decide(rows).kind).toBe('discard');
  });

  test('the policy env name the controller reads is the one the product reads', () => {
    expect(EXPERIMENT_POLICY_ENV).toBe('CAIRN_EXPERIMENT_POLICY');
  });

  test('scorecard writes owner-only 0600, escapes HTML, and omits exam case IDs and raw policy text', () => {
    const dir = scratch();
    open(dir);
    propose(dir, EXAM, candidate);
    recordScreen(dir, EXAM, pairs(2, 0, 6), spend(16));
    recordConfirmation(dir, pairs(8, 0, 32), spend(80));
    reserveHoldout(dir);
    recordHoldout(dir, pairs(8, 0, 32), spend(80));
    const state = readCampaign(dir);
    state.stopReason = '<script>alert(1)</script>';
    const path = writeCampaignScorecard(join(dir, 'scorecard.html'), state);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const html = readFileSync(path, 'utf8');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain(EXAM.families[0]!.id);
    expect(html).not.toContain('runnerAppendix');
    expect(html).not.toContain('Read the failing test before editing');
  });
});

describe('policy arm provider errors', () => {
  const model: CliModel = {
    command: 'unused',
    provider: 'opencode-go',
    modelId: 'deepseek-v4.1-flash',
    effort: 'low',
    permissionMode: 'always_allow',
    timeoutMs: 1_000,
  };
  const attempt = (passed: boolean, infra?: string): CliCaseOutcome => ({
    passed,
    launches: 1,
    launch: {
      exitCode: infra === undefined ? 0 : 1,
      timedOut: false,
      wallMs: 10,
      usage: { input: 100, output: 20, cacheRead: 0, costUsd: 0.01 },
    },
    fileChecks: [],
    commandChecks: [],
    ...(infra === undefined ? {} : { infra }),
  });
  const limit = 'provider.go-limit (429): OpenCode Go weekly usage limit reached.';

  test('reruns a provider error twice, then leaves the case out of the pairs and still charges every start', async () => {
    const [flaky, down, healthy] = screenSet(EXAM);
    if (!flaky || !down || !healthy) throw new Error('screen pool has fewer than 3 families');
    const calls = new Map<string, number>();
    arm.runCase = async (task) => {
      const n = (calls.get(task.id) ?? 0) + 1;
      calls.set(task.id, n);
      return task.id === down.id || (task.id === flaky.id && n < 3)
        ? attempt(false, limit)
        : attempt(true);
    };
    const result = await runPolicyArm({
      families: [flaky, down, healthy],
      policy: { version: 1 },
      model,
      concurrency: 1,
      arm: 'baseline',
    });
    expect([...result.outcomes]).toEqual([
      [flaky.id, true],
      [healthy.id, true],
    ]);
    expect(result.infraFailedCount).toBe(1);
    expect(result.caseDetails.get(down.id)).toBe(`infra: ${limit}`);
    expect(calls.get(down.id)).toBe(3);
    expect(result.starts).toBe(7);
    expect(result.tokens).toBe(7 * 120);
    expect(result.wallMs).toBe(7 * 10);
    expect(result.costUsd).toBeCloseTo(0.07);
    expect(result.medianTokens).toBe(120);
  });

  test('a provider outage on the screen stops the campaign without discarding the proposal', async () => {
    const dir = scratch();
    arm.runCase = async () => attempt(false, limit);
    const result = await runCampaign({
      dir,
      plan: { mode: 'real', root: { version: 1 }, proposal: candidate },
      model,
      holdout: true,
    });
    const state = readCampaign(dir);
    expect(state.stopReason).toBe(
      'provider unavailable: 16 case(s) still failed on provider errors after reruns',
    );
    expect(state.stage).toBe('aborted');
    expect(state.proposals.map((p) => p.stage)).toEqual(['proposed']);
    expect(state.consecutiveNonKeeps).toBe(0);
    expect(state.budget.starts).toBe(48);
    expect(result).toMatchObject({ stage: 'aborted', kept: false, qualified: false });
  });

  test('a provider outage on the holdout stops the campaign with the holdout unspent', async () => {
    const dir = scratch();
    const [down] = holdoutSet(EXAM);
    if (!down) throw new Error('holdout pool is empty');
    arm.runCase = async (task, options) => {
      const isCandidate =
        candidate.runnerAppendix !== undefined &&
        options.model.systemPrompt?.includes(candidate.runnerAppendix) === true;
      return task.id === down.id && isCandidate ? attempt(false, limit) : attempt(isCandidate);
    };
    const result = await runCampaign({
      dir,
      plan: { mode: 'real', root: { version: 1 }, proposal: candidate },
      model,
      holdout: true,
    });
    const state = readCampaign(dir);
    expect(state.proposals.map((p) => p.stage)).toEqual(['kept']);
    expect(state.stopReason).toBe(
      'provider unavailable: 1 case(s) still failed on provider errors after reruns',
    );
    expect(state.stage).toBe('aborted');
    expect(state.holdout).toMatchObject({ reserved: true, consumed: false });
    expect(state.holdout.result).toBeUndefined();
    expect(result).toMatchObject({ kept: true, qualified: false });
  });
});
