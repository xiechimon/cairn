import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';

const SRC = join(import.meta.dirname, '../src');
const FIELD_TAG = /<(?:Input|Textarea|input|textarea|[A-Z]\w*\.Input)$/;
const NO_START_PADDING = /(?:^|\s)(?:p-0|px-0|ps-0|pl-0)(?:\s|$)/;
const START_PADDING = /(?:^|\s)(?:p|px|ps|pl)-(?!0(?:\s|$))\S+/;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'vendor-open-design' ? [] : files(path);
    return entry.name.endsWith('.tsx') ? [path] : [];
  });
}

function fieldClasses(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\}|\{(\w*INPUT_CLS)\})/g)) {
    const before = source.slice(0, match.index);
    const tag = before.slice(before.lastIndexOf('<')).match(/^<[\w.]+/)?.[0];
    if (tag === undefined || !FIELD_TAG.test(tag)) continue;
    const named = match[3];
    const value = named === undefined
      ? (match[1] ?? match[2] ?? '')
      : (source.match(new RegExp(`const ${named} =\\s*'([^']*)'`))?.[1] ?? '');
    found.push(value);
  }
  return found;
}

describe('text field caret room', () => {
  test('a borderless text field keeps start padding, so its caret is not clipped at the edge', () => {
    const clipped = files(SRC).flatMap((path) =>
      fieldClasses(readFileSync(path, 'utf8'))
        .filter((cls) => NO_START_PADDING.test(cls) && !START_PADDING.test(cls) && !/(?:^|\s)opacity-0(?:\s|$)/.test(cls))
        .map(() => relative(SRC, path)),
    );
    expect(clipped).toEqual([]);
  });
});
