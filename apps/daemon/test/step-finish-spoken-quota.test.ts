import { join } from 'node:path';
import type {
  AgentSessionHandle,
  ClaimedStep,
  CommitIdentity,
  ProviderConfig,
} from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import type { AskChannel } from '../src/ask-channel.js';
import { TranscriptBuffer } from '../src/journal.js';
import type { DaemonLogger } from '../src/log.js';
import type { MachineApi } from '../src/machine-client.js';
import { finishStepRun } from '../src/step-finish.js';
import type { StepGitRunner } from '../src/step-git-tools.js';
import type { StepPassState } from '../src/step-pass-events.js';
import { RunStop } from '../src/step-stops.js';
import type { StepTranscriptStream } from '../src/step-transcript-stream.js';
import type { StreamWatchdog } from '../src/stream-watchdog.js';
import { testTempDir } from './test-temp-dir.js';

const delivered = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock('../src/step-deliver.js', () => ({
  deliverStepOutcome: async (input: Record<string, unknown>) => {
    delivered.push(input);
  },
}));

vi.mock('../src/step-settle-git.js', () => ({
  settleStepGit: async (input: { lastError: string | null }) => ({
    lastError: input.lastError,
    headCommit: null,
    branchDrift: null,
    artifactBranches: [],
    hasChanges: false,
    pushHookOutput: null,
    preservedCommits: [],
    unpushedCommits: 0,
  }),
}));

vi.mock('../src/step-pass-outcome.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/step-pass-outcome.js')>()),
  rewindAfterStep: async () => {},
}));

function beijingDateLabel(daysAhead: number, now = Date.now()): string {
  const target = new Date(now + daysAhead * 24 * 3_600_000 + 8 * 3_600_000);
  const hour = String(target.getUTCHours()).padStart(2, '0');
  const minute = String(target.getUTCMinutes()).padStart(2, '0');
  return `${target.getUTCMonth() + 1}月${target.getUTCDate()}日 ${hour}:${minute}`;
}

const DOUBAO_NOTICE = `近 7 天免费额度已用完，预计${beijingDateLabel(5)} 恢复。开通订阅畅享更多额度。[开通豆包订阅](https://www.doubao.com/member/subscription)`;

const PROVIDER: ProviderConfig = { kind: 'oauth', providerId: 'doubao', label: '豆包' };

function pass(overrides: Partial<StepPassState> = {}): StepPassState {
  return {
    usage: [],
    lastError: null,
    lastModelError: null,
    lastErrorWasProcessCrash: false,
    failureCode: null,
    failureDetail: null,
    sawChangeTool: false,
    sawDone: true,
    sawProgress: true,
    zeroProgressRetries: 0,
    retryStorm: false,
    quotaTrip: null,
    compactionOpen: false,
    ...overrides,
  };
}

function spoken(text: string) {
  return {
    id: `m-${text.slice(0, 8)}`,
    role: 'assistant' as const,
    content: text,
    createdAt: Date.now(),
  };
}

async function run(
  messages: {
    id: string;
    role: 'assistant' | 'system' | 'user';
    content: string;
    createdAt: number;
  }[],
  overrides: Partial<StepPassState> = {},
) {
  const dir = testTempDir('step-finish-spoken-quota');
  delivered.length = 0;
  const stepId = 'step-1';
  const transcript = new TranscriptBuffer(join(dir, 'outbox'), stepId);
  for (const message of messages) transcript.upsert(message);
  const stop = new RunStop(
    () => {},
    () => {},
  );
  await finishStepRun({
    passState: pass(overrides),
    handle: null as AgentSessionHandle | null,
    continueId: null,
    provider: PROVIDER,
    stream: {
      segments: { seal: async () => {} },
      releaseReply: async () => {},
      flushDeltas: () => {},
    } as unknown as StepTranscriptStream,
    watchdog: {
      stop: () => {},
      message: () => null,
      trippedArm: null,
      trippedTimeoutMs: () => null,
    } as unknown as StreamWatchdog,
    askChannel: { abort: () => {} } as unknown as AskChannel,
    stop,
    forgetHandle: () => {},
    stopHeartbeat: () => {},
    headAtStart: null,
    stepStartMs: Date.now() - 1_000,
    reviewCheckout: false,
    appIdentity: null as CommitIdentity | null,
    identity: { name: 't', email: 't@example.com' } as CommitIdentity,
    runGit: (() => Promise.resolve({})) as unknown as StepGitRunner,
    now: () => Date.now(),
    transcript,
    client: {} as unknown as MachineApi,
    journal: {} as never,
    logger: {
      step: () => {},
      raw: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    } as unknown as DaemonLogger,
    workspace: undefined,
    outboxDir: join(dir, 'outbox'),
    plansDir: join(dir, 'plans'),
    stepId,
    claimed: {} as ClaimedStep,
    convId: 'conv-1',
    cwd: dir,
    ws: null,
    repo: null,
    creds: {} as never,
    credentialValues: [],
    refreshGitToken: null,
    isReview: false,
    attachmentVerify: false,
    skillInjectionFacts: null,
    uploadedEvidence: new Set<string>(),
    running: 0,
  });
  return delivered.at(-1);
}

describe('finishStepRun: a quota notice spoken by the agent ends the step as a quota hold', () => {
  test('reports the hold and the notice as the reason', async () => {
    const sent = await run([spoken(DOUBAO_NOTICE)]);
    expect(sent?.lastError).toBe(DOUBAO_NOTICE);
    expect(sent?.quotaBlock).toMatchObject({ kind: 'quota', providerId: 'doubao' });
    const block = sent?.quotaBlock as { retryAfterMs?: number } | undefined;
    expect(block?.retryAfterMs).toBeGreaterThan(4 * 24 * 3_600_000);
    expect(block?.retryAfterMs).toBeLessThan(8 * 24 * 3_600_000);
  });

  test('a run that changed files before the quota notice still parks', async () => {
    const sent = await run([spoken(DOUBAO_NOTICE)], { sawChangeTool: true });
    expect(sent?.quotaBlock).toMatchObject({ kind: 'quota', providerId: 'doubao' });
    expect(sent?.lastError).toBe(DOUBAO_NOTICE);
  });

  test('a quota notice after the agent already answered still parks', async () => {
    const sent = await run([spoken('先看一下现有的脚本。'), spoken(DOUBAO_NOTICE)]);
    expect(sent?.quotaBlock).toMatchObject({ kind: 'quota', providerId: 'doubao' });
    expect(sent?.lastError).toBe(DOUBAO_NOTICE);
  });
});
