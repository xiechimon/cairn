import { describe, expect, test } from 'vitest';
import type { TodoGlance } from '../detail/segments.js';
import type { ChiefStreamItem } from '../fixtures/records.js';
import { placeReportCards, todoGlanceOf } from './chief-task-refs.js';
import type { GroupedRow } from './thread-activity.js';

function robot(id: string, report?: { todoId: string; buildId: string }): ChiefStreamItem {
  return {
    kind: 'robot',
    id,
    seconds: '',
    ...(report !== undefined ? { report } : {}),
  };
}

function reportGlance(buildId: string): TodoGlance {
  return todoGlanceOf({ phase: 'done', title: 'research', output: 'info', latestBuildId: buildId });
}

function rowsOf(items: readonly ChiefStreamItem[]): GroupedRow[] {
  return items.map((item, i) => ({ item, i }));
}

describe('placeReportCards keeps inline TaskCards anchored', () => {
  test('a completion report does not move an already-anchored TaskCard off its dispatching message', () => {
    const dispatch = robot('dispatch');
    const completion = robot('completion', { todoId: 'task', buildId: 'b-done' });
    const rows = rowsOf([dispatch, completion]);
    const startedBy = new Map([[dispatch, ['task']]]);
    const glances = new Map([['task', reportGlance('b-done')]]);

    const placed = placeReportCards(rows, startedBy, glances, new Set());

    expect(placed.get(dispatch)).toEqual(['task']);
    expect(placed.has(completion)).toBe(false);
  });

  test('an anchored TaskCard stays put even when several later reports carry the same todoId', () => {
    const dispatch = robot('dispatch');
    const midReport = robot('mid-report', { todoId: 'task', buildId: 'b-old' });
    const finalReport = robot('final-report', { todoId: 'task', buildId: 'b-done' });
    const rows = rowsOf([dispatch, midReport, finalReport]);
    const startedBy = new Map([[dispatch, ['task']]]);
    const glances = new Map([['task', reportGlance('b-done')]]);

    const placed = placeReportCards(rows, startedBy, glances, new Set());

    expect(placed.get(dispatch)).toEqual(['task']);
    expect(placed.has(midReport)).toBe(false);
    expect(placed.has(finalReport)).toBe(false);
  });

  test('a report still places a card when no earlier message anchored the todoId', () => {
    const notice = robot('notice', { todoId: 'unanchored', buildId: 'b-1' });
    const rows = rowsOf([notice]);

    const placed = placeReportCards(
      rows,
      new Map(),
      new Map([['unanchored', reportGlance('b-1')]]),
      new Set(),
    );

    expect(placed.get(notice)).toEqual(['unanchored']);
  });

  test('anchored and unanchored todoIds on the same conversation do not interfere', () => {
    const dispatch = robot('dispatch');
    const completion = robot('completion', { todoId: 'anchored', buildId: 'b-1' });
    const standalone = robot('standalone', { todoId: 'fresh', buildId: 'b-2' });
    const rows = rowsOf([dispatch, completion, standalone]);
    const startedBy = new Map([[dispatch, ['anchored']]]);
    const glances = new Map([
      ['anchored', reportGlance('b-1')],
      ['fresh', reportGlance('b-2')],
    ]);

    const placed = placeReportCards(rows, startedBy, glances, new Set());

    expect(placed.get(dispatch)).toEqual(['anchored']);
    expect(placed.has(completion)).toBe(false);
    expect(placed.get(standalone)).toEqual(['fresh']);
  });
});
