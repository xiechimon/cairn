import { describe, expect, test } from 'vitest';
import {
  appendSystemReminder,
  COORDINATOR_FIRST_SILENCE_ELAPSED_MS,
  COORDINATOR_FIRST_SILENCE_TOOL_THRESHOLD,
  COORDINATOR_REMINDER_INTERJECTION,
  COORDINATOR_REMINDER_SILENCE,
  COORDINATOR_SILENCE_ELAPSED_MS,
  COORDINATOR_SILENCE_TOOL_THRESHOLD,
  extractSystemReminder,
  stripSystemReminder,
  toolResultText,
  toolResultValue,
} from '../src/index.js';

describe('coordinator responsiveness helpers and tool-result reminder stripping', () => {
  test('exports expected silence and interjection thresholds and text', () => {
    expect(COORDINATOR_FIRST_SILENCE_TOOL_THRESHOLD).toBe(2);
    expect(COORDINATOR_FIRST_SILENCE_ELAPSED_MS).toBe(6_000);
    expect(COORDINATOR_SILENCE_TOOL_THRESHOLD).toBe(4);
    expect(COORDINATOR_SILENCE_ELAPSED_MS).toBe(12_000);
    expect(COORDINATOR_REMINDER_SILENCE).toContain('<system_reminder>');
    expect(COORDINATOR_REMINDER_INTERJECTION).toContain('<system_reminder>');
  });

  test('appendSystemReminder, extractSystemReminder, and stripSystemReminder preserve raw JSON bodies', () => {
    const raw = JSON.stringify({ todoId: 't1', seqNum: 42, title: 'Ship it' });
    const withReminder = appendSystemReminder(raw, COORDINATOR_REMINDER_SILENCE);
    expect(extractSystemReminder(withReminder)).toEqual({
      body: raw,
      reminder: COORDINATOR_REMINDER_SILENCE,
    });
    expect(stripSystemReminder(withReminder)).toBe(raw);
    expect(stripSystemReminder('user <system_reminder>literal text</system_reminder> reply')).toBe(
      'user <system_reminder>literal text</system_reminder> reply',
    );
  });

  test('toolResultText and toolResultValue strip trailing system reminders for JSON arrays and objects', () => {
    const jsonObj = JSON.stringify({ kind: 'chart', data: [1, 2] });
    const wrappedObj = appendSystemReminder(jsonObj, COORDINATOR_REMINDER_SILENCE);
    expect(toolResultText(wrappedObj)).toBe(jsonObj);
    expect(toolResultValue(wrappedObj)).toEqual({ kind: 'chart', data: [1, 2] });

    const jsonArr = JSON.stringify([{ id: 'p1', name: 'cairn' }]);
    const wrappedArr = [
      { type: 'text', text: jsonArr },
      { type: 'text', text: COORDINATOR_REMINDER_SILENCE },
    ];
    expect(toolResultText(wrappedArr)).toBe(jsonArr);
    expect(toolResultValue(wrappedArr)).toEqual([{ id: 'p1', name: 'cairn' }]);
    expect(toolResultText(COORDINATOR_REMINDER_SILENCE)).toBeNull();
  });
});
