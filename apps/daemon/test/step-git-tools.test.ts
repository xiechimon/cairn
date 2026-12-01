import type { BoundGitCredentials } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { stepGitRunner } from '../src/step-git-tools.js';

describe('stepGitRunner', () => {
  it('runs on machine credentials when the step has none', async () => {
    const seen: Array<BoundGitCredentials | null> = [];
    const run = stepGitRunner({
      credential: null,
      allowMachineFallback: true,
      log: () => {},
    });
    expect(await run(async (credential) => void seen.push(credential))).toBe('machine');
    expect(seen).toEqual([null]);
  });
});
