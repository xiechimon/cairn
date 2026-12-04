import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../../scripts/test-tmpdir.mjs';
import { routeOf } from '../../src/coordinator/credentials.js';
import { providerBinding } from '../../src/coordinator/provider-binding.js';
import { compactionWindow } from '../../src/coordinator/runtime/compaction.js';
import { createCoordinatorModels } from '../../src/coordinator/runtime/models.js';
import { createServerRuntime } from '../../src/coordinator/runtime/server-runtime.js';
import { getChiefEnvelope } from '../../src/services/chief.js';
import { setCoordinatorInServer } from '../../src/services/coordinator-context.js';
import { createProvider } from '../../src/services/providers.js';
import { H, registerChiefHarness } from '../chief-harness.js';
import { finishStepForClaim, insertMachine } from '../helpers.js';
import { insertStepFixture } from '../step-groups-fixture.js';
import { chiefStep, fakeMachineApi } from './fake-machine-api.js';

registerChiefHarness();
const dirs: string[] = [];
beforeEach(() => setCoordinatorInServer(true));
afterEach(() => {
  setCoordinatorInServer(false);
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

const PROVIDER = 'anthropic-ultra';
const MODEL = 'claude-sonnet-5-5';
const SUMMARY_SYSTEM = "You are Cairn's Coordinator summarization step.";
const ANSWER = `noted ${'word '.repeat(15_000)}`;

function sse(events: Array<[string, unknown]>): string {
  return events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
}

function textReply(text: string, contextTokens: number): string {
  return sse([
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: `msg-${contextTokens}`,
          type: 'message',
          role: 'assistant',
          model: MODEL,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: contextTokens - 5, output_tokens: 1 },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 5 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

describe('the Coordinator context meter and auto-compaction', () => {
  test('a custom Anthropic provider without a declared window compacts where the meter says it will', async () => {
    let contextTokens = 10_000;
    const summaryRequests: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += String(chunk);
      });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (body.includes(SUMMARY_SYSTEM)) {
          summaryRequests.push(body);
          res.end(textReply('folded summary', 2_000));
          return;
        }
        res.end(textReply(ANSWER, contextTokens));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const storageDir = makeTestTempDir('coord-compaction-meter-');
    dirs.push(storageDir);
    try {
      const deps = { db: H.s.db, box: H.s.secretBox };
      createProvider(deps, {
        teamId: H.teamId,
        body: {
          providerId: PROVIDER,
          label: 'Anthropic Ultra',
          baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          api: 'anthropic-messages',
          models: [{ id: MODEL, name: MODEL }],
          apiKey: 'sk-test',
        },
        createdBy: H.userId,
      });
      const route = routeOf(deps, H.teamId, PROVIDER, MODEL, null);
      if (route === null) throw new Error('route missing');
      const binding = providerBinding(deps, H.teamId, route);
      const runtimeModels = createCoordinatorModels();
      runtimeModels.useProvider(binding.config, binding.resolveKey);
      const runtimeWindow = runtimeModels.models.getModel(PROVIDER, MODEL)?.contextWindow;
      if (runtimeWindow === undefined) throw new Error('runtime has no model');
      const runtime = createServerRuntime(
        {
          storageDir: join(storageDir, 'runtime'),
          heartbeatMs: 10_000,
          routerTools: false,
          factsFor: () => ({
            conversationId: null,
            lastMirroredEntryId: null,
            piVersion: null,
            hasClaimedStep: true,
            isLive: () => false,
            seed: async () => ({ rows: [], model: { provider: PROVIDER, modelId: MODEL } }),
            record: () => {},
          }),
        },
        fakeMachineApi(),
      );
      const machineId = insertMachine(H.s);
      let turns = 0;
      const turn = async (tokens: number) => {
        contextTokens = tokens;
        const stepId = `turn-${++turns}`;
        const now = Date.now() + turns;
        insertStepFixture(H.s.db, {
          id: stepId,
          buildId: H.threadId,
          kind: 'chief',
          prompt: `message ${turns}`,
          status: 'claimed',
          machineId,
          claimedAt: now,
          lastHeartbeatAt: now,
          createdAt: now,
        });
        const done = await runtime.runTurn({
          claimed: chiefStep(
            stepId,
            `message ${turns}`,
            'You are the Coordinator.',
            MODEL,
            PROVIDER,
          ),
          volatileText: null,
          router: binding,
          summary: binding,
        });
        expect(done.status).toBe('success');
        await finishStepForClaim(
          {
            ...H.s.svc,
            box: H.s.secretBox,
            reposDir: H.s.reposDir,
            attachmentsDir: H.s.attachmentsDir,
          },
          machineId,
          stepId,
          done,
        );
        const meter = getChiefEnvelope(H.s.svc, H.teamId, H.threadId).context;
        if (meter?.compactAt === undefined) throw new Error('meter shows no compaction point');
        return {
          tokens: meter.tokens,
          contextWindow: meter.contextWindow,
          compactAt: meter.compactAt,
        };
      };
      try {
        const first = await turn(10_000);
        expect(first).toEqual({
          tokens: 10_000,
          contextWindow: runtimeWindow,
          compactAt: compactionWindow(runtimeWindow, MODEL).backgroundAt,
        });
        expect(summaryRequests).toEqual([]);
        const past = await turn(first.compactAt + 1_000);
        expect(past).toMatchObject({ tokens: first.compactAt + 1_000, compactAt: first.compactAt });
        await vi.waitFor(() => expect(summaryRequests.length).toBeGreaterThan(0), {
          timeout: 10_000,
        });
        expect(summaryRequests[0]).toContain('message 1');
      } finally {
        await runtime.close();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);
});
