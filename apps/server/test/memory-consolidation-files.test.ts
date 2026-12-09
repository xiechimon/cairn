import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import {
  applyConsolidation,
  captureMemory,
  consolidationPrompt,
  entryCount,
  parseConsolidationAnswer,
  planConsolidation,
  undoConsolidation,
} from '../src/services/memory-consolidation.js';
import { memoryLineRef } from '../src/services/memory-file-layout.js';
import { readMemoryDocument, writeMemoryDocumentAtomic } from '../src/services/memory-files.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'cairn-memory-consolidation-'));
  const db = openMemoryDb();
  cleanups.push(() => {
    (db as unknown as { $client: { close(): void } }).$client.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const scope = { teamId: 'team-consolidation', projectId: null };
  return { db, dataDir, deps: { db, dataDir }, scope };
}

function writeIndex(
  f: ReturnType<typeof fixture>,
  lines: string[],
  actor: 'owner' | 'worker' = 'worker',
) {
  return writeMemoryDocumentAtomic(f.deps, {
    scope: f.scope,
    relPath: 'MEMORY.md',
    content: `${lines.join('\n')}\n`,
    actor,
  }).document;
}

function refsFor(content: string, lines: number[]): string[] {
  const all = content.split('\n');
  return lines.map((line) => memoryLineRef(line, all[line - 1] ?? ''));
}

function capture(f: ReturnType<typeof fixture>) {
  const value = captureMemory(f.deps, { ...f.scope, agentId: 'agent-1' }, []);
  expect(value).not.toBeNull();
  if (value === null) throw new Error('capture missing');
  return value;
}

function meta() {
  return {
    teamId: 'team-consolidation',
    agentId: 'agent-1',
    projectId: null,
    provider: 'fake',
    modelId: 'fake-model',
    startedAt: Date.now(),
  };
}

describe('Markdown memory consolidation safety', () => {
  test('accepts only merge, retire, and demote operations with line-hash references', () => {
    expect(() =>
      parseConsolidationAnswer('{"edits":[{"op":"rewrite","refs":["L1#abcd1234"],"text":"x"}]}'),
    ).toThrow(/only merge, retire, and demote/);
    expect(() => parseConsolidationAnswer('{"dropFiles":[{"title":"old.md"}]}')).toThrow(
      /dropFiles/,
    );
    expect(() =>
      parseConsolidationAnswer('{"edits":[{"op":"retire","lines":[1],"evidence":["e"]}]}'),
    ).toThrow(/L<n>#<hash>/);
    const parsed = parseConsolidationAnswer(
      '{"edits":[{"op":"retire","refs":["L1#abcd1234"],"evidence":["message 1"],"why":"stale"}]}',
    );
    expect(parsed.edits[0]?.op).toBe('retire');
  });

  test('merge applies as one batch and undo restores exact bytes', () => {
    const f = fixture();
    const originalLines = [
      '- owner rule',
      '- deploy Friday',
      '- deploy on Friday',
      `- keep tests ${'padding '.repeat(24)}`,
    ];
    const original = writeIndex(f, originalLines, 'worker').content;
    const captured = capture(f);
    const answer = {
      edits: [
        {
          op: 'merge' as const,
          path: 'MEMORY.md',
          refs: refsFor(original, [2, 3]),
          text: '- deploy on Friday',
          evidence: ['duplicate lines'],
          why: 'deduplicate',
        },
      ],
    };
    const planned = planConsolidation(captured, answer);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const record = applyConsolidation(f.deps, captured, planned.plan, meta());
    const after = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md')?.content;
    expect(after).toBe(`- owner rule\n- deploy on Friday\n${originalLines[3]}\n`);
    const undone = undoConsolidation(f.db, f.scope.teamId, record.id, { dataDir: f.dataDir });
    expect(undone.undoneAt).not.toBeNull();
    expect(readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md')?.content).toBe(original);
  });

  test('undo returns 409 when memory changed after the consolidation pass', () => {
    const f = fixture();
    const original = writeIndex(
      f,
      ['- one', '- duplicate', '- duplicate again', `- four ${'padding '.repeat(24)}`],
      'worker',
    ).content;
    const captured = capture(f);
    const planned = planConsolidation(captured, {
      edits: [
        {
          op: 'merge',
          path: 'MEMORY.md',
          refs: refsFor(original, [2, 3]),
          text: '- duplicate',
          evidence: [],
          why: 'dedupe',
        },
      ],
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const record = applyConsolidation(f.deps, captured, planned.plan, meta());
    const live = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: `${live?.content ?? ''}- later owner edit\n`,
      ...(live !== null ? { expectedBaseVersion: live.sha256 } : {}),
      actor: 'owner',
    });
    expect(() =>
      undoConsolidation(f.db, f.scope.teamId, record.id, { dataDir: f.dataDir }),
    ).toThrowError(/memory changed after this pass/);
  });

  test('owner-protected lines cannot retire or destructively merge, but can demote with a pointer', () => {
    const f = fixture();
    const original = writeIndex(
      f,
      ['- owner deploy rule', '- worker note', '- other note'],
      'owner',
    ).content;
    const captured = capture(f);
    const retired = planConsolidation(captured, {
      edits: [
        {
          op: 'retire',
          path: 'MEMORY.md',
          refs: refsFor(original, [1]),
          evidence: ['obsolete'],
          why: 'old',
        },
      ],
    });
    expect(retired.ok).toBe(false);
    if (retired.ok) return;
    expect(retired.why).toContain('owner-protected');

    const demoted = planConsolidation(captured, {
      edits: [
        {
          op: 'demote',
          path: 'MEMORY.md',
          refs: refsFor(original, [1]),
          destination: 'memory/deploy-details.md',
          evidence: [],
          why: 'detail belongs in a file',
        },
      ],
    });
    expect(demoted.ok).toBe(true);
    if (!demoted.ok) return;
    applyConsolidation(f.deps, captured, demoted.plan, meta());
    expect(readMemoryDocument(f.dataDir, f.scope, 'memory/deploy-details.md')?.content).toContain(
      '- owner deploy rule',
    );
    expect(readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md')?.content).toContain(
      'memory%2Fdeploy-details.md',
    );
  });

  test('rejects a batch that would remove more than a quarter of memory lines', () => {
    const f = fixture();
    const original = writeIndex(f, ['- one', '- two', '- three', '- four'], 'worker').content;
    const captured = capture(f);
    const planned = planConsolidation(captured, {
      edits: [
        {
          op: 'retire',
          path: 'MEMORY.md',
          refs: refsFor(original, [1, 2]),
          evidence: ['evidence'],
          why: 'too much',
        },
      ],
    });
    expect(planned.ok).toBe(false);
    if (!planned.ok) expect(planned.why).toContain('25%');
  });

  test('apply refuses a stale root snapshot instead of mixing concurrent edits', () => {
    const f = fixture();
    const original = writeIndex(
      f,
      ['- one', '- duplicate', '- duplicate again', `- four ${'padding '.repeat(24)}`],
      'worker',
    ).content;
    const captured = capture(f);
    const planned = planConsolidation(captured, {
      edits: [
        {
          op: 'merge',
          path: 'MEMORY.md',
          refs: refsFor(original, [2, 3]),
          text: '- duplicate',
          evidence: [],
          why: 'dedupe',
        },
      ],
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const live = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: `${live?.content ?? ''}- concurrent\n`,
      ...(live !== null ? { expectedBaseVersion: live.sha256 } : {}),
      actor: 'owner',
    });
    expect(() => applyConsolidation(f.deps, captured, planned.plan, meta())).toThrowError(
      /memory changed while the consolidation ran/,
    );
  });

  test('handles CR, CRLF, U+2028, and U+2029 line terminators in refs, counting, and replacements', () => {
    const f = fixture();
    const pad = `- tail padding ${'padding '.repeat(24)}`;
    const raw = `- owner rule\r\n- deploy Friday\r- deploy on Friday\u2028- keep tests\u2029${pad}`;
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: raw,
      actor: 'worker',
    });
    const captured = capture(f);
    expect(entryCount(f.deps, { ...f.scope, agentId: 'agent-1' })).toBe(5);
    const prompt = consolidationPrompt(captured, 'head');
    expect(prompt).toContain('Current: 5 lines');

    const lines = ['- owner rule', '- deploy Friday', '- deploy on Friday', '- keep tests', pad];
    const refs = [memoryLineRef(2, lines[1] ?? ''), memoryLineRef(3, lines[2] ?? '')];

    for (const badSep of ['\r', '\u2028', '\u2029']) {
      const smuggled = planConsolidation(captured, {
        edits: [
          {
            op: 'merge',
            path: 'MEMORY.md',
            refs,
            text: `- line one${badSep}- smuggled line`,
            evidence: [],
            why: 'smuggle',
          },
        ],
      });
      expect(smuggled.ok).toBe(false);
    }

    const planned = planConsolidation(captured, {
      edits: [
        {
          op: 'merge',
          path: 'MEMORY.md',
          refs,
          text: '- deploy on Friday',
          evidence: ['duplicate'],
          why: 'dedupe',
        },
      ],
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    applyConsolidation(f.deps, captured, planned.plan, meta());
    const after = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md')?.content;
    expect(after).toBe(`- owner rule\n- deploy on Friday\n- keep tests\n${pad}`);
  });
});
