import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import {
  deleteCjkDualFts,
  ensureCjkDualFts,
  searchCjkDualFts,
  tokenizeCjkBigrams,
  upsertCjkDualFts,
} from '../src/services/cjk-fts5.js';
import { writeMemoryDocumentAtomic } from '../src/services/memory-files.js';
import {
  rebuildMemoryIndex,
  reconcileMemoryFts,
  removeMemoryFileFromFts,
  searchMemoryFts,
} from '../src/services/memory-index.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('P2-6 cjk-fts5 dual index', () => {
  test('tokenizeCjkBigrams emits overlapping 2-char CJK bigrams and normalized ASCII tokens', () => {
    expect(tokenizeCjkBigrams('自动部署脚本 v2.0')).toEqual([
      '自动',
      '动部',
      '部署',
      '署脚',
      '脚本',
      'v2',
      '0',
    ]);
    expect(tokenizeCjkBigrams('记忆')).toEqual(['记忆']);
    expect(tokenizeCjkBigrams('ＦｕｌｌＷｉｄｔｈ 记忆')).toEqual(['fullwidth', '记忆']);
  });

  test('dual index creates contentless_delete=1 bigram + compact trigram tables and supports 2-char CJK search & delete', () => {
    const db = openMemoryDb();
    const sqlite = (db as unknown as { $client: BetterSqlite3.Database }).$client;
    cleanups.push(() => sqlite.close());

    const tables = ensureCjkDualFts(sqlite, 'test_fts');
    const ddlBigram = sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'test_fts_bigram'")
      .get() as { sql: string };
    const ddlTrigram = sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'test_fts_trigram'")
      .get() as { sql: string };
    expect(ddlBigram.sql).toContain('contentless_delete=1');
    expect(ddlTrigram.sql).toContain("detail='none'");
    expect(ddlTrigram.sql).toContain('columnsize=0');

    upsertCjkDualFts(
      sqlite,
      {
        docKey: 'doc-1',
        title: '发布流程',
        content: '使用自动部署脚本发布到生产环境',
      },
      'test_fts',
    );
    upsertCjkDualFts(
      sqlite,
      {
        docKey: 'doc-2',
        title: '团队记忆索引',
        content: '支持中文双字检索',
      },
      'test_fts',
    );

    // 2-char Chinese searches hit longer Chinese strings
    expect(searchCjkDualFts(sqlite, '部署', 'test_fts').map((h) => h.docKey)).toEqual(['doc-1']);
    expect(searchCjkDualFts(sqlite, '记忆', 'test_fts').map((h) => h.docKey)).toEqual(['doc-2']);

    // 3+ char trigram hit
    expect(searchCjkDualFts(sqlite, '部署脚本', 'test_fts').map((h) => h.docKey)).toEqual([
      'doc-1',
    ]);

    // Delete works cleanly with contentless_delete=1 via docmap rowid
    deleteCjkDualFts(sqlite, 'doc-1', 'test_fts');
    expect(searchCjkDualFts(sqlite, '部署', 'test_fts')).toEqual([]);
    expect(
      sqlite.prepare(`SELECT docKey FROM ${tables.docmap}`).all() as Array<{ docKey: string }>,
    ).toEqual([{ docKey: 'doc-2' }]);
  });

  test('memory-index.ts wired with cjk-fts5 hits 2-char Chinese queries on longer Chinese strings', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cairn-cjk-fts-'));
    const db = openMemoryDb();
    cleanups.push(() => {
      (db as unknown as { $client: { close(): void } }).$client.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    const scope = { teamId: 'team-cjk', projectId: null };
    writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/deploy.md',
        content: '# 发布指南\n\n运行自动部署脚本完成上线\n',
        actor: 'owner',
      },
    );
    writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/recall.md',
        content: '# 检索说明\n\n团队记忆索引支持离线查询\n',
        actor: 'owner',
      },
    );

    const deployHits = searchMemoryFts(db, { teamId: 'team-cjk', query: '部署' });
    expect(deployHits.hits.map((h) => h.relPath)).toEqual(['memory/deploy.md']);

    const memoryHits = searchMemoryFts(db, { teamId: 'team-cjk', query: '记忆' });
    expect(memoryHits.hits.map((h) => h.relPath)).toEqual(['memory/recall.md']);

    const rebuilt = rebuildMemoryIndex(db, dataDir, 'team-cjk');
    expect(rebuilt.rebuilt).toBe(true);
    expect(
      searchMemoryFts(db, { teamId: 'team-cjk', query: '部署' }).hits.map((h) => h.relPath),
    ).toEqual(['memory/deploy.md']);

    removeMemoryFileFromFts(db, scope, 'memory/deploy.md');
    expect(searchMemoryFts(db, { teamId: 'team-cjk', query: '部署' }).hits).toEqual([]);

    const reconciled = reconcileMemoryFts(db, dataDir, { teamId: 'team-cjk' });
    expect(reconciled.synced).toBe(1);
    expect(
      searchMemoryFts(db, { teamId: 'team-cjk', query: '部署' }).hits.map((h) => h.relPath),
    ).toEqual(['memory/deploy.md']);
  });
});
