import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import {
  isSafeWorkspaceSyncPath,
  isWorkspaceSyncExcluded,
  WORKSPACE_FILE_LIMIT,
  WORKSPACE_SYNC_MAX_FILE_BYTES,
  WORKSPACE_SYNC_MAX_FILES,
  WORKSPACE_SYNC_MAX_TOTAL_BYTES,
  type WorkspaceFileResult,
  type WorkspaceSyncCommitBody,
  type WorkspaceSyncFileEntry,
  type WorkspaceSyncManifest,
  workspaceFileResultSchema,
  workspaceSyncSha256Schema,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { conversationWorkspaceSnapshot } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';

function assertSafeTeamSegment(teamId: string): void {
  if (teamId.length === 0 || teamId === '.' || teamId === '..' || /[/\\]/.test(teamId)) {
    throw new HttpError(400, 'Invalid workspace blob scope');
  }
}

function blobTeamRoot(attachmentsDir: string, teamId: string): string {
  assertSafeTeamSegment(teamId);
  return resolve(attachmentsDir, 'workspace-blobs', teamId);
}

function blobFilePath(attachmentsDir: string, teamId: string, sha256: string): string {
  if (!workspaceSyncSha256Schema.safeParse(sha256).success) {
    throw new HttpError(400, 'Invalid blob digest');
  }
  const root = blobTeamRoot(attachmentsDir, teamId);
  const path = resolve(root, sha256);
  if (!path.startsWith(root + sep)) {
    throw new HttpError(400, 'Invalid blob path');
  }
  return path;
}

export function getWorkspaceManifest(
  db: Pick<Db, 'select'>,
  teamId: string,
  conversationId: string,
): WorkspaceSyncManifest {
  const row = db
    .select()
    .from(conversationWorkspaceSnapshot)
    .where(
      and(
        eq(conversationWorkspaceSnapshot.conversationId, conversationId),
        eq(conversationWorkspaceSnapshot.teamId, teamId),
      ),
    )
    .get();
  if (row === undefined) {
    return { version: 0, updatedAt: 0, updatedByMachineId: null, files: [] };
  }
  let parsed: WorkspaceSyncFileEntry[] = [];
  try {
    const raw = JSON.parse(row.manifestJson);
    if (Array.isArray(raw)) parsed = raw as WorkspaceSyncFileEntry[];
  } catch {
    parsed = [];
  }
  return {
    version: row.version,
    updatedAt: row.updatedAt,
    updatedByMachineId: row.updatedByMachineId,
    files: parsed,
  };
}

export function findMissingWorkspaceBlobs(
  attachmentsDir: string,
  teamId: string,
  digests: readonly string[],
): string[] {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const digest of digests) {
    if (seen.has(digest)) continue;
    seen.add(digest);
    const path = blobFilePath(attachmentsDir, teamId, digest);
    if (!existsSync(path)) missing.push(digest);
  }
  return missing;
}

export function putWorkspaceBlob(
  attachmentsDir: string,
  teamId: string,
  sha256: string,
  bytes: Uint8Array,
): void {
  if (bytes.byteLength > WORKSPACE_SYNC_MAX_FILE_BYTES) {
    throw new HttpError(413, 'Workspace blob exceeds 5 MiB limit');
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256) {
    throw new HttpError(400, 'Blob content does not match SHA-256 digest');
  }
  const dest = blobFilePath(attachmentsDir, teamId, sha256);
  const root = blobTeamRoot(attachmentsDir, teamId);
  mkdirSync(root, { recursive: true });
  const tmp = resolve(root, `.tmp-${randomUUID()}`);
  writeFileSync(tmp, bytes);
  renameSync(tmp, dest);
}

export function readWorkspaceBlobForConversation(
  db: Pick<Db, 'select'>,
  attachmentsDir: string,
  teamId: string,
  conversationId: string,
  sha256: string,
): Uint8Array | null {
  const dest = blobFilePath(attachmentsDir, teamId, sha256);
  const manifest = getWorkspaceManifest(db, teamId, conversationId);
  if (!manifest.files.some((entry) => entry.sha256 === sha256)) {
    return null;
  }
  if (!existsSync(dest)) return null;
  return new Uint8Array(readFileSync(dest));
}

