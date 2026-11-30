import { describe, expect, it } from 'vitest';
import {
  applyPlainInput,
  createPlainHistory,
  plainDomText,
  plainValueOfDom,
  recordPlainEdit,
  redoPlain,
  undoPlain,
} from '../src/overlay/plain-text.js';

const at = (start: number, end = start) => ({ start, end });

describe('plain text edits', () => {
  it('types, breaks lines and deletes like a textarea', () => {
    expect(applyPlainInput('1. 你好', at(5), { type: 'insertLineBreak', data: null })).toEqual({
      value: '1. 你好\n',
      caret: 6,
    });
    expect(applyPlainInput('ab', at(1), { type: 'insertText', data: 'X' })).toEqual({
      value: 'aXb',
      caret: 2,
    });
    expect(applyPlainInput('abc', at(0, 2), { type: 'insertParagraph', data: null })).toEqual({
      value: '\nc',
      caret: 1,
    });
    expect(applyPlainInput('a😀', at(3), { type: 'deleteContentBackward', data: null })).toEqual({
      value: 'a',
      caret: 1,
    });
    expect(applyPlainInput('ab', at(0), { type: 'deleteContentForward', data: null })).toEqual({
      value: 'b',
      caret: 0,
    });
    expect(
      applyPlainInput('one two ', at(8), { type: 'deleteWordBackward', data: null }),
    ).toEqual({ value: 'one ', caret: 4 });
    expect(
      applyPlainInput('a\nline two', at(10), { type: 'deleteSoftLineBackward', data: null }),
    ).toEqual({ value: 'a\n', caret: 2 });
    expect(applyPlainInput('ab', at(0), { type: 'deleteContentBackward', data: null })).toBeNull();
    expect(applyPlainInput('ab', at(1), { type: 'formatBold', data: null })).toBeNull();
  });

  it('pastes, drops and autocorrects as plain text with newlines kept', () => {
    expect(
      applyPlainInput('ab', at(1), { type: 'insertFromPaste', data: 'x\r\ny\rz' }),
    ).toEqual({ value: 'ax\ny\nzb', caret: 6 });
    expect(
      applyPlainInput('teh cat', at(0, 3), { type: 'insertReplacementText', data: 'the' }),
    ).toEqual({ value: 'the cat', caret: 3 });
  });

  it('keeps one placeholder newline in the DOM for a trailing line break, never in the draft', () => {
    for (const value of ['', 'ab', 'ab\n', 'ab\n\n', '\n']) {
      expect(plainValueOfDom(plainDomText(value))).toBe(value);
    }
    expect(plainDomText('1. 你好\n')).toBe('1. 你好\n\n');
    expect(plainValueOfDom('ab\n\n')).toBe('ab\n');
  });
});

describe('plain text history', () => {
  it('undoes a typed run in one step and redoes it', () => {
    const history = createPlainHistory();
    recordPlainEdit(history, { value: '', caret: 0 }, 'type', 0);
    recordPlainEdit(history, { value: 'a', caret: 1 }, 'type', 100);
    recordPlainEdit(history, { value: 'ab', caret: 2 }, 'other', 200);
    const afterList = { value: 'ab\n2. ', caret: 6 };
    const undone = undoPlain(history, afterList);
    expect(undone).toEqual({ value: 'ab', caret: 2 });
    expect(undoPlain(history, undone as { value: string; caret: number })).toEqual({
      value: '',
      caret: 0,
    });
    expect(undoPlain(history, { value: '', caret: 0 })).toBeNull();
    expect(redoPlain(history, { value: '', caret: 0 })).toEqual({ value: 'ab', caret: 2 });
    expect(redoPlain(history, { value: 'ab', caret: 2 })).toEqual(afterList);
  });

  it('starts a new undo step after a pause in typing', () => {
    const history = createPlainHistory();
    recordPlainEdit(history, { value: '', caret: 0 }, 'type', 0);
    recordPlainEdit(history, { value: 'a', caret: 1 }, 'type', 5000);
    expect(undoPlain(history, { value: 'ab', caret: 2 })).toEqual({ value: 'a', caret: 1 });
  });
});
