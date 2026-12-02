import type { BuildRecord, StepJournalRow } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { type MessageRow, mapTranscript } from '../src/api/mappers.js';
import type { TodoRecord } from '../src/fixtures/records.js';
import { NOW, todo } from './helpers.js';

const BUILD: BuildRecord = {
  id: 'build-devin-1',
  todoId: 'todo-1',
  withPlan: false,
  prevPhase: null,
  triggerSource: 'user',
  planDocId: null,
  errorMessage: null,
  prUrl: null,
  prNumber: null,
  diffHash: null,
  createdAt: NOW - 60_000,
};

const STEP_CLAIMED: StepJournalRow = {
  id: 'step-1',
  buildId: BUILD.id,
  kind: 'build',
  machineId: 'm-1',
  createdAt: NOW - 30_000,
  status: 'claimed',
  checkpointCommit: null,
  skillInjection: null,
};

function toolMsg(
  id: string,
  createdAt: number,
  call: {
    name: string;
    arguments: Record<string, unknown>;
    result?: unknown;
    startedAt?: number;
    endedAt?: number;
  },
): MessageRow {
  return {
    id,
    role: 'assistant',
    content: { kind: 'toolcall', call: { id, ...call } },
    createdAt,
  };
}

describe('mapTranscript Devin ACP tools', () => {
  test('maps Devin exec and grep.query into readable run/search steps instead of generic tool calls', () => {
    const items = mapTranscript({
      messages: [
        toolMsg('tc-exec', NOW - 10_000, {
          name: 'exec',
          arguments: { command: 'echo probe1' },
          startedAt: NOW - 10_000,
        }),
        toolMsg('tc-grep', NOW - 8_000, {
          name: 'grep',
          arguments: { query: 'useProjectFiles', path: 'apps/web/src' },
          result: 'hit',
          startedAt: NOW - 8_000,
          endedAt: NOW - 7_500,
        }),
      ],
      steps: [STEP_CLAIMED],
      build: BUILD,
      todo: todo(1, 'building') as TodoRecord,
      machineName: 'tw-dev',
      userName: 'Owner',
    });

    const work = items.find((item) => item.kind === 'work');
    expect(work?.kind).toBe('work');
    if (work?.kind !== 'work') return;
    expect(work.steps[0]).toMatchObject({
      kind: 'call',
      action: 'run',
      command: 'echo probe1',
      description: 'echo probe1',
      running: true,
    });
    expect(work.steps[1]).toMatchObject({
      kind: 'call',
      action: 'search',
      description: 'grep useProjectFiles apps/web/src',
    });
  });
});
