import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

const script = resolve(import.meta.dirname, 'archived-read-gate.mjs');
const roots = [];

function fixture(files) {
  const root = makeTestTempDir('archived-read-gate-');
  roots.push(root);
  mkdirSync(join(root, 'apps/server/src/services'), { recursive: true });
  for (const [path, body] of Object.entries(files)) {
    writeFileSync(join(root, 'apps/server/src', path), body);
  }
  return root;
}

function run(root) {
  try {
    const stdout = execFileSync(process.execPath, [script, '--root', root], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return { status: 0, stdout };
  } catch (error) {
    return { status: error.status, stdout: error.stdout };
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) releaseTestTempDir(root);
});

describe('archived-read gate', () => {
  test('names every read that can see an archived project, thread or task', () => {
    const root = fixture({
      'services/leak.ts': [
        'export function list(db: Db, teamId: string) {',
        '  return db.select().from(project).where(eq(project.teamId, teamId)).all();',
        '}',
        'export function tasks(db: Db) {',
        '  return db.select().from(todo).all();',
        '}',
        'export function threads(db: Db) {',
        '  return db.select().from(chiefThread).all();',
        '}',
      ].join('\n'),
    });
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /services\/leak\.ts:2 \[project\]/);
    assert.match(result.stdout, /services\/leak\.ts:5 \[todo\]/);
    assert.match(result.stdout, /services\/leak\.ts:8 \[chiefThread\]/);
    assert.match(result.stdout, /3 unfiltered read\(s\)/);
  });

  test('accepts the archive scope accessor and a point read by id', () => {
    const root = fixture({
      'services/safe.ts': [
        'export function list(db: Db, teamId: string) {',
        '  return db.select().from(project).where(activeProjectRows(db, teamId));',
        '}',
        'export function one(db: Db, id: string) {',
        '  return db.select().from(todo).where(eq(todo.id, id)).get();',
        '}',
      ].join('\n'),
    });
    assert.deepEqual(run(root), {
      status: 0,
      stdout: 'archived-read gate: no unfiltered reads\n',
    });
  });

  test('accepts a module that names why it reads archived rows', () => {
    const root = fixture({
      'services/stop.ts': [
        '// archived-read: stop and clean up work whose project was archived',
        'export function stop(db: Db, id: string) {',
        '  return db.select().from(todo).where(eq(todo.projectId, id)).all();',
        '}',
      ].join('\n'),
    });
    assert.equal(run(root).status, 0);
  });
});
