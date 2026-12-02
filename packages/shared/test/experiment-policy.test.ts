import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  ACTIVE_POLICY_FILE_ENV,
  applyPolicyAppendix,
  EXPERIMENT_ATTEST_ENV,
  EXPERIMENT_POLICY_ENV,
  loadActivePolicyOrDefault,
  loadExperimentPolicy,
  POLICY_DELTA_MAX_CHARS,
  parseExperimentPolicy,
  policyDeltaIssues,
  policyDigest,
} from '../src/node/experiment-policy.js';

const dirs: string[] = [];
function scratch(): string {
  const dir = makeTestTempDir('experiment-policy-');
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

describe('experiment policy seam', () => {
  test('without a bundle the prompt passes through byte-identically', () => {
    expect(loadExperimentPolicy({ env: {}, role: 'runner' })).toBeNull();
    expect(applyPolicyAppendix('shipped prompt', undefined)).toBe('shipped prompt');
    expect(applyPolicyAppendix(undefined, undefined)).toBeUndefined();
  });

  test('both roles load one bundle and attest the same digest', () => {
    const dir = scratch();
    const file = join(dir, 'policy.json');
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        coordinatorAppendix: 'Ask one clarifying question first.',
        runnerAppendix: 'Run the failing test before and after the edit.',
      }),
    );
    const env = { [EXPERIMENT_POLICY_ENV]: file, [EXPERIMENT_ATTEST_ENV]: join(dir, 'attest') };
    const coordinator = loadExperimentPolicy({ env, role: 'coordinator' });
    const runner = loadExperimentPolicy({ env, role: 'runner' });
    expect(coordinator?.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(runner?.digest).toBe(coordinator?.digest);
    const coordinatorRecord = JSON.parse(
      readFileSync(join(dir, 'attest', 'coordinator.json'), 'utf8'),
    );
    const runnerRecord = JSON.parse(readFileSync(join(dir, 'attest', 'runner.json'), 'utf8'));
    expect(coordinatorRecord.digest).toBe(coordinator?.digest);
    expect(runnerRecord.digest).toBe(coordinator?.digest);
    expect(statSync(join(dir, 'attest', 'runner.json')).mode & 0o777).toBe(0o600);
    expect(applyPolicyAppendix('base', runner?.policy.runnerAppendix)).toBe(
      'base\n\nRun the failing test before and after the edit.',
    );
    expect(applyPolicyAppendix(undefined, runner?.policy.runnerAppendix)).toBe(
      'Run the failing test before and after the edit.',
    );
  });

  test('a bundle that cannot be proven is an error, never a silent default', () => {
    const dir = scratch();
    const env = { [EXPERIMENT_POLICY_ENV]: join(dir, 'missing.json') };
    expect(() => loadExperimentPolicy({ env, role: 'runner' })).toThrow();
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ version: 1, runnerAppendix: 'x', tools: ['bash'] }));
    expect(() =>
      loadExperimentPolicy({ env: { [EXPERIMENT_POLICY_ENV]: bad }, role: 'runner' }),
    ).toThrow();
    expect(() => parseExperimentPolicy({ version: 1 })).toThrow();
    expect(() => parseExperimentPolicy({ version: 1, runnerAppendix: `x${'\u0000'}y` })).toThrow();
    expect(() =>
      parseExperimentPolicy({ version: 1, runnerAppendix: 'a'.repeat(4_001) }),
    ).toThrow();
    expect(() =>
      parseExperimentPolicy({ version: 1, runnerAppendix: 'set CAIRN_EXPERIMENT_POLICY' }),
    ).toThrow();
  });

  test('the digest binds the text and ignores key order', () => {
    const a = parseExperimentPolicy({
      version: 1,
      runnerAppendix: 'run tests',
      coordinatorAppendix: 'ask first',
    });
    const b = parseExperimentPolicy({
      coordinatorAppendix: 'ask first',
      runnerAppendix: 'run tests',
      version: 1,
    });
    expect(policyDigest(a)).toBe(policyDigest(b));
    expect(policyDigest({ ...a, runnerAppendix: 'run the tests' })).not.toBe(policyDigest(a));
  });

  test('policyDeltaIssues enforces bounded incremental edits and rejects collapse or no-op', () => {
    const base = parseExperimentPolicy({
      version: 1,
      runnerAppendix: 'Read the failing test first.',
    });
    const smallNext = parseExperimentPolicy({
      version: 1,
      runnerAppendix: 'Read the failing test first. Re-run tests after editing.',
    });
    expect(POLICY_DELTA_MAX_CHARS).toBe(600);
    expect(policyDeltaIssues(base, smallNext)).toEqual([]);
    expect(policyDeltaIssues(base, base).length).toBeGreaterThan(0);

    const bloated = parseExperimentPolicy({
      version: 1,
      runnerAppendix: `${base.runnerAppendix} ${'z'.repeat(650)}`,
    });
    expect(policyDeltaIssues(base, bloated).some((issue) => /delta/i.test(issue))).toBe(true);
  });

  test('active-policy.json falls back safely to null when tampered, corrupt, or missing', () => {
    const dir = scratch();
    const activeFile = join(dir, 'active-policy.json');
    const warnings: string[] = [];

    expect(
      loadActivePolicyOrDefault({
        env: { [ACTIVE_POLICY_FILE_ENV]: activeFile },
        role: 'runner',
        onWarning: (msg) => warnings.push(msg),
      }),
    ).toBeNull();
    expect(warnings.length).toBeGreaterThanOrEqual(1);

    const validPolicy = parseExperimentPolicy({
      version: 1,
      runnerAppendix: 'Run the targeted unit test before replying.',
    });
    writeFileSync(
      activeFile,
      JSON.stringify({
        version: 1,
        digest: policyDigest(validPolicy),
        priorDigest: 'shipped-defaults',
        activatedAt: '2026-12-02T00:00:00.000Z',
        policy: validPolicy,
      }),
    );

    const loaded = loadExperimentPolicy({
      env: { [ACTIVE_POLICY_FILE_ENV]: activeFile },
      role: 'runner',
    });
    expect(loaded?.digest).toBe(policyDigest(validPolicy));
    expect(loaded?.policy.runnerAppendix).toBe(validPolicy.runnerAppendix);

    writeFileSync(
      activeFile,
      JSON.stringify({
        version: 1,
        digest: '0'.repeat(64),
        priorDigest: 'shipped-defaults',
        activatedAt: '2026-12-02T00:00:00.000Z',
        policy: validPolicy,
      }),
    );
    const tamperedWarnings: string[] = [];
    expect(
      loadActivePolicyOrDefault({
        env: { [ACTIVE_POLICY_FILE_ENV]: activeFile },
        role: 'runner',
        onWarning: (msg) => tamperedWarnings.push(msg),
      }),
    ).toBeNull();
    expect(
      loadExperimentPolicy({
        env: { [ACTIVE_POLICY_FILE_ENV]: activeFile },
        role: 'runner',
      }),
    ).toBeNull();
    expect(tamperedWarnings.some((m) => /digest/i.test(m))).toBe(true);

    writeFileSync(activeFile, '{corrupt json');
    expect(
      loadExperimentPolicy({
        env: { [ACTIVE_POLICY_FILE_ENV]: activeFile },
        role: 'coordinator',
      }),
    ).toBeNull();
  });
});
