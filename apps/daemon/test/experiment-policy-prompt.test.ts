import { parseExperimentPolicy, policyDigest } from '@cairn/shared/experiment-policy';
import { describe, expect, test } from 'vitest';
import {
  composeWorkerSystemPrompt,
  runnerPolicyConfigured,
  withRunnerPolicy,
} from '../src/step-prompt.js';

describe('runner policy seam', () => {
  test('without a bundle the runner prompt is the shipped one, byte for byte', () => {
    const base = composeWorkerSystemPrompt('backend agent', []);
    expect(withRunnerPolicy(base, null)).toBe(base);
    expect(withRunnerPolicy(undefined, null)).toBeUndefined();
    expect(runnerPolicyConfigured({})).toBe(false);
    expect(runnerPolicyConfigured({ CAIRN_EXPERIMENT_POLICY: '/tmp/p.json' })).toBe(true);
  });

  test('a bundle appends its runner text and leaves the base intact', () => {
    const policy = parseExperimentPolicy({
      version: 1,
      runnerAppendix: 'Run the failing test before and after the edit.',
    });
    const base = composeWorkerSystemPrompt('backend agent', []);
    const loaded = { policy, digest: policyDigest(policy), path: '/tmp/p.json' };
    expect(withRunnerPolicy(base, loaded)).toBe(
      `${base}\n\nRun the failing test before and after the edit.`,
    );
    expect(withRunnerPolicy('', loaded)).toBe('Run the failing test before and after the edit.');
  });
});
