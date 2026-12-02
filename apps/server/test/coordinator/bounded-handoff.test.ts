import { CONTEXT_RESET_ROW_KIND } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  buildBoundedHandoff,
  HANDOFF_INSTRUCTIONS_CHARS,
  HANDOFF_MAX_CHARS,
  HANDOFF_OLDER_CHARS,
  HANDOFF_RECENT_CHARS,
  HANDOFF_STEPS_CHARS,
} from '../../src/coordinator/runtime/handoff.js';
import { seedMessages } from '../../src/coordinator/runtime/seed.js';
import { openMemoryDb } from '../../src/db/client.js';
import { chiefMessage, chiefThread } from '../../src/db/schema.js';
import {
  CHIEF_HISTORY_MAX_CHARS,
  chiefHistoryFor,
} from '../../src/services/chief-claim-history.js';

describe('bounded replacement handoff budgets', () => {
  test('enforces strict 32,000-character budget with reserved sections and head+tail on large latest messages', () => {
    const messages = [];
    for (let i = 0; i < 40; i += 1) {
      messages.push({
        id: `m-${i}`,
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        text: `Turn ${i}: detail-${i} ${'alpha '.repeat(220)} end-${i}`,
        createdAt: 1_000 + i,
      });
    }
    messages.push({
      id: 'latest-user',
      role: 'user' as const,
      text: `HEAD-USER-MARKER ${'u'.repeat(18_000)} TAIL-USER-MARKER`,
      createdAt: 2_000,
    });
    messages.push({
      id: 'latest-assistant',
      role: 'assistant' as const,
      text: `HEAD-ASSISTANT-MARKER ${'a'.repeat(18_000)} TAIL-ASSISTANT-MARKER`,
      createdAt: 2_001,
    });
    const steps = new Map<string, string>([
      ['m-39', 'tool run_builds {"todoIds":["t1"]}\nresult: exit 0'],
      ['latest-assistant', `tool bash {"cmd":"pnpm test"} -> ${'step-noise '.repeat(300)}`],
    ]);

    const built = buildBoundedHandoff({ messages, workSteps: steps });
    expect(built).not.toBeNull();
    const result = built!;
    expect(HANDOFF_MAX_CHARS).toBe(32_000);
    expect(HANDOFF_RECENT_CHARS).toBe(24_000);
    expect(HANDOFF_OLDER_CHARS).toBe(4_000);
    expect(HANDOFF_STEPS_CHARS).toBe(2_000);
    expect(HANDOFF_INSTRUCTIONS_CHARS).toBe(2_000);
    expect(result.packet.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(result.sectionChars.instructions).toBeLessThanOrEqual(HANDOFF_INSTRUCTIONS_CHARS);
    expect(result.sectionChars.steps).toBeLessThanOrEqual(HANDOFF_STEPS_CHARS);
    expect(result.sectionChars.older).toBeLessThanOrEqual(HANDOFF_OLDER_CHARS);
    expect(result.packet).toContain('HEAD-USER-MARKER');
    expect(result.packet).toContain('TAIL-USER-MARKER');
    expect(result.packet).toContain('HEAD-ASSISTANT-MARKER');
    expect(result.packet).toContain('TAIL-ASSISTANT-MARKER');
    expect(result.packet).toContain('search_history');
    expect(result.packet).toContain('read_history');
    expect(result.packet).toContain('captured work steps');
    expect(result.packet).toContain('run_builds');
  });

  test('respects context-reset boundaries by excluding pre-reset text and surfacing reset guidance', () => {
    const built = buildBoundedHandoff({
      messages: [
        {
          id: 'post-1',
          role: 'user',
          text: 'current post-reset question',
          createdAt: 200,
        },
      ],
      hasEarlierReset: true,
    });
    expect(built).not.toBeNull();
    expect(built!.packet).toContain('current post-reset question');
    expect(built!.packet).toContain('search_history');
    expect(built!.packet.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);

    const emptyPostReset = buildBoundedHandoff({ messages: [], hasEarlierReset: true });
    expect(emptyPostReset).not.toBeNull();
    expect(emptyPostReset!.packet).toContain('search_history');
  });

  test('seedMessages bounds oversized durable-store reseeds within 32,000 chars and stops at context-reset', () => {
    const rows = [
      {
        id: 'pre-1',
        role: 'user',
        content: JSON.stringify('secret pre-reset fact should stay out of reseed'),
        createdAt: 1,
      },
      {
        id: 'reset-1',
        role: 'system',
        content: JSON.stringify({ kind: CONTEXT_RESET_ROW_KIND, reason: 'new-chat' }),
        createdAt: 2,
      },
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `post-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: JSON.stringify(`HEAD-${i} ${'z'.repeat(2_500)} TAIL-${i}`),
        createdAt: 10 + i,
      })),
    ];

    const seeded = seedMessages(rows);
    const totalChars = seeded.reduce((sum, item) => sum + item.text.length, 0);
    expect(totalChars).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    const joined = seeded.map((item) => item.text).join('\n');
    expect(joined).not.toContain('secret pre-reset fact');
    expect(joined).toContain('TAIL-39');
  });

  test('chiefHistoryFor uses 32,000-char bounded handoff, includes captured work steps, and honors context reset', () => {
    const db = openMemoryDb();
    const base = 1_700_000_000_000;
    const threadId = 'thread-bh-1';
    db.insert(chiefThread)
      .values({
        id: threadId,
        chiefId: 'chief-bh-1',
        userId: 'user-bh-1',
        teamId: 'team-bh-1',
        title: 'bounded handoff',
        createdAt: base,
        updatedAt: base,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: base,
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();
    db.insert(chiefMessage)
      .values([
        {
          id: 'before-reset',
          threadId,
          role: 'user',
          content: 'old secret pre-reset discussion',
          createdAt: base,
        },
        {
          id: 'reset-marker',
          threadId,
          role: 'system',
          content: JSON.stringify({ kind: CONTEXT_RESET_ROW_KIND, reason: 'user-reset' }),
          createdAt: base + 1,
        },
        ...Array.from({ length: 30 }, (_, i) => ({
          id: `after-${i}`,
          threadId,
          role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          content: `post-reset turn ${i} ${'payload '.repeat(200)} end-${i}`,
          createdAt: base + 10 + i,
        })),
        {
          id: 'step-tool-1',
          threadId,
          role: 'assistant',
          content: {
            kind: 'toolcall',
            call: {
              id: 'tc-1',
              name: 'bash',
              arguments: { command: 'pnpm test' },
              result: 'exit 0: all checks passed',
              isError: false,
            },
          },
          createdAt: base + 45,
        },
      ])
      .run();

    const threadRow = db.query.chiefThread
      .findFirst({
        where: (t, { eq }) => eq(t.id, threadId),
      })
      .sync()!;
    const fakeStep = {
      id: 's-next',
      buildId: threadId,
      kind: 'chief' as const,
      status: 'pending' as const,
      createdAt: base + 100,
      ownerMessageIds: null,
    } as never;

    const history = chiefHistoryFor(db, threadRow, fakeStep);
    expect(CHIEF_HISTORY_MAX_CHARS).toBe(32_000);
    expect(history).not.toBeNull();
    expect(history!.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(history!).not.toContain('old secret pre-reset discussion');
    expect(history!).toContain('post-reset turn 29');
    expect(history!).toContain('bash');
    expect(history!).toContain('all checks passed');
  });
});
