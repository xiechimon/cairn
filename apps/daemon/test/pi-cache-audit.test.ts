import type { PromptCacheAuditEntry } from '@cairn/shared/prompt-cache-audit';
import { describe, expect, test } from 'vitest';
import { createPiColdSlimExtension } from '../src/backend/pi.js';

function harnessHandlers(ext: ReturnType<typeof createPiColdSlimExtension>) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  (ext as unknown as { factory: (pi: unknown) => void }).factory({
    on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(event, fn);
      return () => handlers.delete(event);
    },
  } as never);
  return handlers;
}

describe('worker pi cold-slim cache TTL and per-turn audit', () => {
  test('preserves 1h warm prefix past 5 minutes on anthropic-messages custom routes and emits cache audit', () => {
    let clock = 1_000;
    const audits: PromptCacheAuditEntry[] = [];
    const ext = createPiColdSlimExtension({
      now: () => clock,
      conversationId: 'worker-step-1',
      onCacheAudit: (entry) => audits.push(entry),
    });
    const handlers = harnessHandlers(ext);
    const model = {
      provider: 'anthropic-ultra',
      id: 'claude-opus-5-5',
      api: 'anthropic-messages',
    };
    const bigToolOutput = 'x'.repeat(2_000);
    const baseMessages = [
      { role: 'user', content: 'run step', timestamp: 1_000 },
      { role: 'toolResult', toolName: 'bash', content: bigToolOutput, timestamp: 1_100 },
      { role: 'user', content: 'next 1', timestamp: 1_200 },
      { role: 'toolResult', toolName: 'bash', content: 'recent 1', timestamp: 1_300 },
      { role: 'toolResult', toolName: 'bash', content: 'recent 2', timestamp: 1_400 },
      { role: 'toolResult', toolName: 'bash', content: 'recent 3', timestamp: 1_500 },
    ];

    const turn1Ctx = handlers.get('context')!(
      { type: 'context', messages: baseMessages },
      { model },
    ) as { messages: Array<{ content: unknown }> };
    expect(JSON.stringify(turn1Ctx.messages[1]?.content)).toContain('shortened from');
    handlers.get('context_with_system')!(
      {
        type: 'context_with_system',
        messages: [
          {
            role: 'system',
            content: 'Worker instructions',
            toolsAdded: [{ name: 'bash', description: 'Run bash', parameters: {} }],
            timestamp: 1,
          },
          ...turn1Ctx.messages,
        ],
      },
      { model },
    );
    handlers.get('message_end')!(
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'turn 1' }],
          api: 'anthropic-messages',
          provider: 'anthropic-ultra',
          model: 'claude-opus-5-5',
          usage: {
            input: 2_000,
            output: 50,
            cacheRead: 0,
            cacheWrite: 2_000,
            cacheWrite1h: 2_000,
            totalTokens: 2_050,
          },
          stopReason: 'stop',
          timestamp: clock,
        },
      },
      { model },
    );

    clock += 10 * 60_000;
    const turn2Messages = [
      ...baseMessages,
      { role: 'assistant', content: [{ type: 'text', text: 'turn 1' }], timestamp: clock - 10 },
      { role: 'user', content: 'follow up', timestamp: clock },
    ];
    const turn2Ctx = handlers.get('context')!(
      { type: 'context', messages: turn2Messages },
      { model },
    ) as { messages: Array<{ content: unknown }> };
    expect(turn2Ctx.messages.slice(0, baseMessages.length)).toEqual(turn1Ctx.messages);
    handlers.get('context_with_system')!(
      {
        type: 'context_with_system',
        messages: [
          {
            role: 'system',
            content: 'Worker instructions',
            toolsAdded: [{ name: 'bash', description: 'Run bash', parameters: {} }],
            timestamp: 1,
          },
          ...turn2Ctx.messages,
        ],
      },
      { model },
    );
    handlers.get('message_end')!(
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'turn 2' }],
          api: 'anthropic-messages',
          provider: 'anthropic-ultra',
          model: 'claude-opus-5-5',
          usage: {
            input: 100,
            output: 40,
            cacheRead: 2_000,
            cacheWrite: 150,
            totalTokens: 2_190,
          },
          stopReason: 'stop',
          timestamp: clock,
        },
      },
      { model },
    );

    clock += 65 * 60_000;
    const turn3Messages = [
      ...turn2Messages,
      { role: 'toolResult', toolName: 'bash', content: bigToolOutput, timestamp: clock - 5 },
      { role: 'user', content: 'after 1h expiry', timestamp: clock },
    ];
    const turn3Ctx = handlers.get('context')!(
      { type: 'context', messages: turn3Messages },
      { model },
    ) as { messages: unknown[] };
    handlers.get('context_with_system')!(
      {
        type: 'context_with_system',
        messages: [
          {
            role: 'system',
            content: 'Worker instructions',
            toolsAdded: [{ name: 'bash', description: 'Run bash', parameters: {} }],
            timestamp: 1,
          },
          ...turn3Ctx.messages,
        ],
      },
      { model },
    );
    handlers.get('message_end')!(
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'turn 3' }],
          api: 'anthropic-messages',
          provider: 'anthropic-ultra',
          model: 'claude-opus-5-5',
          usage: {
            input: 2_200,
            output: 30,
            cacheRead: 0,
            cacheWrite: 2_200,
            totalTokens: 2_230,
          },
          stopReason: 'stop',
          timestamp: clock,
        },
      },
      { model },
    );

    expect(audits.map((entry) => entry.reason)).toEqual(['FIRST_TURN', 'HIT', 'TTL_EXPIRED']);
    expect(audits[1]?.changedLayers).toEqual([]);
    expect(audits[2]?.changedLayers).toEqual([]);
    expect(audits[2]?.idleMs).toBe(65 * 60_000);
  });
});
