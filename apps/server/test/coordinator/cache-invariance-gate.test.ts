import { join } from 'node:path';
import type { RemoteToolDef } from '@cairn/shared';
import type { PromptCacheAuditEntry } from '@cairn/shared/prompt-cache-audit';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, type Message } from '@earendil-works/pi-ai';
import { createRegistry } from '@earendil-works/pi-durable';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../../scripts/test-tmpdir.mjs';
import { generationTelemetryExtension } from '../../src/coordinator/runtime/generation-telemetry.js';
import { openCoordinatorHarness } from '../../src/coordinator/runtime/harness.js';
import { createCoordinatorModels } from '../../src/coordinator/runtime/models.js';
import {
  coordinatorToolsExtension,
  createConversationGate,
} from '../../src/coordinator/runtime/tools.js';
import { runCoordinatorTurn } from '../../src/coordinator/runtime/turn.js';
import {
  createVolatileContext,
  volatileContextExtension,
} from '../../src/coordinator/runtime/volatile.js';
import { chiefStep, fakeMachineApi } from './fake-machine-api.js';

const ctx = BACKGROUND_CONTEXT;
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) releaseTestTempDir(dir);
  }
});

function connectorDef(slug: string, name: string): RemoteToolDef {
  return {
    name: `connector_${slug}_${name}`,
    description: `Run ${name}`,
    parameters: { type: 'object', properties: { q: { type: 'string' } } },
  };
}

