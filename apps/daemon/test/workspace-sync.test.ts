import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceSyncManifest } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { createCoordinatorWorkspaceRunner } from '../src/computer/coordinator-workspace.js';
import {
  pullWorkspaceSnapshot,
  pushWorkspaceSnapshot,
  type WorkspaceSyncClient,
} from '../src/workspace-sync.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

function makeTempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  dirs.push(dir);
  return dir;
}

class MemorySyncHub {
  version = 0;
  updatedAt = 0;
  updatedByMachineId: string | null = null;
  files: WorkspaceSyncManifest['files'] = [];
  blobs = new Map<string, Uint8Array>();
  getBlobCalls = 0;
  putBlobCalls = 0;
  commitCalls = 0;

  client(machineId: string): WorkspaceSyncClient {
    return {
      getWorkspaceManifest: async () => ({
        version: this.version,
        updatedAt: this.updatedAt,
        updatedByMachineId: this.updatedByMachineId,
        files: this.files,
      }),
      missingWorkspaceBlobs: async (_conversationId, digests) => ({
        missing: digests.filter((d) => !this.blobs.has(d)),
      }),
      putWorkspaceBlob: async (_conversationId, sha256, bytes) => {
        const actual = createHash('sha256').update(bytes).digest('hex');
        if (actual !== sha256) throw new Error('sha mismatch');
        this.putBlobCalls += 1;
        this.blobs.set(sha256, new Uint8Array(bytes));
      },
      getWorkspaceBlob: async (_conversationId, sha256) => {
        const found = this.blobs.get(sha256);
        if (!found) throw new Error('missing blob');
        this.getBlobCalls += 1;
        return new Uint8Array(found);
      },
      commitWorkspaceManifest: async (_conversationId, body) => {
        this.commitCalls += 1;
        if (body.expectedVersion !== this.version) {
          return { conflict: true as const, currentVersion: this.version };
        }
        this.version += 1;
        this.updatedAt = Date.now();
        this.updatedByMachineId = machineId;
        this.files = body.files;
        return { conflict: false as const, version: this.version };
      },
    };
  }
}

