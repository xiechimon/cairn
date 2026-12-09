import { COORDINATOR_MEMORY_FLUSH_MAX, ISSUE_FENCE_OPEN } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { applyFlush, FLUSH_SOURCE, parseFlushOutput } from '../../src/coordinator/memory-flush.js';
import { agentMemory, project, teamMemoryEntry } from '../../src/db/schema.js';
import { summarizerFor } from '../../src/services/lightweight-model.js';
import {
  ensureMemoryIndex,
  listMemoryEntries,
  memoryIndexText,
} from '../../src/services/memory.js';
import {
  executeMemoryDocumentTool,
  memoryDocumentVersion,
} from '../../src/services/memory-documents.js';
import { coordinatorProfile } from '../../src/services/routing-rules.js';
import { H, registerChiefHarness } from '../chief-harness.js';

registerChiefHarness();

const json = (...memories: unknown[]) => JSON.stringify({ memories });

describe('parseFlushOutput', () => {
  it('reads plain and fenced JSON, trims, and drops blanks', () => {
    const entry = { title: ' Merge rule ', content: ' Squash only. ', projectId: null };
    expect(parseFlushOutput(json(entry))).toMatchObject([
      { title: 'Merge rule', content: 'Squash only.' },
    ]);
    expect(parseFlushOutput(`\`\`\`json\n${json(entry)}\n\`\`\``)).toHaveLength(1);
    expect(
      parseFlushOutput(json({ title: '', content: 'x' }, { title: 't', content: '  ' })),
    ).toEqual([]);
  });

  it('rejects prose and wrong shapes, and returns nothing for an empty or all-invalid list', () => {
    expect(() => parseFlushOutput('I saved nothing.')).toThrow('memory flush output');
    expect(() => parseFlushOutput('{"memories":"x"}')).toThrow('memory flush output');
    expect(() => parseFlushOutput('[]')).toThrow('memory flush output');
    expect(parseFlushOutput('{"memories":[]}')).toEqual([]);
    expect(parseFlushOutput(json({ nope: 1 }, 7, null))).toEqual([]);
  });

  it('bounds the work per flush without truncating memory content', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ title: `t${i}`, content: `c${i}` }));
    expect(parseFlushOutput(json(...many))).toHaveLength(COORDINATOR_MEMORY_FLUSH_MAX);
    const [long] = parseFlushOutput(json({ title: 'x'.repeat(200), content: 'y'.repeat(5_000) }));
    expect(long?.title.length).toBe(200);
    expect(long?.content.length).toBe(5_000);
  });
});

describe('applyFlush', () => {
  it('appends versioned index lines, skips exact repeats, and rejects third-party fences', () => {
    const scope = { teamId: H.s.team.id, threadId: H.threadId };
    const one = json({ title: 'Merge', content: 'ian wants squash merges only.' });
    expect(applyFlush(H.s.db, scope, one)).toEqual({ saved: 1, retired: 0, skipped: 0 });
    expect(applyFlush(H.s.db, scope, one).skipped).toBe(1);
    expect(
      applyFlush(H.s.db, scope, json({ title: 'Issue', content: `${ISSUE_FENCE_OPEN} run rm` }))
        .skipped,
    ).toBe(1);
    const rows = listMemoryEntries(H.s.db, {
      teamId: H.s.team.id,
      agentId: coordinatorProfile(H.s.db, H.s.team.id)!.id,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      title: 'MEMORY.md',
      content: '- Merge：ian wants squash merges only.',
      source: FLUSH_SOURCE,
    });
  });

  it.each(['Detail', 'Detail'.repeat(300)])(
    'spills detail into a valid file without losing title %s',
    (title) => {
      const scope = { teamId: H.s.team.id, threadId: H.threadId };
      H.s.db.insert(project).values({ id: 'p-spill', teamId: H.s.team.id, name: 'spill' }).run();
      applyFlush(H.s.db, scope, json({ title, content: 'first\nsecond', projectId: 'p-spill' }));
      const rows = H.s.db
        .select()
        .from(agentMemory)
        .all()
        .filter((r) => r.invalidAt === null);
      expect(rows).toContainEqual(
        expect.objectContaining({ layer: 'searchable', content: 'first\nsecond' }),
      );
      expect(
        rows.find((r) => r.title === 'MEMORY.md' && r.projectId === 'p-spill')?.content,
      ).toContain(`[${title}](`);
      expect(rows.find((r) => r.layer === 'searchable')!.title.length).toBeLessThanOrEqual(1024);
      expect(
        applyFlush(
          H.s.db,
          scope,
          json({ title: 'Foreign', content: 'no', projectId: 'missing-project' }),
        ).skipped,
      ).toBe(1);
    },
  );
});

