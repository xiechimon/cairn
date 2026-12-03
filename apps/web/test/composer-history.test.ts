import { describe, expect, it } from 'vitest';
import {
  caretOnFirstLine,
  caretOnLastLine,
  type HistoryCursor,
  mergeHistory,
  stepHistory,
} from '../src/overlay/composer-history.js';

const ENTRIES = ['newest', 'middle', 'oldest'];

function walk(cursor: HistoryCursor | null, current: string, direction: 'older' | 'newer') {
  const step = stepHistory(ENTRIES, cursor, current, direction);
  if (step === null) throw new Error(`no ${direction} step`);
  return step;
}

describe('composer history', () => {
  it('↑ walks from the newest to the oldest and stops there; ↓ walks back and ends on the draft it left', () => {
    const one = walk(null, 'half typed', 'older');
    expect(one.text).toBe('newest');
    const two = walk(one.cursor, one.text, 'older');
    const three = walk(two.cursor, two.text, 'older');
    expect([two.text, three.text]).toEqual(['middle', 'oldest']);
    expect(stepHistory(ENTRIES, three.cursor, three.text, 'older')).toBeNull();
    const back = walk(walk(three.cursor, three.text, 'newer').cursor, 'middle', 'newer');
    expect(back.text).toBe('newest');
    const home = walk(back.cursor, back.text, 'newer');
    expect(home).toEqual({ cursor: null, text: 'half typed' });
    expect(stepHistory(ENTRIES, null, 'half typed', 'newer')).toBeNull();
  });

  it('an empty history has nothing to recall', () => {
    expect(stepHistory([], null, '', 'older')).toBeNull();
  });

  it('what I just sent comes first, each text once, capped at the limit', () => {
    expect(mergeHistory(['b', 'new'], ['new', 'a', 'b', '', 'c'], 4)).toEqual(['b', 'new', 'a', 'c']);
    expect(mergeHistory([], ['1', '2', '3'], 2)).toEqual(['1', '2']);
  });

  it('↑ only leaves a multi-line draft from its first line, ↓ only from its last', () => {
    expect(caretOnFirstLine('one\ntwo', 2)).toBe(true);
    expect(caretOnFirstLine('one\ntwo', 5)).toBe(false);
    expect(caretOnLastLine('one\ntwo', 5)).toBe(true);
    expect(caretOnLastLine('one\ntwo', 2)).toBe(false);
  });
});