describe('R2 daemon conversation workspace incremental sync', () => {
  test('syncs edits and deletions across runners, skips excluded/symlink/oversize files, and avoids downloads/uploads on unchanged local turns', async () => {
    const hub = new MemorySyncHub();
    const clientA = hub.client('runner-a');
    const clientB = hub.client('runner-b');
    const dirA = makeTempDir('ws-a-');
    const dirB = makeTempDir('ws-b-');

    mkdirSync(join(dirA, 'a'), { recursive: true });
    mkdirSync(join(dirA, 'src'), { recursive: true });
    mkdirSync(join(dirA, '.ssh'), { recursive: true });
    mkdirSync(join(dirA, 'node_modules/pkg'), { recursive: true });
    mkdirSync(join(dirA, '.venv/lib'), { recursive: true });
    mkdirSync(join(dirA, '.git/objects'), { recursive: true });
    writeFileSync(join(dirA, 'a-file.txt'), 'sibling');
    writeFileSync(join(dirA, 'a/z.txt'), 'nested');
    writeFileSync(join(dirA, 'src/report.md'), 'draft 1');
    writeFileSync(join(dirA, 'temp.txt'), 'remove me later');
    writeFileSync(join(dirA, '.ssh/id_rsa'), 'PRIVATE');
    writeFileSync(join(dirA, 'id_ed25519'), 'PRIVATE');
    writeFileSync(join(dirA, '.npmrc'), '//token');
    writeFileSync(join(dirA, 'credentials.json'), '{"k":1}');
    writeFileSync(join(dirA, '.cairn-workspace-sync.json'), '{}');
    writeFileSync(join(dirA, 'node_modules/pkg/index.js'), 'ignored');
    writeFileSync(join(dirA, '.venv/lib/site.py'), 'ignored');
    writeFileSync(join(dirA, '.git/HEAD'), 'ref: refs/heads/main');
    writeFileSync(join(dirA, '.env'), 'SECRET=1');
    writeFileSync(join(dirA, 'huge.bin'), Buffer.alloc(5 * 1024 * 1024 + 10));
    symlinkSync('/etc/hosts', join(dirA, 'escape-link.txt'));
    symlinkSync('/tmp/missing-target-dir', join(dirA, 'dangling-link.txt'));

    const push1 = await pushWorkspaceSnapshot(clientA, 'conv-1', dirA);
    expect(push1.version).toBe(1);
    expect(hub.files.map((f) => f.path)).toEqual([
      'a-file.txt',
      'a/z.txt',
      'src/report.md',
      'temp.txt',
    ]);

    const prevCommits = hub.commitCalls;
    const prevPuts = hub.putBlobCalls;
    await pushWorkspaceSnapshot(clientA, 'conv-1', dirA);
    expect(hub.commitCalls).toBe(prevCommits);
    expect(hub.putBlobCalls).toBe(prevPuts);

    mkdirSync(join(dirB, '.venv'), { recursive: true });
    writeFileSync(join(dirB, '.venv/keep.txt'), 'local venv');
    writeFileSync(join(dirB, '.cairn-sync-state.json'), '{"version":1,"files":[null]}');
    symlinkSync('/tmp/nonexistent-parent', join(dirB, 'dangling-dir'));
    await pullWorkspaceSnapshot(clientB, 'conv-1', dirB);
    expect(readFileSync(join(dirB, 'src/report.md'), 'utf8')).toBe('draft 1');
    expect(readFileSync(join(dirB, 'temp.txt'), 'utf8')).toBe('remove me later');
    expect(readFileSync(join(dirB, '.venv/keep.txt'), 'utf8')).toBe('local venv');

    const prevGets = hub.getBlobCalls;
    await pullWorkspaceSnapshot(clientB, 'conv-1', dirB);
    expect(hub.getBlobCalls).toBe(prevGets);

    const beforeStat = statSync(join(dirB, 'src/report.md'));
    writeFileSync(join(dirB, 'src/report.md'), 'draft 2');
    utimesSync(join(dirB, 'src/report.md'), beforeStat.atime, beforeStat.mtime);
    rmSync(join(dirB, 'temp.txt'));
    const push2 = await pushWorkspaceSnapshot(clientB, 'conv-1', dirB);
    expect(push2.version).toBe(2);

    await pullWorkspaceSnapshot(clientA, 'conv-1', dirA);
    expect(readFileSync(join(dirA, 'src/report.md'), 'utf8')).toBe('draft 2');
    expect(() => readFileSync(join(dirA, 'temp.txt'))).toThrow();
  });

  test('createCoordinatorWorkspaceRunner pulls before Coordinator tool and pushes after tool for non-repo chat folders', async () => {
    const hub = new MemorySyncHub();
    const clientA = hub.client('runner-a');
    const clientB = hub.client('runner-b');
    const wsRootA = makeTempDir('root-a-');
    const wsRootB = makeTempDir('root-b-');

    const runA = createCoordinatorWorkspaceRunner({
      workspace: undefined,
      workspacesRoot: wsRootA,
      machineName: 'runner-a',
      syncClient: clientA,
    });
    const runB = createCoordinatorWorkspaceRunner({
      workspace: undefined,
      workspacesRoot: wsRootB,
      machineName: 'runner-b',
      syncClient: clientB,
    });

    const resA = await runA(
      {
        callId: 'a'.repeat(64),
        stepId: 'step-1',
        tool: 'write',
        params: { path: 'notes/todo.txt', content: 'from runner A\n' },
        deadlineAt: Date.now() + 10_000,
        coordinatorWorkspace: { conversationId: 'thread-coord-1' },
      },
      new AbortController().signal,
    );
    expect(resA.isError).toBe(false);
    expect(hub.version).toBe(1);

    const resB = await runB(
      {
        callId: 'b'.repeat(64),
        stepId: 'step-2',
        tool: 'read',
        params: { path: 'notes/todo.txt' },
        deadlineAt: Date.now() + 10_000,
        coordinatorWorkspace: { conversationId: 'thread-coord-1' },
      },
      new AbortController().signal,
    );
    expect(resB.isError).toBe(false);
    expect(resB.text).toContain('from runner A');
  });
});
