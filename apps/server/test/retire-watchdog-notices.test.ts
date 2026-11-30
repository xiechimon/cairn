import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, onTestFinished, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER, migrateDatabase, openDbWithHandle } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';

const RETIRE_TAG = '0285_drop_retry_window';

function priorMigrations(dir: string): string {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'));
  const entries = journal.entries as { tag: string }[];
  const retire = entries.findIndex(({ tag }) => tag === RETIRE_TAG);
  const kept = retire < 0 ? entries : entries.slice(0, retire);
  const prior = join(dir, 'prior');
  mkdirSync(join(prior, 'meta'), { recursive: true });
  writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: kept }));
  for (const { tag } of kept) {
    copyFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), join(prior, `${tag}.sql`));
  }
  return prior;
}

test('the upgrade removes notices of the retired stuck watchdog and keeps every other message', () => {
  const dir = makeTestTempDir('retire-watchdog-');
  onTestFinished(() => {
    releaseTestTempDir(dir);
  });
  const path = join(dir, 'server.db');
  const source = new Database(path);
  source.function('cairn_step_write_generation', { deterministic: true }, () => 1);
  migrateDatabase(drizzle(source, { schema }), source, priorMigrations(dir));
  const message = (id: string, content: unknown) =>
    source
      .prepare(
        'INSERT INTO message (id, conversationId, role, content, createdAt) VALUES (?, ?, ?, ?, 1)',
      )
      .run(id, 'conv', 'system', JSON.stringify(content));
  message('silent-terminal', { kind: 'stall_notice', reason: 'silent_turn_terminal' });
  message('dead-terminal', { kind: 'stall_notice', reason: 'dead_turn_terminal_missing' });
  message('dead-requeued', { kind: 'stall_notice', reason: 'dead_turn_requeued' });
  message('stuck', { kind: 'server_notice', parts: [{ reason: 'watchdog_stuck' }] });
  message('plain', 'hello');
  const notification = (id: string, reason: string) =>
    source
      .prepare(
        "INSERT INTO notification (id, teamId, userId, type, entityId, entityRef, agentName, notice, createdAt) VALUES (?, 't', 'u', 'needs_you', 'e', '{}', 'a', ?, 1)",
      )
      .run(id, JSON.stringify({ kind: 'server_notice', parts: [{ reason }] }));
  notification('n-stuck', 'watchdog_repeated_failure');
  notification('n-kept', 'stall_local_merge_stalled');
  source.close();

  const { sqlite } = openDbWithHandle(path);
  try {
    expect(sqlite.prepare('SELECT id FROM message ORDER BY id').pluck().all()).toEqual([
      'dead-requeued',
      'plain',
    ]);
    expect(sqlite.prepare('SELECT id FROM notification ORDER BY id').pluck().all()).toEqual([
      'n-kept',
    ]);
    const columns = sqlite.prepare("SELECT name FROM pragma_table_info('build')").pluck().all();
    expect(columns).toContain('quotaResumeArmed');
    expect(columns).not.toContain('retryWindowStartedAt');
  } finally {
    sqlite.close();
  }
});