export function commitWorkspaceManifest(
  db: Db,
  attachmentsDir: string,
  teamId: string,
  conversationId: string,
  machineId: string,
  body: WorkspaceSyncCommitBody,
): { conflict: true; currentVersion: number } | { conflict: false; version: number } {
  if (body.files.length > WORKSPACE_SYNC_MAX_FILES) {
    throw new HttpError(400, 'Workspace file count exceeds 500 limit');
  }
  const seenPaths = new Set<string>();
  let totalBytes = 0;
  for (const entry of body.files) {
    if (!isSafeWorkspaceSyncPath(entry.path) || isWorkspaceSyncExcluded(entry.path, false)) {
      throw new HttpError(400, `Invalid workspace path: ${entry.path}`);
    }
    if (seenPaths.has(entry.path)) {
      throw new HttpError(400, `Duplicate workspace path: ${entry.path}`);
    }
    seenPaths.add(entry.path);
    const dest = blobFilePath(attachmentsDir, teamId, entry.sha256);
    if (!existsSync(dest)) {
      throw new HttpError(400, `Missing workspace blob: ${entry.sha256}`);
    }
    const stat = statSync(dest);
    if (stat.size !== entry.sizeBytes) {
      throw new HttpError(400, `Workspace blob size mismatch for ${entry.path}`);
    }
    totalBytes += entry.sizeBytes;
    if (totalBytes > WORKSPACE_SYNC_MAX_TOTAL_BYTES) {
      throw new HttpError(400, 'Workspace total size exceeds 25 MiB limit');
    }
  }

  const sortedFiles = [...body.files].sort((a, b) => a.path.localeCompare(b.path));
  const manifestJson = JSON.stringify(sortedFiles);
  const updatedAt = nowMs();

  return db.transaction((tx) => {
    const existing = tx
      .select()
      .from(conversationWorkspaceSnapshot)
      .where(eq(conversationWorkspaceSnapshot.conversationId, conversationId))
      .get();
    if (existing !== undefined && existing.teamId !== teamId) {
      throw new HttpError(404, 'Conversation not found');
    }
    const currentVersion = existing?.version ?? 0;
    if (currentVersion !== body.expectedVersion) {
      return { conflict: true as const, currentVersion };
    }
    const nextVersion = body.expectedVersion + 1;
    if (existing === undefined) {
      tx.insert(conversationWorkspaceSnapshot)
        .values({
          conversationId,
          teamId,
          version: nextVersion,
          manifestJson,
          totalBytes,
          fileCount: sortedFiles.length,
          updatedByMachineId: machineId,
          updatedAt,
        })
        .run();
    } else {
      tx.update(conversationWorkspaceSnapshot)
        .set({
          version: nextVersion,
          manifestJson,
          totalBytes,
          fileCount: sortedFiles.length,
          updatedByMachineId: machineId,
          updatedAt,
        })
        .where(eq(conversationWorkspaceSnapshot.conversationId, conversationId))
        .run();
    }
    return { conflict: false as const, version: nextVersion };
  });
}

export function readSyncedWorkspaceFile(
  db: Pick<Db, 'select'>,
  attachmentsDir: string,
  teamId: string,
  conversationId: string,
  path: string,
): WorkspaceFileResult | null {
  if (!isSafeWorkspaceSyncPath(path) || isWorkspaceSyncExcluded(path, false)) return null;
  const manifest = getWorkspaceManifest(db, teamId, conversationId);
  const entry = manifest.files.find((item) => item.path === path);
  if (entry === undefined) return null;
  if (entry.sizeBytes > WORKSPACE_FILE_LIMIT) return { status: 'unsupported' };
  const dest = blobFilePath(attachmentsDir, teamId, entry.sha256);
  if (!existsSync(dest)) return null;
  const bytes = readFileSync(dest);
  if (bytes.byteLength > WORKSPACE_FILE_LIMIT) return { status: 'unsupported' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { status: 'unsupported' };
  }
  const checked = workspaceFileResultSchema.safeParse({ status: 'ok', text });
  return checked.success ? checked.data : { status: 'unsupported' };
}
