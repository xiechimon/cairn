import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  restoreRepoWipCheckpoint,
  saveRepoWipCheckpoint,
  type WipBundleClient,
} from '../src/wip-handoff.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

function makeTempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function createOriginWithClone(prefix: string): { bare: string; cloneA: string; cloneB: string } {
  const bare = makeTempDir(`${prefix}-bare-`);
  git(bare, ['init', '--bare', '-b', 'main']);
  const seed = makeTempDir(`${prefix}-seed-`);
  git(seed, ['init', '-b', 'main']);
  writeFileSync(join(seed, 'README.md'), 'initial\n');
  git(seed, ['add', 'README.md']);
  git(seed, ['commit', '-m', 'init']);
  git(seed, ['remote', 'add', 'origin', bare]);
  git(seed, ['push', '-u', 'origin', 'main']);

  const cloneA = makeTempDir(`${prefix}-a-`);
  git(cloneA, ['clone', bare, '.']);
  git(cloneA, ['checkout', '-b', 'cairn/conv-wip']);
  git(cloneA, ['push', '-u', 'origin', 'cairn/conv-wip']);

  const cloneB = makeTempDir(`${prefix}-b-`);
  git(cloneB, ['clone', '-b', 'cairn/conv-wip', bare, '.']);
  return { bare, cloneA, cloneB };
}

class MemoryWipBundleHub {
  version = 0;
  updatedAt = 0;
  updatedByMachineId: string | null = null;
  headSha: string | null = null;
  baseSha: string | null = null;
  hasWipCommit = false;
  bundle: Uint8Array | null = null;
  putCalls = 0;
  getCalls = 0;

  client(machineId: string): WipBundleClient {
    return {
      getWipBundleMeta: async () => ({
        version: this.version,
        updatedAt: this.updatedAt,
        updatedByMachineId: this.updatedByMachineId,
        headSha: this.headSha,
        baseSha: this.baseSha,
        hasWipCommit: this.hasWipCommit,
        bundleSizeBytes: this.bundle?.byteLength ?? 0,
      }),
      putWipBundle: async (_convId, meta, bytes) => {
        if (meta.expectedVersion !== this.version) {
          return { conflict: true, currentVersion: this.version };
        }
        this.putCalls += 1;
        this.version += 1;
        this.updatedAt = Date.now();
        this.updatedByMachineId = machineId;
        this.headSha = meta.headSha;
        this.baseSha = meta.baseSha;
        this.hasWipCommit = meta.hasWipCommit;
        this.bundle = new Uint8Array(bytes);
        return { conflict: false, version: this.version };
      },
      getWipBundle: async () => {
        this.getCalls += 1;
        return this.bundle ?? new Uint8Array(0);
      },
    };
  }
}

