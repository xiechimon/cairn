import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import type { Report } from '@earendil-works/pi-durable';
import { afterEach, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../../scripts/test-tmpdir.mjs';
import type { InputChannel, NativeInput } from '../../src/coordinator/runtime/input-channel.js';
import { createServerRuntime } from '../../src/coordinator/runtime/server-runtime.js';
import { chiefStep, fakeMachineApi } from './fake-machine-api.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

function memoryInputChannel(): InputChannel {
  const inputs: NativeInput[] = [];
  return {
    position: async () => null,
    targets: async () => [],
    assertConversation: async () => {},
    runs: async () => [],
    bindRun: async () => {},
    list: async () => inputs,
    prepare: async (stepId, conversationId, content) => {
      const existing = inputs.find(
        (input) => input.stepId === stepId && input.kind === 'initial' && input.state === 'pending',
      );
      if (existing !== undefined) return existing;
      const input: NativeInput = {
        id: stepId,
        stepId,
        kind: 'initial',
        content,
        ownerMessageIds: [],
        conversationId,
        state: 'pending',
        entryId: null,
        requestIds: [stepId],
        live: true,
      };
      inputs.push(input);
      return input;
    },
    consume: async (requestId, _conversationId, entryId) => {
      const input = inputs.find((candidate) => candidate.id === requestId);
      if (input !== undefined) {
        input.state = 'consumed';
        input.entryId = entryId;
      }
    },
    release: async (requestId) => {
      const input = inputs.find((candidate) => candidate.id === requestId);
      if (input !== undefined) input.state = 'released';
    },
    checkpoint: async () => {},
  };
}

function writeTaskFailureTrigger(path: string, create: boolean): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(
      create
        ? `CREATE TRIGGER fail_task_writes BEFORE INSERT ON tasks BEGIN SELECT RAISE(FAIL, 'injected task storage failure'); END`
        : 'DROP TRIGGER fail_task_writes',
    );
  } finally {
    db.close();
  }
}

test('a Coordinator thread reopens its durable store after a storage failure, so the next message can continue', async () => {
  const dir = makeTestTempDir('coord-storage-recovery-');
  dirs.push(dir);
  const faux = fauxProvider({
    provider: 'stub',
    models: [{ id: 'm', contextWindow: 200_000 }],
    tokensPerSecond: 1e9,
  });
  faux.setResponses(Array(8).fill(() => fauxAssistantMessage('ok')));
  const providerConfig = {
    kind: 'http' as const,
    providerId: 'stub',
    api: 'openai-completions' as const,
    baseUrl: 'http://127.0.0.1:9',
    models: [{ id: 'm', name: 'm' }],
  };
  const binding = () => ({
    config: providerConfig,
    modelId: 'm',
    resolveKey: () => 'sk-test',
  });
  let storeId: string | null = null;
  let conversationId: string | null = null;
  let piVersion: string | null = null;
  const reports: { threadId: string; report: Report }[] = [];
  const makeRuntime = (api: ReturnType<typeof fakeMachineApi>) =>
    createServerRuntime(
      {
        storageDir: dir,
        heartbeatMs: 1000,
        routerTools: false,
        fixedProviders: [faux.provider],
        factsFor: () => ({
          storeId,
          conversationId,
          lastMirroredEntryId: null,
          piVersion,
          hasClaimedStep: true,
          isLive: () => false,
          seed: async () => ({ rows: [], model: { provider: 'stub', modelId: 'm' } }),
          record: (state) => {
            storeId = state.storeId ?? storeId;
            conversationId = state.conversationId;
            piVersion = state.piVersion;
          },
        }),
        onHarnessReport: (threadId, report) => {
          reports.push({ threadId, report });
        },
      },
      api,
    );

  const firstApi = fakeMachineApi();
  const first = makeRuntime(firstApi);
  await first.runTurn({
    claimed: chiefStep('s1', 'first'),
    volatileText: null,
    router: binding(),
    summary: binding(),
  });
  expect(firstApi.dones[0]?.body.status).toBe('success');
  await first.close();

  const storePath = join(dir, 'chief-thread-1.sqlite');
  writeTaskFailureTrigger(storePath, true);
  const secondApi = fakeMachineApi();
  secondApi.inputs = memoryInputChannel();
  const second = makeRuntime(secondApi);
  await expect(
    second.runTurn({
      claimed: chiefStep('s2', 'hits the broken store'),
      volatileText: null,
      router: binding(),
      summary: binding(),
    }),
  ).rejects.toThrow('injected task storage failure');
  writeTaskFailureTrigger(storePath, false);
  await second.recoverThread('chief-thread-1');
  await second.runTurn({
    claimed: chiefStep('s3', 'continue after the store is healthy'),
    volatileText: null,
    router: binding(),
    summary: binding(),
  });
  expect(secondApi.dones.at(-1)?.body.status).toBe('success');
  expect(
    reports.some(
      ({ threadId, report }) =>
        threadId === 'chief-thread-1' &&
        report.kind === 'storage_failed' &&
        String(report.error).includes('injected task storage failure'),
    ),
  ).toBe(true);
  await second.close();
});
