import type { Db } from '../db/client.js';
import { HttpError } from '../lib/errors.js';
import {
  type AtomicMemoryWriteResult,
  deleteMemoryDocumentLayout,
  listMemoryVersions,
  MEMORY_TRAILING_LINE_BREAK_RE,
  type MemoryScope,
  memoryScopeRoot,
  memorySnapshotContent,
  memoryTombstoneVersion,
  readMemoryDocument,
  updateMemoryProtection,
  writeMemoryDocumentAtomicLayout,
} from './memory-file-layout.js';
import { removeMemoryFileFromFts, syncMemoryFile } from './memory-index.js';

export * from './memory-file-layout.js';
export { rebuildMemoryIndex, reconcileMemoryFts, searchMemoryFts } from './memory-index.js';

export interface MemoryFileDeps {
  db: Db;
  dataDir: string;
}

export interface MemoryWriteActor {
  actor?: 'coordinator' | 'worker' | 'owner' | 'memory-edit' | 'migration' | 'consolidation';
  protectOwnerRule?: boolean;
}

function ownerWritten(actor: MemoryWriteActor): boolean {
  return (
    actor.protectOwnerRule === true || actor.actor === 'owner' || actor.actor === 'memory-edit'
  );
}

export function writeMemoryDocumentAtomic(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    content: string;
    expectedBaseVersion?: string;
    createOnly?: boolean;
  } & MemoryWriteActor,
): AtomicMemoryWriteResult {
  const result = writeMemoryDocumentAtomicLayout(
    deps.dataDir,
    input.scope,
    input.relPath,
    input.content,
    {
      ...(input.expectedBaseVersion !== undefined
        ? { expectedBaseVersion: input.expectedBaseVersion }
        : {}),
      ...(input.createOnly !== undefined ? { createOnly: input.createOnly } : {}),
    },
  );
  updateMemoryProtection(
    memoryScopeRoot(deps.dataDir, input.scope),
    result.document.relPath,
    result.before?.content ?? null,
    result.document.content,
    ownerWritten(input),
  );
  syncMemoryFile(deps.db, result.document);
  return result;
}

export function replaceMemoryDocument(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    content: string;
    expectedBaseVersion?: string;
  } & MemoryWriteActor,
) {
  return writeMemoryDocumentAtomic(deps, input).document;
}

export function renameMemoryDocument(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    fromRelPath: string;
    toRelPath: string;
    expectedBaseVersion?: string;
  } & MemoryWriteActor,
) {
  const current = readMemoryDocument(deps.dataDir, input.scope, input.fromRelPath);
  if (current === null) throw new HttpError(404, `memory file ${input.fromRelPath}`);
  if (input.expectedBaseVersion !== undefined && current.sha256 !== input.expectedBaseVersion) {
    throw new HttpError(
      409,
      `stale memory base for ${input.fromRelPath}; current ${current.sha256}`,
    );
  }
  if (readMemoryDocument(deps.dataDir, input.scope, input.toRelPath) !== null) {
    throw new HttpError(409, `memory file ${input.toRelPath} already exists`);
  }
  const written = writeMemoryDocumentAtomic(deps, {
    scope: input.scope,
    relPath: input.toRelPath,
    content: current.content,
    createOnly: true,
    actor: input.actor,
    ...(input.protectOwnerRule !== undefined ? { protectOwnerRule: input.protectOwnerRule } : {}),
  }).document;
  deleteMemoryDocument(deps, {
    scope: input.scope,
    relPath: input.fromRelPath,
    expectedBaseVersion: current.sha256,
  });
  return written;
}

export function deleteMemoryDocument(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    expectedBaseVersion?: string;
  } & MemoryWriteActor,
): { before: NonNullable<AtomicMemoryWriteResult['before']>; tombstoneVersion: string } {
  const result = deleteMemoryDocumentLayout(deps.dataDir, input.scope, input.relPath, {
    ...(input.expectedBaseVersion !== undefined
      ? { expectedBaseVersion: input.expectedBaseVersion }
      : {}),
  });
  updateMemoryProtection(
    memoryScopeRoot(deps.dataDir, input.scope),
    input.relPath,
    result.before.content,
    null,
    false,
  );
  removeMemoryFileFromFts(deps.db, input.scope, input.relPath);
  return result;
}

export function appendMemoryJournal(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    month: string;
    entry: string;
  } & MemoryWriteActor,
): AtomicMemoryWriteResult {
  if (!/^\d{4}-\d{2}$/.test(input.month))
    throw new HttpError(400, `invalid journal month ${input.month}`);
  const relPath = `journal/${input.month}.md`;
  const current = readMemoryDocument(deps.dataDir, input.scope, relPath);
  const prefix =
    current === null || current.content === ''
      ? ''
      : `${current.content.replace(MEMORY_TRAILING_LINE_BREAK_RE, '')}\n\n`;
  return writeMemoryDocumentAtomic(deps, {
    scope: input.scope,
    relPath,
    content: `${prefix}${input.entry.replace(MEMORY_TRAILING_LINE_BREAK_RE, '')}\n`,
    ...(input.actor !== undefined ? { actor: input.actor } : {}),
    ...(input.protectOwnerRule !== undefined ? { protectOwnerRule: input.protectOwnerRule } : {}),
  });
}

export function restoreMemorySnapshot(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    sha256: string;
    baseVersion: string;
  } & MemoryWriteActor,
): AtomicMemoryWriteResult {
  const live = readMemoryDocument(deps.dataDir, input.scope, input.relPath);
  const current = live?.sha256 ?? memoryTombstoneVersion(deps.dataDir, input.scope, input.relPath);
  if (current !== input.baseVersion) {
    throw new HttpError(
      409,
      `stale memory base for ${input.relPath}; current ${current ?? 'missing'}`,
    );
  }
  const content = memorySnapshotContent(deps.dataDir, input.scope, input.relPath, input.sha256);
  if (content === null) throw new HttpError(404, `retained memory version ${input.sha256}`);
  return writeMemoryDocumentAtomic(deps, {
    scope: input.scope,
    relPath: input.relPath,
    content,
    ...(live !== null ? { expectedBaseVersion: live.sha256 } : { createOnly: true }),
    ...(input.actor !== undefined ? { actor: input.actor } : {}),
    ...(input.protectOwnerRule !== undefined ? { protectOwnerRule: input.protectOwnerRule } : {}),
  });
}

export function memoryVersions(
  deps: MemoryFileDeps,
  scope: MemoryScope,
  relPath: string,
): ReturnType<typeof listMemoryVersions> {
  return listMemoryVersions(deps.dataDir, scope, relPath);
}