describe('coordinator prompt cache invariance gate', () => {
  test('keeps L0+L1+L2 warm across turn_state edits and 10m pause on anthropic-messages custom route', async () => {
    const dir = makeTestTempDir('cache-invariance-');
    dirs.push(dir);
    let clock = 10_000;
    let callIndex = 0;
    const faux = fauxProvider({
      api: 'anthropic-messages',
      provider: 'anthropic-ultra',
      models: [{ id: 'claude-opus-5-5', contextWindow: 1_000_000 }],
      tokensPerSecond: 1e9,
    });
    faux.setResponses([
      () => {
        callIndex += 1;
        const msg = fauxAssistantMessage('Turn 1 reply');
        msg.usage = {
          ...msg.usage,
          input: 2_500,
          cacheRead: 0,
          cacheWrite: 2_500,
          cacheWrite1h: 2_500,
        };
        return msg;
      },
      () => {
        callIndex += 1;
        const msg = fauxAssistantMessage('Turn 2 reply');
        msg.usage = {
          ...msg.usage,
          input: 120,
          cacheRead: 2_500,
          cacheWrite: 150,
        };
        return msg;
      },
      () => {
        callIndex += 1;
        const msg = fauxAssistantMessage('Turn 3 reply');
        msg.usage = {
          ...msg.usage,
          input: 140,
          cacheRead: 2_650,
          cacheWrite: 180,
        };
        return msg;
      },
    ]);

    const models = createCoordinatorModels([faux.provider]);
    const volatile = createVolatileContext({ now: () => clock });
    const api = fakeMachineApi();
    const gate = createConversationGate();
    const audits: PromptCacheAuditEntry[] = [];
    const registry = createRegistry();
    registry.install(
      coordinatorToolsExtension(api, gate, {
        connectorTools: [connectorDef('slack', 'post'), connectorDef('linear', 'list')],
        onDemandTools: [connectorDef('zendesk', 'search'), connectorDef('asana', 'tasks')],
      }),
    );
    registry.install(
      volatileContextExtension(volatile, {
        now: () => clock,
        modelApiFor: (providerId, modelId) => models.models.getModel(providerId, modelId)?.api,
      }),
    );
    registry.install(
      generationTelemetryExtension(
        async (conversationId) => ({
          threadId: 'chief-thread-1',
          stepId: await gate.stepFor(conversationId),
        }),
        { mark: () => {}, end: () => {} },
        { onCacheAudit: (entry) => audits.push(entry), now: () => clock },
      ),
    );
    const harness = await openCoordinatorHarness(join(dir, 'store.sqlite'), models.models, ctx, {
      registry,
    });

    try {
      const baseDeps = {
        harness,
        models,
        api,
        context: ctx,
        heartbeatMs: 1_000,
        now: () => clock,
        conversationGate: gate,
        volatile,
      };
      await runCoordinatorTurn(
        {
          ...baseDeps,
          volatileText: '<turn_state>\nnow=t1\nopen=1\n</turn_state>',
        },
        chiefStep('s1', 'first question', 'System base.', 'claude-opus-5-5', 'anthropic-ultra'),
      );

      clock += 30_000;
      await runCoordinatorTurn(
        {
          ...baseDeps,
          volatileText: '<turn_state>\nnow=t2\nopen=2\n</turn_state>',
        },
        chiefStep(
          's2',
          'second question',
          'Drifted system ignored while warm.',
          'claude-opus-5-5',
          'anthropic-ultra',
        ),
      );

      clock += 10 * 60_000;
      await runCoordinatorTurn(
        {
          ...baseDeps,
          volatileText: '<turn_state>\nnow=t3\nopen=3\n</turn_state>',
        },
        chiefStep(
          's3',
          'third question after ten minutes',
          'Drifted system still ignored on 1h route.',
          'claude-opus-5-5',
          'anthropic-ultra',
        ),
      );

      expect(callIndex).toBe(3);
      expect(audits.map((entry) => entry.reason)).toEqual(['FIRST_TURN', 'HIT', 'HIT']);
      expect(audits[1]?.changedLayers).toEqual([]);
      expect(audits[2]?.changedLayers).toEqual([]);
      expect(audits[1]?.hashes.l0System).toBe(audits[0]?.hashes.l0System);
      expect(audits[2]?.hashes.l0System).toBe(audits[0]?.hashes.l0System);
      expect(audits[1]?.hashes.l1Tools).toBe(audits[0]?.hashes.l1Tools);
      expect(audits[2]?.hashes.l1Tools).toBe(audits[0]?.hashes.l1Tools);
    } finally {
      await harness.close(ctx);
    }
  });

  test('produces identical L1 tool hashes regardless of connectorTools and onDemandTools input order', async () => {
    const dirA = makeTestTempDir('cache-order-a-');
    const dirB = makeTestTempDir('cache-order-b-');
    dirs.push(dirA, dirB);

    const runWithOrder = async (dir: string, reverse: boolean) => {
      const faux = fauxProvider({
        api: 'anthropic-messages',
        provider: 'anthropic-ultra',
        models: [{ id: 'claude-opus-5-5', contextWindow: 1_000_000 }],
        tokensPerSecond: 1e9,
      });
      faux.setResponses([(_context: { messages: Message[] }) => fauxAssistantMessage('ok')]);
      const models = createCoordinatorModels([faux.provider]);
      const api = fakeMachineApi();
      const gate = createConversationGate();
      const audits: PromptCacheAuditEntry[] = [];
      const connectors = [connectorDef('slack', 'post'), connectorDef('linear', 'list')];
      const onDemand = [connectorDef('zendesk', 'search'), connectorDef('asana', 'tasks')];
      const registry = createRegistry();
      registry.install(
        coordinatorToolsExtension(api, gate, {
          connectorTools: reverse ? [...connectors].reverse() : connectors,
          onDemandTools: reverse ? [...onDemand].reverse() : onDemand,
        }),
      );
      registry.install(
        generationTelemetryExtension(
          async (conversationId) => ({
            threadId: 'chief-thread-1',
            stepId: await gate.stepFor(conversationId),
          }),
          { mark: () => {}, end: () => {} },
          { onCacheAudit: (entry) => audits.push(entry) },
        ),
      );
      const harness = await openCoordinatorHarness(join(dir, 'store.sqlite'), models.models, ctx, {
        registry,
      });
      try {
        await runCoordinatorTurn(
          {
            harness,
            models,
            api,
            context: ctx,
            heartbeatMs: 1_000,
            now: () => 1_000,
            conversationGate: gate,
          },
          chiefStep('s1', 'check tools', 'Base system.', 'claude-opus-5-5', 'anthropic-ultra'),
        );
        return audits[0]!;
      } finally {
        await harness.close(ctx);
      }
    };

    const first = await runWithOrder(dirA, false);
    const second = await runWithOrder(dirB, true);
    expect(first.hashes.l1Tools).toBe(second.hashes.l1Tools);
    expect(first.hashes.l0System).toBe(second.hashes.l0System);
  });
});
