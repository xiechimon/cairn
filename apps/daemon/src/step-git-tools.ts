import type { BoundGitCredentials, GitCredentialSource } from '@cairn/shared';
import { withGitCredentialFallback } from './git.js';

type GitOperation = (credential: BoundGitCredentials | null) => Promise<void>;

export type StepGitRunner = (operation: GitOperation) => Promise<GitCredentialSource>;

export function stepGitRunner(input: {
  credential: BoundGitCredentials | null;
  allowMachineFallback: boolean;
  log: (line: string) => void;
}): StepGitRunner {
  return async (operation) => {
    return withGitCredentialFallback(operation, input.credential, {
      what: 'push',
      allowMachineFallback: input.allowMachineFallback,
      onFallback: (reason) =>
        input.log(
          `git push auth failed (per-step token), retrying with machine credentials: ${reason}`,
        ),
    });
  };
}
