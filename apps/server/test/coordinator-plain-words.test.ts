import { describe, expect, test } from 'vitest';
import { composeWorkerSystemPrompt, WORKER_PLAIN_WORDS } from '../../daemon/src/step-prompt.js';
import { COORDINATOR_SYSTEM_PROMPT } from '../src/services/chief.js';

describe('plain words to the user', () => {
  test('the Coordinator prompt forbids task numbers, tool names and internal mechanics', () => {
    expect(COORDINATOR_SYSTEM_PROMPT).toContain("I'll look into it");
    expect(COORDINATOR_SYSTEM_PROMPT).toMatch(/never write a task number such as #142/);
    for (const word of ['a tool name', 'helpers', 'sub-agents', 'checkpoints', 'sessions'])
      expect(COORDINATOR_SYSTEM_PROMPT).toContain(word);
  });

  test('every task prompt carries the same rule', () => {
    expect(composeWorkerSystemPrompt(null, undefined)).toContain(WORKER_PLAIN_WORDS);
    expect(
      composeWorkerSystemPrompt('Build features.', undefined, {
        project: { name: 'web', instructions: 'Use pnpm.' },
      }),
    ).toContain(WORKER_PLAIN_WORDS);
    expect(WORKER_PLAIN_WORDS).toContain('#142');
  });
});
