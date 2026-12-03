import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  EXPERIMENT_POLICY_ENV,
  parseExperimentPolicy,
  policyDigest,
} from '@cairn/shared/experiment-policy';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../scripts/test-tmpdir.mjs';
import { EXAM } from '../exam/index.js';
import {
  budgetExhausted,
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
import { decide, type Pair } from './paired.js';
import { writeCampaignScorecard } from './scorecard.js';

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
  test('reruns a provider error twice, then leaves the case out of the pairs', async () => {
    const [flaky, down, healthy] = screenSet(EXAM);
    if (!flaky || !down || !healthy) throw new Error('screen pool has fewer than 3 families');
    const calls = new Map<string, number>();
    const arm = await runPolicyArm({
      families: [flaky, down, healthy],
      policy: { version: 1 },
      model: {
        command: 'unused',
        modelId: 'unused',
        effort: 'low',
        permissionMode: 'always_allow',
        timeoutMs: 1_000,
      },
      concurrency: 1,
      arm: 'baseline',
      runCase: async (task) => {
        const n = (calls.get(task.id) ?? 0) + 1;
        calls.set(task.id, n);
        const infra =
          task.id === down.id || (task.id === flaky.id && n < 3) ? '429: limit' : undefined;
        return {
          passed: infra === undefined,
          launches: 1,
          fileChecks: [],
          commandChecks: [],
          ...(infra === undefined ? {} : { infra }),
        };
      },
    });
    expect([...arm.outcomes]).toEqual([
      [flaky.id, true],
      [healthy.id, true],
    ]);
    expect(arm.infraFailedCount).toBe(1);
    expect(calls.get(down.id)).toBe(3);
    expect(arm.starts).toBe(7);
  });
});
