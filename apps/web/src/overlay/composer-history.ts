export interface HistoryCursor {
  index: number;
  saved: string;
}

export function mergeHistory(
  sent: readonly string[],
  stored: readonly string[],
  limit: number,
): string[] {
  const out: string[] = [];
  for (const text of [...sent, ...stored]) {
    if (text === '' || out.includes(text)) continue;
    out.push(text);
    if (out.length === limit) break;
  }
  return out;
}

export function stepHistory(
  entries: readonly string[],
  cursor: HistoryCursor | null,
  current: string,
  direction: 'older' | 'newer',
): { cursor: HistoryCursor | null; text: string } | null {
  if (direction === 'older') {
    const index = cursor === null ? 0 : cursor.index + 1;
    const text = entries[index];
    if (text === undefined) return null;
    return { cursor: { index, saved: cursor?.saved ?? current }, text };
  }
  if (cursor === null) return null;
  if (cursor.index === 0) return { cursor: null, text: cursor.saved };
  const index = cursor.index - 1;
  return { cursor: { index, saved: cursor.saved }, text: entries[index] ?? cursor.saved };
}

export function caretOnFirstLine(value: string, caret: number): boolean {
  return !value.slice(0, caret).includes('\n');
}

export function caretOnLastLine(value: string, caret: number): boolean {
  return !value.slice(caret).includes('\n');
}
