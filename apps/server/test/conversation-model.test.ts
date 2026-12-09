import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, onTestFinished, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER, migrateDatabase, openDbWithHandle } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';

const RELAY_B = { provider: 'relay-b', modelId: 'm', thinkingLevel: null };

function migrationsBefore(dir: string, tag: string): string {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'));
  const entries = journal.entries as { tag: string }[];
  const cut = entries.findIndex((entry) => entry.tag === tag);
  expect(cut).toBeGreaterThan(0);
  const kept = entries.slice(0, cut);
  const prior = join(dir, 'prior');
  mkdirSync(join(prior, 'meta'), { recursive: true });
  writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: kept }));
  for (const entry of kept) {
    copyFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(prior, `${entry.tag}.sql`));
  }
  return prior;
}

test('the upgrade moves a Coordinator-picked task model onto the task override', () => {
  const dir = makeTestTempDir('conversation-model-');
  onTestFinished(() => {
    releaseTestTempDir(dir);
  });
  const path = join(dir, 'server.db');
  const source = new Database(path);
  source.function('cairn_step_write_generation', { deterministic: true }, () => 1);
  migrateDatabase(
    drizzle(source, { schema }),
    source,
    migrationsBefore(dir, '0291_conversation_model'),
  );
  source.pragma('foreign_keys = OFF');
  const request = {
    segments: [],
    siblings: [],
    difficulty: null,
    titleSource: 'owner',
    titleSourceRef: null,
  };
  let seq = 1;
  const insertTodo = (id: string, req: unknown, routeOverride: unknown) =>
    source
      .prepare(
        'INSERT INTO todo (id, teamId, projectId, title, phaseAt, seqNum, request, routeOverride) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        'team-a',
        'project-a',
        id,
        1,
        seq++,
        req === null ? null : JSON.stringify(req),
        routeOverride === null ? null : JSON.stringify(routeOverride),
      );
  insertTodo('picked', { ...request, model: RELAY_B }, { machineId: 'box' });
  insertTodo('picked-bare', { ...request, model: RELAY_B }, null);
  insertTodo('plain', request, null);
  insertTodo('board', null, null);
  source.close();

  const { sqlite } = openDbWithHandle(path);
  try {
    const rows = Object.fromEntries(
      (
        sqlite.prepare('SELECT id, request, routeOverride FROM todo').all() as {
          id: string;
          request: string | null;
          routeOverride: string | null;
        }[]
      ).map((row) => [
        row.id,
        {
          request: row.request === null ? null : JSON.parse(row.request),
          routeOverride: row.routeOverride === null ? null : JSON.parse(row.routeOverride),
        },
      ]),
    );
    expect(rows).toEqual({
      picked: { request, routeOverride: { machineId: 'box', model: RELAY_B } },
      'picked-bare': { request, routeOverride: { model: RELAY_B } },
      plain: { request, routeOverride: null },
      board: { request: null, routeOverride: null },
    });
  } finally {
    sqlite.close();
  }
});
