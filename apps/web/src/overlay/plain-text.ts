export interface PlainSnapshot {
  value: string;
  caret: number;
}

export interface PlainInput {
  type: string;
  data: string | null;
}

export type PlainEditKind = 'type' | 'other';

export function plainDomText(value: string): string {
  return value.endsWith('\n') ? `${value}\n` : value;
}

export function plainValueOfDom(text: string): string {
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

export function readPlainValue(field: Element): string {
  const text = field.textContent ?? '';
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function previousCodePoint(value: string, at: number): number {
  if (at <= 0) return 0;
  const low = value.charCodeAt(at - 1);
  const high = value.charCodeAt(at - 2);
  const pair = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
  return at - (pair ? 2 : 1);
}

function nextCodePoint(value: string, at: number): number {
  if (at >= value.length) return value.length;
  const high = value.charCodeAt(at);
  const low = value.charCodeAt(at + 1);
  const pair = high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
  return at + (pair ? 2 : 1);
}

function wordStartBefore(value: string, at: number): number {
  const head = value.slice(0, at);
  const match = /(?:\w+|[^\w\s]+)?\s*$/u.exec(head);
  const cut = match?.[0].length ?? 0;
  return at - (cut === 0 ? at - previousCodePoint(value, at) : cut);
}

function wordEndAfter(value: string, at: number): number {
  const tail = value.slice(at);
  const match = /^\s*(?:\w+|[^\w\s]+)?/u.exec(tail);
  const cut = match?.[0].length ?? 0;
  return at + (cut === 0 ? nextCodePoint(value, at) - at : cut);
}

function lineStartBefore(value: string, at: number): number {
  const start = value.lastIndexOf('\n', at - 1) + 1;
  return start === at ? previousCodePoint(value, at) : start;
}

function lineEndAfter(value: string, at: number): number {
  const newline = value.indexOf('\n', at);
  const end = newline === -1 ? value.length : newline;
  return end === at ? nextCodePoint(value, at) : end;
}

function collapsedDeleteRange(type: string, value: string, at: number): [number, number] | null {
  switch (type) {
    case 'deleteContentBackward':
      return [previousCodePoint(value, at), at];
    case 'deleteContentForward':
    case 'deleteContent':
      return [at, nextCodePoint(value, at)];
    case 'deleteWordBackward':
      return [wordStartBefore(value, at), at];
    case 'deleteWordForward':
      return [at, wordEndAfter(value, at)];
    case 'deleteSoftLineBackward':
    case 'deleteHardLineBackward':
      return [lineStartBefore(value, at), at];
    case 'deleteSoftLineForward':
    case 'deleteHardLineForward':
      return [at, lineEndAfter(value, at)];
    case 'deleteEntireSoftLine':
      return [value.lastIndexOf('\n', at - 1) + 1, lineEndAfter(value, at)];
    default:
      return null;
  }
}

export function applyPlainInput(
  value: string,
  selection: { start: number; end: number },
  input: PlainInput,
): PlainSnapshot | null {
  const start = Math.max(0, Math.min(selection.start, selection.end, value.length));
  const end = Math.min(value.length, Math.max(selection.start, selection.end));
  const replace = (from: number, to: number, text: string): PlainSnapshot => ({
    value: value.slice(0, from) + text + value.slice(to),
    caret: from + text.length,
  });
  switch (input.type) {
    case 'insertText':
    case 'insertReplacementText':
    case 'insertFromPaste':
    case 'insertFromPasteAsQuotation':
    case 'insertFromDrop':
    case 'insertFromYank':
    case 'insertTranspose':
      return replace(start, end, normalizeNewlines(input.data ?? ''));
    case 'insertLineBreak':
    case 'insertParagraph':
      return replace(start, end, '\n');
  }
  if (!input.type.startsWith('delete')) return null;
  if (start < end) return replace(start, end, '');
  const range = collapsedDeleteRange(input.type, value, start);
  if (range === null || range[0] === range[1]) return null;
  return replace(range[0], range[1], '');
}

export function plainEditKind(type: string): PlainEditKind {
  return type === 'insertText' || type === 'insertCompositionText' ? 'type' : 'other';
}

const COALESCE_MS = 1000;

export interface PlainHistory {
  past: PlainSnapshot[];
  future: PlainSnapshot[];
  lastKind: PlainEditKind | null;
  lastAt: number;
}

export function createPlainHistory(): PlainHistory {
  return { past: [], future: [], lastKind: null, lastAt: 0 };
}

export function recordPlainEdit(
  history: PlainHistory,
  before: PlainSnapshot,
  kind: PlainEditKind,
  now: number,
): void {
  const coalesce =
    kind === 'type' &&
    history.lastKind === 'type' &&
    now - history.lastAt < COALESCE_MS &&
    history.past.length > 0;
  if (!coalesce) history.past.push(before);
  history.future = [];
  history.lastKind = kind;
  history.lastAt = now;
}

export function resetPlainHistory(history: PlainHistory): void {
  history.past = [];
  history.future = [];
  history.lastKind = null;
  history.lastAt = 0;
}

export function followExternalValue(
  history: PlainHistory,
  before: PlainSnapshot | null,
  now: number,
): void {
  if (before === null) resetPlainHistory(history);
  else recordPlainEdit(history, before, 'other', now);
}

export function undoPlain(history: PlainHistory, current: PlainSnapshot): PlainSnapshot | null {
  const previous = history.past.pop();
  if (previous === undefined) return null;
  history.future.push(current);
  history.lastKind = null;
  return previous;
}

export function redoPlain(history: PlainHistory, current: PlainSnapshot): PlainSnapshot | null {
  const next = history.future.pop();
  if (next === undefined) return null;
  history.past.push(current);
  history.lastKind = null;
  return next;
}