describe('R3 daemon repo WIP handoff across runners', () => {
  test('hosted repo syncs uncommitted edits via refs/cairn/wip/<id> cleanly without polluting commit history', async () => {
    const { bare, cloneA, cloneB } = createOriginWithClone('hosted');
    const headBefore = git(cloneA, ['rev-parse', 'HEAD']);

    writeFileSync(join(cloneA, 'README.md'), 'edited on A\n');
    mkdirSync(join(cloneA, 'notes'), { recursive: true });
    writeFileSync(join(cloneA, 'notes/new.txt'), 'untracked on A\n');

    const saved1 = await saveRepoWipCheckpoint({
      cwd: cloneA,
      conversationId: 'conv-1',
      repo: { kind: 'hosted', cloneUrl: bare },
      credentials: null,
    });
    expect(saved1.uploaded).toBe(true);
    expect(git(cloneA, ['rev-parse', 'HEAD'])).toBe(headBefore);

    const saved2 = await saveRepoWipCheckpoint({
      cwd: cloneA,
      conversationId: 'conv-1',
      repo: { kind: 'hosted', cloneUrl: bare },
      credentials: null,
    });
    expect(saved2.uploaded).toBe(false);

    const restored = await restoreRepoWipCheckpoint({
      cwd: cloneB,
      conversationId: 'conv-1',
      repo: { kind: 'hosted', cloneUrl: bare },
      credentials: null,
    });
    expect(restored.restored).toBe(true);
    expect(git(cloneB, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(readFileSync(join(cloneB, 'README.md'), 'utf8')).toBe('edited on A\n');
    expect(readFileSync(join(cloneB, 'notes/new.txt'), 'utf8')).toBe('untracked on A\n');
  });

  test('github repo syncs unpushed commits and dirty edits via server WIP bundle with zero remote push', async () => {
    const { bare, cloneA, cloneB } = createOriginWithClone('github');
    const originRefsBefore = git(bare, ['show-ref']);

    writeFileSync(join(cloneA, 'committed.txt'), 'local commit A\n');
    git(cloneA, ['add', 'committed.txt']);
    git(cloneA, ['commit', '-m', 'unpushed work']);
    const headA = git(cloneA, ['rev-parse', 'HEAD']);

    writeFileSync(join(cloneA, 'README.md'), 'dirty after commit\n');
    writeFileSync(join(cloneA, 'scratch.txt'), 'untracked too\n');

    const hub = new MemoryWipBundleHub();
    const clientA = hub.client('runner-a');
    const clientB = hub.client('runner-b');

    const saved = await saveRepoWipCheckpoint({
      cwd: cloneA,
      conversationId: 'conv-gh-1',
      repo: { kind: 'github', cloneUrl: bare },
      credentials: null,
      bundleClient: clientA,
    });
    expect(saved.uploaded).toBe(true);
    expect(hub.version).toBe(1);
    expect(git(bare, ['show-ref'])).toBe(originRefsBefore);
    expect(git(cloneA, ['rev-parse', 'HEAD'])).toBe(headA);

    const restored = await restoreRepoWipCheckpoint({
      cwd: cloneB,
      conversationId: 'conv-gh-1',
      repo: { kind: 'github', cloneUrl: bare },
      credentials: null,
      bundleClient: clientB,
    });
    expect(restored.restored).toBe(true);
    expect(git(cloneB, ['rev-parse', 'HEAD'])).toBe(headA);
    expect(readFileSync(join(cloneB, 'committed.txt'), 'utf8')).toBe('local commit A\n');
    expect(readFileSync(join(cloneB, 'README.md'), 'utf8')).toBe('dirty after commit\n');
    expect(readFileSync(join(cloneB, 'scratch.txt'), 'utf8')).toBe('untracked too\n');

    const getsAfter = hub.getCalls;
    await restoreRepoWipCheckpoint({
      cwd: cloneB,
      conversationId: 'conv-gh-1',
      repo: { kind: 'github', cloneUrl: bare },
      credentials: null,
      bundleClient: clientB,
    });
    expect(hub.getCalls).toBe(getsAfter);

    const staleClient = hub.client('runner-stale');
    writeFileSync(join(cloneA, 'README.md'), 'stale conflict check\n');
    const cleanStaleDir = makeTempDir('github-stale-');
    git(cleanStaleDir, ['clone', '-b', 'cairn/conv-wip', bare, '.']);
    writeFileSync(join(cleanStaleDir, 'README.md'), 'unsynced stale change\n');
    const staleSave = await saveRepoWipCheckpoint({
      cwd: cleanStaleDir,
      conversationId: 'conv-gh-1',
      repo: { kind: 'github', cloneUrl: bare },
      credentials: null,
      bundleClient: staleClient,
    });
    expect(staleSave).toEqual({ uploaded: false, conflict: true });
    expect(hub.version).toBe(1);
  });

  test('local repos are explicitly excluded from WIP handoff', async () => {
    const dir = makeTempDir('local-skip-');
    expect(
      await saveRepoWipCheckpoint({
        cwd: dir,
        conversationId: 'conv-local',
        repo: { kind: 'local', cloneUrl: dir },
        credentials: null,
      }),
    ).toEqual({ uploaded: false, skipped: 'local' });
    expect(
      await restoreRepoWipCheckpoint({
        cwd: dir,
        conversationId: 'conv-local',
        repo: { kind: 'local', cloneUrl: dir },
        credentials: null,
      }),
    ).toEqual({ restored: false, skipped: 'local' });
    expect(existsSync(join(dir, '.git/cairn-wip-state.json'))).toBe(false);
  });
});
