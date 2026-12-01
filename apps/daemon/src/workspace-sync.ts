import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  isSafeWorkspaceSyncPath,
  isWorkspaceSyncExcluded,
  WORKSPACE_SYNC_MAX_FILE_BYTES,
  WORKSPACE_SYNC_MAX_FILES,
  WORKSPACE_SYNC_MAX_TOTAL_BYTES,
  WORKSPACE_SYNC_STATE_FILE,
  type WorkspaceSyncCommitBody,
  type WorkspaceSyncFileEntry,
  type WorkspaceSyncManifest,
  workspaceSyncFileEntrySchema,
} from '@cairn/shared';

export interface WorkspaceSyncClient {
  getWorkspaceManifest(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceSyncManifest>;
  missingWorkspaceBlobs(
    conversationId: string,
    digests: string[],
    signal?: AbortSignal,
  ): Promise<{ missing: string[] }>;
  putWorkspaceBlob(
    conversationId: string,
    sha256: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void>;
  getWorkspaceBlob(
    conversationId: string,
    sha256: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  commitWorkspaceManifest(
    conversationId: string,
    body: WorkspaceSyncCommitBody,
    signal?: AbortSignal,
  ): Promise<{ conflict: true; currentVersion: number } | { conflict: false; version: number }>;
}

export function isWorkspaceSyncClient(
  candidate: Partial<WorkspaceSyncClient> | undefined,
): candidate is WorkspaceSyncClient {
  return (
    candidate !== undefined &&
    typeof candidate.getWorkspaceManifest === 'function' &&
    typeof candidate.missingWorkspaceBlobs === 'function' &&
    typeof candidate.putWorkspaceBlob === 'function' &&
    typeof candidate.getWorkspaceBlob === 'function' &&
    typeof candidate.commitWorkspaceManifest === 'function'
  );
}

interface LocalSyncState {
  version: number;
  files: WorkspaceSyncFileEntry[];
}

const NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;

function readRegularFileNoFollow(absPath: string, maxBytes?: number): Uint8Array | null {
  let fd: number | undefined;
  try {
    fd = openSync(absPath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (maxBytes !== undefined && st.size > maxBytes) return null;
    return readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function writeTempFileNoFollow(tmpPath: string, data: Uint8Array | string): void {
  const fd = openSync(
    tmpPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG,
    0o644,
  );
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

function readLocalSyncState(rootDir: string): LocalSyncState {
  const path = join(rootDir, WORKSPACE_SYNC_STATE_FILE);
  const raw = readRegularFileNoFollow(path);
  if (raw === null) return { version: 0, files: [] };
  try {
    const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as Partial<LocalSyncState>;
    if (
      !Number.isInteger(parsed.version) ||
      (parsed.version ?? -1) < 0 ||
      !Array.isArray(parsed.files)
    ) {
      return { version: 0, files: [] };
    }
    const files: WorkspaceSyncFileEntry[] = [];
    for (const item of parsed.files) {
      const checked = workspaceSyncFileEntrySchema.safeParse(item);
      if (!checked.success) return { version: 0, files: [] };
      files.push(checked.data);
    }
    return { version: parsed.version as number, files };
  } catch {
    return { version: 0, files: [] };
  }
}

function writeLocalSyncState(rootDir: string, state: LocalSyncState): void {
  const tmp = join(rootDir, `${WORKSPACE_SYNC_STATE_FILE}.${randomUUID()}.tmp`);
  try {
    writeTempFileNoFollow(tmp, JSON.stringify(state));
    renameSync(tmp, join(rootDir, WORKSPACE_SYNC_STATE_FILE));
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isContainedNonSymlinkTarget(rootReal: string, relPath: string): string | null {
  if (!isSafeWorkspaceSyncPath(relPath) || isWorkspaceSyncExcluded(relPath, false)) return null;
  const parts = relPath.split('/');
  let cursor = rootReal;
  for (let i = 0; i < parts.length; i++) {
    const segment = parts[i] ?? '';
    cursor = resolve(cursor, segment);
    if (!cursor.startsWith(rootReal + sep)) return null;
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (st !== undefined) {
      if (st.isSymbolicLink()) return null;
      const isDir = i < parts.length - 1;
      if (isDir && !st.isDirectory()) return null;
      if (!isDir && !st.isFile()) return null;
    }
  }
  return cursor;
}

function ensureRealParentDir(rootReal: string, fileTarget: string): boolean {
  const parent = dirname(fileTarget);
  if (parent !== rootReal && !parent.startsWith(rootReal + sep)) return false;
  mkdirSync(parent, { recursive: true });
  const relParent = relative(rootReal, parent);
  if (relParent !== '') {
    let cursor = rootReal;
    for (const part of relParent.split(sep)) {
      cursor = resolve(cursor, part);
      const st = lstatSync(cursor);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    }
  }
  const parentReal = realpathSync(parent);
  return parentReal === rootReal || parentReal.startsWith(rootReal + sep);
}

export async function pullWorkspaceSnapshot(
  client: WorkspaceSyncClient,
  conversationId: string,
  rootDir: string,
  signal?: AbortSignal,
): Promise<{ version: number; downloaded: number }> {
  mkdirSync(rootDir, { recursive: true });
  const rootReal = realpathSync(rootDir);
  const local = readLocalSyncState(rootReal);
  const remote = await client.getWorkspaceManifest(conversationId, signal);
  if (remote.version === local.version) {
    return { version: remote.version, downloaded: 0 };
  }

  const remoteByPath = new Map(remote.files.map((entry) => [entry.path, entry]));
  for (const prev of local.files) {
    if (remoteByPath.has(prev.path)) continue;
    const victim = isContainedNonSymlinkTarget(rootReal, prev.path);
    if (victim !== null && existsSync(victim)) {
      rmSync(victim, { force: true });
    }
  }

  let downloaded = 0;
  const applied: WorkspaceSyncFileEntry[] = [];
  for (const entry of remote.files) {
    const dest = isContainedNonSymlinkTarget(rootReal, entry.path);
    if (dest === null) continue;
    if (entry.sizeBytes > WORKSPACE_SYNC_MAX_FILE_BYTES) continue;

    let upToDate = false;
    const existingBytes = readRegularFileNoFollow(dest, WORKSPACE_SYNC_MAX_FILE_BYTES);
    if (
      existingBytes !== null &&
      existingBytes.byteLength === entry.sizeBytes &&
      sha256Hex(existingBytes) === entry.sha256
    ) {
      upToDate = true;
    }

    if (!upToDate) {
      const bytes = await client.getWorkspaceBlob(conversationId, entry.sha256, signal);
      if (bytes.byteLength > WORKSPACE_SYNC_MAX_FILE_BYTES) continue;
      if (sha256Hex(bytes) !== entry.sha256) continue;
      if (!ensureRealParentDir(rootReal, dest)) continue;
      const tmp = join(dirname(dest), `.cairn-dl-${randomUUID()}.tmp`);
      try {
        writeTempFileNoFollow(tmp, bytes);
        renameSync(tmp, dest);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
      downloaded += 1;
    }

    const st = lstatSync(dest, { throwIfNoEntry: false });
    if (st === undefined || st.isSymbolicLink() || !st.isFile()) continue;
    applied.push({
      path: entry.path,
      sha256: entry.sha256,
      sizeBytes: st.size,
      mtimeMs: Math.max(0, Math.trunc(st.mtimeMs)),
    });
  }

  applied.sort((a, b) => a.path.localeCompare(b.path));
  writeLocalSyncState(rootReal, { version: remote.version, files: applied });
  return { version: remote.version, downloaded };
}

function scanWorkspace(rootReal: string): {
  entries: WorkspaceSyncFileEntry[];
  contentByDigest: Map<string, Uint8Array>;
} {
  const entries: WorkspaceSyncFileEntry[] = [];
  const contentByDigest = new Map<string, Uint8Array>();
  let totalBytes = 0;

  const visit = (dirAbs: string, relPrefix: string): void => {
    const children = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const child of children) {
      if (entries.length >= WORKSPACE_SYNC_MAX_FILES) return;
      const rel = relPrefix === '' ? child.name : `${relPrefix}/${child.name}`;
      const abs = join(dirAbs, child.name);
      const st = lstatSync(abs, { throwIfNoEntry: false });
      if (st === undefined || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (isWorkspaceSyncExcluded(rel, true)) continue;
        visit(abs, rel);
        continue;
      }
      if (!st.isFile()) continue;
      if (!isSafeWorkspaceSyncPath(rel) || isWorkspaceSyncExcluded(rel, false)) continue;
      if (st.size > WORKSPACE_SYNC_MAX_FILE_BYTES) continue;
      if (totalBytes + st.size > WORKSPACE_SYNC_MAX_TOTAL_BYTES) continue;

      const bytes = readRegularFileNoFollow(abs, WORKSPACE_SYNC_MAX_FILE_BYTES);
      if (bytes === null) continue;
      if (totalBytes + bytes.byteLength > WORKSPACE_SYNC_MAX_TOTAL_BYTES) continue;
      const sha256 = sha256Hex(bytes);
      const mtimeMs = Math.max(0, Math.trunc(st.mtimeMs));
      totalBytes += bytes.byteLength;
      entries.push({ path: rel, sha256, sizeBytes: bytes.byteLength, mtimeMs });
      if (!contentByDigest.has(sha256)) {
        contentByDigest.set(sha256, bytes);
      }
    }
  };

  visit(rootReal, '');
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return { entries, contentByDigest };
}

function manifestsEqual(
  a: readonly WorkspaceSyncFileEntry[],
  b: readonly WorkspaceSyncFileEntry[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (
      left === undefined ||
      right === undefined ||
      left.path !== right.path ||
      left.sha256 !== right.sha256 ||
      left.sizeBytes !== right.sizeBytes
    ) {
      return false;
    }
  }
  return true;
}

export async function pushWorkspaceSnapshot(
  client: WorkspaceSyncClient,
  conversationId: string,
  rootDir: string,
  signal?: AbortSignal,
): Promise<{ version: number; uploaded: number; conflict: boolean }> {
  if (!existsSync(rootDir)) {
    return { version: 0, uploaded: 0, conflict: false };
  }
  const rootReal = realpathSync(rootDir);
  const local = readLocalSyncState(rootReal);
  const { entries, contentByDigest } = scanWorkspace(rootReal);
  if (manifestsEqual(local.files, entries)) {
    return { version: local.version, uploaded: 0, conflict: false };
  }

  const uniqueDigests = [...new Set(entries.map((entry) => entry.sha256))];
  const { missing } =
    uniqueDigests.length > 0
      ? await client.missingWorkspaceBlobs(conversationId, uniqueDigests, signal)
      : { missing: [] };

  let uploaded = 0;
  for (const digest of missing) {
    const bytes = contentByDigest.get(digest);
    if (bytes === undefined) continue;
    await client.putWorkspaceBlob(conversationId, digest, bytes, signal);
    uploaded += 1;
  }

  const committed = await client.commitWorkspaceManifest(
    conversationId,
    { expectedVersion: local.version, files: entries },
    signal,
  );
  if (committed.conflict) {
    return { version: committed.currentVersion, uploaded, conflict: true };
  }
  writeLocalSyncState(rootReal, { version: committed.version, files: entries });
  return { version: committed.version, uploaded, conflict: false };
}
