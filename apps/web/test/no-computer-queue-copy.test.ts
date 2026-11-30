import type { BuildRecord } from '@cairn/shared';
import { expect, test } from 'vitest';
import { type StepRow } from '../src/api/hooks.js';
import { mapTranscript } from '../src/api/mappers.js';
import { EN } from '../src/i18n/en.js';
import { translate } from '../src/i18n/translate.js';
import { NOW, todo } from './helpers.js';

const STEP: StepRow = {
  id: 'step-no-computer',
  buildId: 'build-no-computer',
  kind: 'build',
  machineId: null,
  status: 'pending',
  checkpointCommit: null,
  skillInjection: null,
  createdAt: NOW - 3 * 60 * 60_000,
  queue: { position: 1, waitingFor: null, blocked: { kind: 'no-computer', missing: [] } },
};

const BUILD: BuildRecord = {
  id: 'build-no-computer',
  todoId: 'todo-1',
  withPlan: false,
  prevPhase: null,
  triggerSource: 'user',
  planDocId: null,
  errorMessage: null,
  prUrl: null,
  prNumber: null,
  diffHash: null,
  createdAt: NOW - 3 * 60 * 60_000,
};

test('a task no computer can run yet reads as waiting for an available computer', () => {
  const items = mapTranscript({
    messages: [],
    steps: [STEP],
    build: BUILD,
    todo: todo(1, 'queued'),
    machineName: null,
    userName: 'ian',
    liveText: '',
  });
  const streaming = items.find((item) => item.kind === 'streaming');
  if (streaming?.kind !== 'streaming') throw new Error('no live row');
  expect(translate('zh', EN, streaming.label, streaming.labelVars)).toBe('等待可用的电脑');
  expect(translate('en', EN, streaming.label, streaming.labelVars)).toBe(
    'Waiting for an available computer',
  );
  expect(items.some((item) => item.kind === 'fail')).toBe(false);
});
