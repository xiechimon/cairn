import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const RUN_TRACE_PATH = resolve(import.meta.dirname, '../src/runs/run-trace.tsx');

describe('run-trace layout polish (S8)', () => {
  it('reserves ample label width and gutter before the overview timeline tracks', () => {
    const source = readFileSync(RUN_TRACE_PATH, 'utf8');
    expect(source).toContain('w-11 flex-none whitespace-nowrap text-meta text-content-tertiary');
    expect(source).toContain('pl-13 text-meta text-content-tertiary tabular-nums');
    expect(source).not.toContain('w-8 flex-none text-meta text-content-tertiary');
  });

  it('keeps run-trace-stats footer single-line with truncated model metadata', () => {
    const source = readFileSync(RUN_TRACE_PATH, 'utf8');
    expect(source).toContain('flex-nowrap items-center gap-0.5 overflow-hidden pt-2 whitespace-nowrap');
    expect(source).toContain('min-w-0 truncate px-2 text-meta text-content-tertiary');
    expect(source).not.toContain('flex flex-none flex-wrap items-center gap-1 pt-2');
  });

  it('gives the desktop inspector 24px right padding and unclipped search input width', () => {
    const source = readFileSync(RUN_TRACE_PATH, 'utf8');
    expect(source).toContain('lg:w-84 lg:flex-none lg:pr-6');
    expect(source).toContain('className="h-8 min-w-36 flex-1"');
  });
});
