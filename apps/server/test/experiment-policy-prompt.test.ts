import { parseExperimentPolicy, policyDigest } from '@cairn/shared/experiment-policy';
import { describe, expect, test } from 'vitest';
import { withCoordinatorPolicy } from '../src/services/chief.js';

describe('coordinator policy seam', () => {
  test('without a bundle the coordinator prompt is unchanged', () => {
    expect(withCoordinatorPolicy('shipped coordinator prompt', null)).toBe(
      'shipped coordinator prompt',
    );
  });

  test('a bundle appends its coordinator text without changing the base', () => {
    const policy = parseExperimentPolicy({
      version: 1,
      coordinatorAppendix: 'Ask one clarifying question before dispatch.',
    });
    const loaded = { policy, digest: policyDigest(policy), path: '/tmp/p.json' };
    expect(withCoordinatorPolicy('shipped coordinator prompt', loaded)).toBe(
      'shipped coordinator prompt\n\nAsk one clarifying question before dispatch.',
    );
  });
});
