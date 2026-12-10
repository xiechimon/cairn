import { describe, expect, test } from 'vitest';
import {
  DEFAULT_COORDINATOR_REANCHOR_NOTE,
  PromptReanchorTracker,
  splitCoordinatorPrompt,
} from '../src/coordinator/prompt-split.js';
import { COORDINATOR_PROTOCOL_PROMPT } from '../src/services/oar-coordinator-supervisor.js';

describe('coordinator prompt-split & 8-turn re-anchor', () => {
  test('splitCoordinatorPrompt keeps stablePrefix byte-identical and separates volatileTail', () => {
    const t1 = splitCoordinatorPrompt({
      stablePrefix: COORDINATOR_PROTOCOL_PROMPT,
      volatileTail: DEFAULT_COORDINATOR_REANCHOR_NOTE,
    });
    const t2 = splitCoordinatorPrompt({
      stablePrefix: COORDINATOR_PROTOCOL_PROMPT,
      volatileTail: null,
    });

    expect(t1.appendSystemPrompt).toBe(COORDINATOR_PROTOCOL_PROMPT);
    expect(t2.appendSystemPrompt).toBe(COORDINATOR_PROTOCOL_PROMPT);
    expect(t1.appendSystemPrompt).toBe(t2.appendSystemPrompt);
    expect(t1.turnContextPrefix).toBe(DEFAULT_COORDINATOR_REANCHOR_NOTE);
    expect(t2.turnContextPrefix).toBeNull();
  });

  test('splitCoordinatorPrompt rejects volatile timestamps in stablePrefix', () => {
    expect(() =>
      splitCoordinatorPrompt({
        stablePrefix: 'Prefix with Date.now() leaked',
      }),
    ).toThrow(/Date\.now/);

    expect(() =>
      splitCoordinatorPrompt({
        stablePrefix: 'Prefix with 2026-12-09T15:51:54Z timestamp',
      }),
    ).toThrow(/ISO-8601/);
  });

  test('PromptReanchorTracker follows 8-turn F........F.. cadence per thread', () => {
    const tracker = new PromptReanchorTracker();
    const pattern: Array<'F' | '.'> = [];
    for (let i = 1; i <= 18; i += 1) {
      const note = tracker.next('thread-a', 1);
      pattern.push(note === null ? '.' : 'F');
    }
    expect(pattern.join('')).toBe('F.......F.......F.');
    expect(tracker.next('thread-b', 1)).toBe(DEFAULT_COORDINATOR_REANCHOR_NOTE);
    expect(tracker.next('thread-b', 1)).toBeNull();
  });

  test('PromptReanchorTracker re-anchors immediately on reset(threadId) and epoch change', () => {
    const tracker = new PromptReanchorTracker();
    expect(tracker.next('thread-a', 1)).toBe(DEFAULT_COORDINATOR_REANCHOR_NOTE);
    expect(tracker.next('thread-a', 1)).toBeNull();
    expect(tracker.next('thread-a', 1)).toBeNull();

    tracker.reset('thread-a');
    expect(tracker.peekTurn('thread-a')).toBe(0);
    expect(tracker.next('thread-a', 1)).toBe(DEFAULT_COORDINATOR_REANCHOR_NOTE);
    expect(tracker.next('thread-a', 1)).toBeNull();

    // Epoch bump (e.g. session compaction / fresh native session) re-anchors immediately.
    expect(tracker.next('thread-a', 2)).toBe(DEFAULT_COORDINATOR_REANCHOR_NOTE);
    expect(tracker.next('thread-a', 2)).toBeNull();
  });

  test('COORDINATOR_PROTOCOL_PROMPT enforces zero-preamble concise prose under 800 chars', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT.length).toBeLessThan(800);
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('skill://genui/SKILL.md');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('dispatch_task');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('cairn.sendPrompt');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('zero preamble');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('好的，我来帮你');
  });
});
