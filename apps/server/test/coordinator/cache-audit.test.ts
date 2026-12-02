import type { PromptCacheAuditEntry } from '@cairn/shared/prompt-cache-audit';
import { createPromptCacheAuditLog } from '@cairn/shared/prompt-cache-audit';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AssistantMessage, Message, Usage } from '@earendil-works/pi-ai';
import type { ConversationId, TaskId } from '@earendil-works/pi-durable';
import { afterEach, describe, expect, test } from 'vitest';
import { generationTelemetryExtension } from '../../src/coordinator/runtime/generation-telemetry.js';
import { buildCoordinatorDiagnostics } from '../../src/services/coordinator-diagnostics.js';
import { bootServer, type TestServer } from '../helpers.js';

let server: TestServer | null = null;

afterEach(() => {
  server?.dispose();
  server = null;
});

function makeUsage(input: number, cacheRead: number, cacheWrite: number): Usage {
  return {
    input,
    output: 100,
    cacheRead,
    cacheWrite,
    totalTokens: input + 100 + cacheRead + cacheWrite,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

function makeResponse(usage: Usage): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    usage,
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

function makeHookApi(
  taskId: string,
  conversationId: string,
  thinkingLevel: 'low' | 'high' = 'low',
) {
  return {
    taskId: taskId as unknown as TaskId,
    conversationId: conversationId as unknown as ConversationId,
    snapshot: async () => ({
      model: { provider: 'anthropic', modelId: 'claude-sonnet-5-5' },
      thinkingLevel,
    }),
  };
}

describe('coordinator cache audit telemetry and diagnostics', () => {
  test('classifies multi-turn HIT, SYSTEM_DRIFT, and TOOLS_DRIFT through generationTelemetryExtension', async () => {
    const events: PromptCacheAuditEntry[] = [];
    let clock = 10_000;
    const ext = generationTelemetryExtension(
      async () => ({ threadId: 'thread-main', stepId: 'step-1' }),
      { mark: () => {}, end: () => {} },
      { onCacheAudit: (entry) => events.push(entry), now: () => clock },
    );
    const generationHooks = (
      ext as unknown as {
        hooks: Array<{
          handlers: {
            beforeRequest: (
              req: { messages: readonly Message[] },
              api: ReturnType<typeof makeHookApi>,
              context: typeof BACKGROUND_CONTEXT,
            ) => Promise<void>;
            afterResponse: (
              msg: AssistantMessage,
              api: ReturnType<typeof makeHookApi>,
              context: typeof BACKGROUND_CONTEXT,
            ) => Promise<void>;
          };
        }>;
      }
    ).hooks[0]!.handlers;

    const toolTodos = {
      name: 'todos',
      description: 'Read tasks',
      parameters: { type: 'object', properties: { status: { type: 'string' } } },
    };
    const msg1: Message[] = [
      {
        role: 'system',
        content: 'Stable instructions',
        toolsAdded: [toolTodos as never],
        timestamp: 1,
      },
      { role: 'user', content: 'hello', timestamp: 2 },
    ];
    await generationHooks.beforeRequest(
      { messages: msg1 },
      makeHookApi('task-1', 'conv-1'),
      BACKGROUND_CONTEXT,
    );
    await generationHooks.afterResponse(
      makeResponse(makeUsage(2_000, 0, 2_000)),
      makeHookApi('task-1', 'conv-1'),
      BACKGROUND_CONTEXT,
    );

    clock += 20_000;
    const msg2: Message[] = [...msg1, { role: 'user', content: 'follow up', timestamp: 3 }];
    await generationHooks.beforeRequest(
      { messages: msg2 },
      makeHookApi('task-2', 'conv-1'),
      BACKGROUND_CONTEXT,
    );
    await generationHooks.afterResponse(
      makeResponse(makeUsage(120, 2_000, 150)),
      makeHookApi('task-2', 'conv-1'),
      BACKGROUND_CONTEXT,
    );

    clock += 20_000;
    const msg3SystemDrift: Message[] = [
      {
        role: 'system',
        content: 'Changed instructions',
        toolsAdded: [toolTodos as never],
        timestamp: 1,
      },
      { role: 'user', content: 'hello', timestamp: 2 },
      { role: 'user', content: 'follow up', timestamp: 3 },
      { role: 'user', content: 'third', timestamp: 4 },
    ];
    await generationHooks.beforeRequest(
      { messages: msg3SystemDrift },
      makeHookApi('task-3', 'conv-1'),
      BACKGROUND_CONTEXT,
    );
    await generationHooks.afterResponse(
      makeResponse(makeUsage(2_300, 0, 2_300)),
      makeHookApi('task-3', 'conv-1'),
      BACKGROUND_CONTEXT,
    );

    clock += 20_000;
    const msg4ToolsDrift: Message[] = [
      {
        role: 'system',
        content: 'Changed instructions',
        toolsAdded: [
          toolTodos as never,
          { name: 'projects', description: 'List', parameters: {} } as never,
        ],
        timestamp: 1,
      },
      { role: 'user', content: 'hello', timestamp: 2 },
      { role: 'user', content: 'follow up', timestamp: 3 },
      { role: 'user', content: 'third', timestamp: 4 },
      { role: 'user', content: 'fourth', timestamp: 5 },
    ];
    await generationHooks.beforeRequest(
      { messages: msg4ToolsDrift },
      makeHookApi('task-4', 'conv-1'),
      BACKGROUND_CONTEXT,
    );
    await generationHooks.afterResponse(
      makeResponse(makeUsage(2_500, 0, 2_500)),
      makeHookApi('task-4', 'conv-1'),
      BACKGROUND_CONTEXT,
    );

    expect(events.map((e) => e.reason)).toEqual([
      'FIRST_TURN',
      'HIT',
      'SYSTEM_DRIFT',
      'TOOLS_DRIFT',
    ]);
    expect(events[1]?.hitRate).toBeCloseTo(2000 / 2270, 4);
    expect(events[2]?.changedLayers).toEqual(['l0_system']);
    expect(events[3]?.changedLayers).toEqual(['l1_tools']);
  });

  test('exposes cacheAudit summary and recent entries on buildCoordinatorDiagnostics', () => {
    const s = bootServer();
    server = s;
    const log = createPromptCacheAuditLog(10);
    log.record({
      at: 50_000,
      scope: 'coordinator',
      conversationId: 'conv-diag',
      threadId: 'chief-diag',
      stepId: 'step-diag',
      modelKey: 'anthropic/claude-opus-5-5',
      reason: 'HIT',
      changedLayers: [],
      expectedWarm: true,
      unexpectedMiss: false,
      idleMs: 12_000,
      ttlMs: 3_600_000,
      hitRate: 0.92,
      input: 200,
      cacheRead: 2_300,
      cacheWrite: 0,
      hashes: { l0System: 'aaaa', l1Tools: 'bbbb', l2Prefix: 'cccc' },
    });

    const diagnostics = buildCoordinatorDiagnostics(
      {
        db: s.db,
        machineHub: s.machineHub,
        user: s.user,
        cacheAuditSnapshot: (threadId) => log.snapshot(threadId),
      },
      s.team.id,
    );
    expect(diagnostics.cacheAudit.summary.totalTurns).toBe(1);
    expect(diagnostics.cacheAudit.summary.hitTurns).toBe(1);
    expect(diagnostics.cacheAudit.summary.avgHitRate).toBe(0.92);
    expect(diagnostics.cacheAudit.recent[0]?.reason).toBe('HIT');
  });
});
