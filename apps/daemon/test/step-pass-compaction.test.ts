import type { AgentSessionHandle } from '@cairn/shared';
import { COMPACTION_BOUNDARY_ROW_KIND } from '@cairn/shared';
import { expect, test } from 'vitest';
import type { ActivityTracker } from '../src/activity.js';
import type { AgentTodoReporter } from '../src/agent-todo.js';
import { mapPiSessionEvent, newMapState } from '../src/backend/pi.js';
import type { TranscriptBuffer, TranscriptMessage } from '../src/journal.js';
import type { DaemonLogger } from '../src/log.js';
import type { MachineApi } from '../src/machine-client.js';
import {
  consumeStepPassEvent,
  newStepPassState,
  type StepPassEventContext,
} from '../src/step-pass-events.js';
import type { StepTranscriptStream } from '../src/step-transcript-stream.js';
import type { StreamWatchdog } from '../src/stream-watchdog.js';

function harness() {
  const rows: TranscriptMessage[] = [];
  const relayed: unknown[] = [];
  const phases: string[] = [];
  const ctx: StepPassEventContext = {
    stepId: 'step-1',
    client: {
      transcriptRow: async (_stepId: string, row: unknown) => {
        relayed.push(row);
      },
    } as unknown as MachineApi,
    logger: { step: () => {} } as unknown as DaemonLogger,
    modelKey: 'stub/model',
    provider: null,
    handle: { stop: async () => {} } as unknown as AgentSessionHandle,
    promptImages: undefined,
    retryStormMax: 3,
    now: () => 1,
    watchdog: {} as StreamWatchdog,
    activity: {
      setPhase: (phase: string) => {
        phases.push(phase);
      },
    } as unknown as ActivityTracker,
    stream: {
      nextMessageId: () => `msg-${rows.length + 1}`,
      rowCreatedAt: () => 1,
      segments: {},
    } as unknown as StepTranscriptStream,
    transcript: {
      upsert: (row: TranscriptMessage) => {
        rows.push(row);
      },
    } as unknown as TranscriptBuffer,
    agentTodo: {} as AgentTodoReporter,
    toolStartedAt: new Map(),
    phases: {
      markPrepareEnd: () => {},
      markOpenStart: () => {},
      markOpenEnd: () => {},
      setPromptChars: () => {},
      markEvent: () => {},
      markThinking: () => {},
      markText: () => {},
      flush: () => {},
    },
  };
  return { ctx, rows, relayed, phases };
}

test('pi writes one boundary row at compaction_end and none at start', async () => {
  const { ctx, rows, relayed, phases } = harness();
  const state = newStepPassState();
  await consumeStepPassEvent({ type: 'compaction_start' }, ctx, state);
  expect(rows).toHaveLength(0);
  expect(phases).toContain('compacting');
  await consumeStepPassEvent({ type: 'compaction_end' }, ctx, state);
  expect(rows).toHaveLength(1);
  expect(JSON.parse(String(rows[0]?.content))).toEqual({
    kind: COMPACTION_BOUNDARY_ROW_KIND,
  });
  expect(relayed).toHaveLength(1);
  expect(phases.at(-1)).toBe('awaiting_model');
  await consumeStepPassEvent({ type: 'compaction_end' }, ctx, state);
  expect(rows).toHaveLength(1);
});

test('a boundary event keeps its trigger and pre-tokens', async () => {
  const { ctx, rows } = harness();
  await consumeStepPassEvent(
    { type: 'compaction', trigger: 'auto', preTokens: 120_000 },
    ctx,
    newStepPassState(),
  );
  expect(rows).toHaveLength(1);
  expect(JSON.parse(String(rows[0]?.content))).toEqual({
    kind: COMPACTION_BOUNDARY_ROW_KIND,
    trigger: 'auto',
    preTokens: 120_000,
  });
});

test('an aborted pi compaction writes no row', async () => {
  const { ctx, rows } = harness();
  const state = newStepPassState();
  await consumeStepPassEvent({ type: 'compaction_start' }, ctx, state);
  await consumeStepPassEvent({ type: 'compaction_end', failed: true }, ctx, state);
  expect(rows).toHaveLength(0);
});

test('pi marks an aborted compaction_end failed without an error message', () => {
  const events = mapPiSessionEvent(
    { type: 'compaction_end', result: undefined, aborted: true } as never,
    newMapState(),
  );
  expect(events).toEqual([{ type: 'compaction_end', failed: true }]);
});

test('a boundary row relay failure does not fail the pass', async () => {
  const { ctx, rows } = harness();
  ctx.client = {
    transcriptRow: async () => {
      throw new Error('offline');
    },
  } as unknown as MachineApi;
  await consumeStepPassEvent({ type: 'compaction' }, ctx, newStepPassState());
  expect(rows).toHaveLength(1);
});
