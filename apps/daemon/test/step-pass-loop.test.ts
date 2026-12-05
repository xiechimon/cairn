import type {
  AgentSessionHandle,
  ClaimedStep,
  ProviderConfig,
  SessionOpts,
  StepEvent,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import type { DaemonLogger } from '../src/log.js';
import { newStepPassState } from '../src/step-pass-events.js';
import { runStepPasses, type StepPassLoopInput } from '../src/step-pass-loop.js';
import { resolveStepPassOutcome } from '../src/step-pass-outcome.js';
import { noopStepPhases } from '../src/step-phases.js';
import type { StepSessionOpener } from '../src/step-session-opener.js';
import { StepStops } from '../src/step-stops.js';

const PROVIDER = { kind: 'api_key', providerId: 'p1' } as ProviderConfig;
const NETWORK = 'dial tcp 203.0.113.7:8783: connection refused';

function sessionHandle(id: string, events: StepEvent[]): AgentSessionHandle {
  return {
    sessionId: id,
    events: (async function* () {
      yield* events;
    })(),
    steer: async () => {},
    stop: async () => {},
    usage: () => [],
  } as unknown as AgentSessionHandle;
}

const done = { type: 'done', usage: [] } as unknown as StepEvent;
const failure = (message: string) =>
  ({ type: 'error', error: { message, retryable: true } }) as unknown as StepEvent;

function harness(
  opens: (AgentSessionHandle | Error)[],
  overrides: Partial<StepPassLoopInput> = {},
) {
  const lines: string[] = [];
  const opened: (string | null)[] = [];
  const continued: { sessionId: string; prompt: string }[] = [];
  const journal: unknown[] = [];
  let flushed = 0;
  const log = (line: string) => lines.push(line);
  const nextSession = () => {
    const next = opens.shift();
    if (next === undefined) throw new Error('no more sessions');
    if (next instanceof Error) throw next;
    return next;
  };
  const opener = {
    continueId: null as string | null,
    imageSupport: true,
    promptImages: undefined,
    open: async () => {
      opened.push(opener.continueId);
      return nextSession();
    },
    continueWith: async (sessionId: string, prompt: string) => {
      continued.push({ sessionId, prompt });
      return nextSession();
    },
    setImageSupport: () => {},
    retryWithoutImages: async () => false,
    retryFreshSessionAfter: () => false,
  };
  const input: StepPassLoopInput = {
    stepId: 's1',
    client: {} as StepPassLoopInput['client'],
    logger: { raw: log, step: log } as unknown as DaemonLogger,
    modelKey: 'p1/m',
    retryStormMax: 3,
    now: () => 1,
    phases: noopStepPhases,
    watchdog: {
      trippedArm: null,
      startPass: () => {},
      noteEvent: () => {},
      noteToolCall: () => {},
      clearTrip: () => {},
    } as unknown as StepPassLoopInput['watchdog'],
    activity: {
      setPhase: () => {},
      noteEvent: () => {},
      noteUsage: () => {},
    } as unknown as StepPassLoopInput['activity'],
    stream: {
      discardAttempt: () => {},
      flushDeltas: () => {
        flushed += 1;
      },
    } as unknown as StepPassLoopInput['stream'],
    transcript: {} as StepPassLoopInput['transcript'],
    agentTodo: {} as StepPassLoopInput['agentTodo'],
    toolStartedAt: new Map(),
    claimed: { answerIds: [] } as unknown as ClaimedStep,
    convId: 'conv-1',
    isChief: false,
    backend: {},
    sessionOpts: { provider: PROVIDER, modelId: 'm', cwd: '/ws' } as SessionOpts,
    provider: PROVIDER,
    opener: opener as unknown as StepSessionOpener,
    passState: newStepPassState(),
    session: { current: null },
    stop: new StepStops().enter('s1'),
    askChannel: {
      ackAnswers: async () => {},
      ackPollsReachedBy: async () => {},
    } as unknown as StepPassLoopInput['askChannel'],
    journal: {
      update: (_id: string, patch: unknown) => journal.push(patch),
    } as unknown as StepPassLoopInput['journal'],
    credentialValues: () => [],
    sessionHandles: new Map(),
    networkRetryDelays: [0],
    ...overrides,
  };
  return { input, lines, opened, continued, journal, flushed: () => flushed };
}

describe('runStepPasses', () => {
  test('a session that cannot open fails with its error and flushes deltas', async () => {
    const h = harness([new Error('spawn failed')]);
    const result = await runStepPasses(h.input);
    expect(result.openError).toBe('spawn failed');
    expect(h.flushed()).toBe(1);
  });

  test('a completed pass runs once and records the running session', async () => {
    const h = harness([sessionHandle('sess-1', [done])]);
    const result = await runStepPasses(h.input);
    expect(result).toEqual({
      openError: null,
      openFailureCode: null,
      openFailureDetail: null,
      provider: PROVIDER,
    });
    expect(h.opened).toEqual([null]);
    expect(h.journal).toEqual([{ state: 'running', sessionId: 'sess-1' }]);
    expect(h.input.session.current?.sessionId).toBe('sess-1');
    expect(h.input.passState.sawDone).toBe(true);
  });

  test('an unseen-reply continuation is judged as its own pass', async () => {
    const h = harness([sessionHandle('sess-1', [done]), sessionHandle('sess-2', [])], {
      unseenReply: {
        noteToolSucceeded: () => {},
        reminderFor: () => 'send the missing notice',
      },
    });
    await runStepPasses(h.input);
    expect(h.continued).toEqual([{ sessionId: 'sess-1', prompt: 'send the missing notice' }]);
    expect(h.input.passState.sawDone).toBe(false);
    expect(h.input.passState.sawProgress).toBe(false);
    const outcome = resolveStepPassOutcome({
      pass: h.input.passState,
      timeoutText: null,
      watchdogTripped: false,
      stopRequest: null,
      provider: PROVIDER,
      log: () => {},
    });
    expect(outcome.failureCode).toBe('silent_no_op');
  });

  test('usage events reach the activity tracker', async () => {
    const row = (output: number) => ({
      model: 'p1/m',
      input: 1,
      output,
      cacheRead: 0,
      cacheWrite: 0,
    });
    const seen: number[] = [];
    const h = harness(
      [
        sessionHandle('sess-1', [
          { type: 'usage', usage: [row(5)] },
          { type: 'compaction_start' } as StepEvent,
          { type: 'usage', usage: [row(12)] },
          done,
        ]),
      ],
      {
        activity: {
          setPhase: () => {},
          noteEvent: () => {},
          noteUsage: (rows: { output: number }[]) => seen.push(rows[0]?.output ?? 0),
        } as unknown as StepPassLoopInput['activity'],
      },
    );
    await runStepPasses(h.input);
    expect(seen).toEqual([5, 12]);
  });

  test('a network failure continues the same session once', async () => {
    const h = harness([
      sessionHandle('sess-1', [failure(NETWORK)]),
      sessionHandle('sess-1', [done]),
    ]);
    await runStepPasses(h.input);
    expect(h.opened).toEqual([null, 'sess-1']);
    expect(h.lines).toContain('provider network retry 1: waiting 0ms before final attempt');
  });

  test('a first pass protocol error retries once with the adapted provider', async () => {
    const amended = { ...PROVIDER, compat: { supportsStore: false } } as ProviderConfig;
    const h = harness(
      [
        sessionHandle('sess-1', [failure('invalid tool schema in request')]),
        sessionHandle('sess-2', [done]),
      ],
      { backend: { adaptProviderCompat: () => amended } },
    );
    const result = await runStepPasses(h.input);
    expect(result.provider).toBe(amended);
    expect(h.input.sessionOpts.provider).toBe(amended);
    expect(h.opened).toHaveLength(2);
  });

  test('a history-only session failure opens a fresh session once and finishes the turn', async () => {
    let resets = 0;
    const h = harness([
      sessionHandle('sess-1', [failure('session is history-only')]),
      sessionHandle('sess-2', [done]),
    ]);
    (
      h.input.opener as unknown as { retryFreshSessionAfter: (text: string) => boolean }
    ).retryFreshSessionAfter = () => {
      resets += 1;
      return resets === 1;
    };
    const result = await runStepPasses(h.input);
    expect(result.openError).toBeNull();
    expect(resets).toBe(1);
    expect(h.opened).toHaveLength(2);
    expect(h.input.passState.sawDone).toBe(true);
  }, 10_000);

  test('a tool error that mentions a missing session does not replace the session', async () => {
    let resets = 0;
    const h = harness(
      [
        sessionHandle('sess-1', [
          {
            type: 'toolcall_end',
            call: { id: 't1', name: 'bash', result: 'session not found', isError: true },
          } as unknown as StepEvent,
        ]),
      ],
      {
        client: { tool: async () => {} } as unknown as StepPassLoopInput['client'],
        stream: {
          segments: { seal: async () => {} },
          discardAttempt: () => {},
          flushDeltas: () => {},
        } as unknown as StepPassLoopInput['stream'],
        transcript: { upsert: () => {} } as unknown as StepPassLoopInput['transcript'],
      },
    );
    (
      h.input.opener as unknown as { retryFreshSessionAfter: (text: string) => Promise<boolean> }
    ).retryFreshSessionAfter = async () => {
      resets += 1;
      return true;
    };
    await runStepPasses(h.input);
    expect(resets).toBe(0);
    expect(h.opened).toHaveLength(1);
  });

  test('transitions activity from starting to awaiting_model as soon as session opens', async () => {
    const phases: string[] = [];
    const h = harness([sessionHandle('sess-1', [done])], {
      activity: {
        setPhase: (phase: string) => phases.push(phase),
        noteEvent: () => {},
        noteUsage: () => {},
      } as unknown as StepPassLoopInput['activity'],
    });
    await runStepPasses(h.input);
    expect(phases).toEqual(['starting', 'awaiting_model']);
  });

  test('marks sessionOpts.slimBeforeRetry before network and compat retries', async () => {
    const observedSlimFlags: Array<boolean | undefined> = [];
    const h = harness(
      [sessionHandle('sess-1', [failure(NETWORK)]), sessionHandle('sess-2', [done])],
      {
        opener: {
          continueId: null as string | null,
          imageSupport: true,
          promptImages: undefined,
          open: async () => {
            observedSlimFlags.push(
              (h.input.sessionOpts as SessionOpts & { slimBeforeRetry?: boolean }).slimBeforeRetry,
            );
            return observedSlimFlags.length === 1
              ? sessionHandle('sess-1', [failure(NETWORK)])
              : sessionHandle('sess-2', [done]);
          },
          setImageSupport: () => {},
          retryWithoutImages: async () => false,
          retryFreshSessionAfter: () => false,
        } as unknown as StepSessionOpener,
      },
    );
    await runStepPasses(h.input);
    expect(observedSlimFlags).toEqual([undefined, true]);
  });
});
