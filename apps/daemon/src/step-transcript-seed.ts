import {
  type GitCredentialSource,
  gitCredentialRowContent,
  transcriptPromptRowId,
  type WorkspaceHookNoteData,
  workspaceHookRowContent,
} from '@cairn/shared';
import type { TranscriptBuffer } from './journal.js';
import { daemonText } from './machine-locale.js';

export interface StepTranscriptSeed {
  stepId: string;
  now: () => number;
  modelKey: string;
  skippedNoVisionCount: number;
  prompt: string | null;
  workspaceHooks: readonly WorkspaceHookNoteData[];
  gitCredentialSource: GitCredentialSource | null;
  redact: (text: string) => string;
}

export function seedStepTranscript(
  transcript: Pick<TranscriptBuffer, 'upsert'>,
  seed: StepTranscriptSeed,
): void {
  const { stepId, now } = seed;
  if (seed.skippedNoVisionCount > 0) {
    transcript.upsert({
      id: `image-skip-${stepId}`,
      role: 'system',
      content: daemonText('daemon.step.image_unsupported', {
        model: seed.modelKey,
        count: seed.skippedNoVisionCount,
      }),
      createdAt: now(),
    });
  }
  if (seed.prompt !== null) {
    transcript.upsert({
      id: transcriptPromptRowId(stepId),
      role: 'user',
      content: seed.prompt,
      createdAt: now(),
    });
  }
  for (const hook of seed.workspaceHooks) {
    transcript.upsert({
      id: `hook-${hook.name}-${stepId}`,
      role: 'system',
      content: workspaceHookRowContent(hook, seed.redact(hook.output)),
      createdAt: now(),
    });
  }
  if (seed.gitCredentialSource !== null) {
    transcript.upsert({
      id: `git-credential-${stepId}`,
      role: 'system',
      content: gitCredentialRowContent(seed.gitCredentialSource),
      createdAt: now(),
    });
  }
}