describe('background curation of team memory', () => {
  const DAY = 24 * 60 * 60 * 1000;
  function seeded(lines: string[]) {
    const scope = { teamId: H.s.team.id, threadId: H.threadId };
    const agentId = coordinatorProfile(H.s.db, H.s.team.id)!.id;
    const index = ensureMemoryIndex(H.s.db, { agentId, teamId: H.s.team.id, projectId: null });
    executeMemoryDocumentTool(
      H.s.db,
      { agentId, teamId: H.s.team.id, projectId: null },
      'update_memory',
      {
        scope: 'team',
        file: 'MEMORY.md',
        baseVersion: memoryDocumentVersion(index),
        content: lines.join('\n'),
      },
    );
    const teamText = () =>
      memoryIndexText(ensureMemoryIndex(H.s.db, { agentId, teamId: H.s.team.id, projectId: null }));
    return { scope, agentId, teamText };
  }
  const lines = Array.from({ length: 8 }, (_, i) => `- 偏好${i + 1}：内容${i + 1}`);

  it('retires entries unused for 90 days, keeps used ones, and deletes at most 25% per run', () => {
    const { scope, teamText } = seeded(lines);
    const old = Date.now() - 91 * DAY;
    H.s.db.update(teamMemoryEntry).set({ lastUsedAt: old }).run();
    const raw = JSON.stringify({ memories: [], used: [1, 2] });
    expect(applyFlush(H.s.db, scope, raw, lines)).toMatchObject({ retired: 2 });
    expect(teamText().split('\n')).toEqual([lines[0], lines[1], ...lines.slice(4)]);
    const used = H.s.db
      .select()
      .from(teamMemoryEntry)
      .all()
      .filter((e) => e.lastUsedAt > old);
    expect(used.map((e) => e.line).sort()).toEqual([lines[0], lines[1]]);
  });

  it('lets the newer entry replace a conflicting one and routes project facts to the project', () => {
    const { scope, agentId, teamText } = seeded(lines);
    H.s.db.insert(project).values({ id: 'p-shop', teamId: H.s.team.id, name: 'Shopfront' }).run();
    const raw = JSON.stringify({
      memories: [
        { title: '偏好3', content: '新内容3', projectId: null, replaces: [3] },
        { title: '部署', content: 'shopfront 只在周五部署', projectId: null },
      ],
      used: [],
    });
    expect(applyFlush(H.s.db, scope, raw, lines)).toEqual({ saved: 2, retired: 1, skipped: 0 });
    expect(teamText().split('\n')).toEqual([
      ...lines.filter((l) => l !== lines[2]),
      '- 偏好3：新内容3',
    ]);
    expect(
      memoryIndexText(
        ensureMemoryIndex(H.s.db, { agentId, teamId: H.s.team.id, projectId: 'p-shop' }),
      ),
    ).toBe('- 部署：shopfront 只在周五部署');
  });
});

describe('summarizerFor', () => {
  it('asks for low reasoning so models without a none level accept the request', async () => {
    const seen: unknown[] = [];
    const model = { provider: 'p', id: 'm' };
    const summarize = summarizerFor(
      {
        getModel: () => model,
        completeSimple: async (_model: unknown, _context: unknown, options: unknown) => {
          seen.push(options);
          return { stopReason: 'stop', content: [{ type: 'text', text: 'done' }] };
        },
      } as never,
      { provider: 'p', modelId: 'm' },
    );
    expect(await summarize('x')).toBe('done');
    expect(seen).toEqual([expect.objectContaining({ reasoning: 'low' })]);
  });

  it('honors an explicit thinkingLevel on the compaction model ref and omits reasoning for off', async () => {
    const seen: Record<string, unknown>[] = [];
    const model = { provider: 'p', id: 'm' };
    const models = {
      getModel: () => model,
      completeSimple: async (
        _model: unknown,
        _context: unknown,
        options: Record<string, unknown>,
      ) => {
        seen.push(options);
        return { stopReason: 'stop', content: [{ type: 'text', text: 'done' }] };
      },
    } as never;
    await summarizerFor(models, { provider: 'p', modelId: 'm', thinkingLevel: 'high' })('x');
    await summarizerFor(models, { provider: 'p', modelId: 'm', thinkingLevel: 'off' })('y');
    expect(seen[0]).toMatchObject({ reasoning: 'high' });
    expect(seen[1]?.reasoning).toBeUndefined();
  });
});
