import { z } from 'zod';

export const WORKSPACE_SYNC_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const WORKSPACE_SYNC_MAX_TOTAL_BYTES = 25 * 1024 * 1024;
export const WORKSPACE_SYNC_MAX_FILES = 500;
export const WORKSPACE_SYNC_STATE_FILE = '.cairn-sync-state.json';

export function isSafeWorkspaceSyncPath(value: string): boolean {
  if (value.length === 0 || value.length > 1024) return false;
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/')) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  const parts = value.split('/');
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..');
}

export const workspaceSyncPathSchema = z.string().min(1).max(1024).refine(isSafeWorkspaceSyncPath);
export const workspaceSyncSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const workspaceSyncFileEntrySchema = z.strictObject({
  path: workspaceSyncPathSchema,
  sha256: workspaceSyncSha256Schema,
  sizeBytes: z.number().int().min(0).max(WORKSPACE_SYNC_MAX_FILE_BYTES),
  mtimeMs: z.number().int().min(0),
});
export type WorkspaceSyncFileEntry = z.infer<typeof workspaceSyncFileEntrySchema>;

export const workspaceSyncManifestSchema = z.strictObject({
  version: z.number().int().min(0),
  updatedAt: z.number().int().min(0),
  updatedByMachineId: z.string().nullable(),
  files: z.array(workspaceSyncFileEntrySchema).max(WORKSPACE_SYNC_MAX_FILES),
});
export type WorkspaceSyncManifest = z.infer<typeof workspaceSyncManifestSchema>;

export const workspaceSyncMissingBlobsBodySchema = z.strictObject({
  digests: z.array(workspaceSyncSha256Schema).max(WORKSPACE_SYNC_MAX_FILES),
});
export type WorkspaceSyncMissingBlobsBody = z.infer<typeof workspaceSyncMissingBlobsBodySchema>;

export const workspaceSyncMissingBlobsResponseSchema = z.strictObject({
  missing: z.array(workspaceSyncSha256Schema),
});
export type WorkspaceSyncMissingBlobsResponse = z.infer<
  typeof workspaceSyncMissingBlobsResponseSchema
>;

export const workspaceSyncCommitBodySchema = z.strictObject({
  expectedVersion: z.number().int().min(0),
  files: z.array(workspaceSyncFileEntrySchema).max(WORKSPACE_SYNC_MAX_FILES),
});
export type WorkspaceSyncCommitBody = z.infer<typeof workspaceSyncCommitBodySchema>;

export const workspaceSyncCommitResponseSchema = z.strictObject({
  ok: z.literal(true),
  version: z.number().int().min(1),
});
export type WorkspaceSyncCommitResponse = z.infer<typeof workspaceSyncCommitResponseSchema>;

export const workspaceSyncConflictResponseSchema = z.strictObject({
  error: z.string(),
  currentVersion: z.number().int().min(0),
});
export type WorkspaceSyncConflictResponse = z.infer<typeof workspaceSyncConflictResponseSchema>;

export const WIP_BUNDLE_MAX_BYTES = 25 * 1024 * 1024;
export const wipGitShaSchema = z.string().regex(/^[0-9a-f]{40,64}$/);

export const wipBundleMetaSchema = z.strictObject({
  version: z.number().int().min(0),
  updatedAt: z.number().int().min(0),
  updatedByMachineId: z.string().nullable(),
  headSha: wipGitShaSchema.nullable(),
  baseSha: wipGitShaSchema.nullable(),
  hasWipCommit: z.boolean(),
  bundleSizeBytes: z.number().int().min(0).max(WIP_BUNDLE_MAX_BYTES),
});
export type WipBundleMeta = z.infer<typeof wipBundleMetaSchema>;

export interface WipBundlePutMeta {
  expectedVersion: number;
  headSha: string;
  baseSha: string | null;
  hasWipCommit: boolean;
}

export const wipBundleCommitResponseSchema = z.strictObject({
  ok: z.literal(true),
  version: z.number().int().min(1),
});
export type WipBundleCommitResponse = z.infer<typeof wipBundleCommitResponseSchema>;
