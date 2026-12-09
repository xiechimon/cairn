import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  CONSOLIDATION_FILE_EXCERPT_CHARS,
  CONSOLIDATION_INDEX_MAX_BYTES,
  CONSOLIDATION_INDEX_MAX_LINES,
  CONSOLIDATION_MAX_EDITS,
  CONSOLIDATION_SOURCE,
  MEMORY_INDEX_TITLE,
  type MemoryConsolidationRecord,
  type MemoryConsolidationStatus,
  redactSecrets,
} from '@cairn/shared';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { type MemoryConsolidationDroppedFile, memoryConsolidation } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import {
  copyMemoryScopeFiles,
  copyProtectedLines,
  listMemoryScope,
  MEMORY_LINE_BREAK_RE,
  MEMORY_TRAILING_LINE_BREAK_RE,
  type MemoryDiskFile,
  type MemoryScope,
  memoryLineHash,
  memoryLineRef,
  memoryRootHash,
  memoryScopeRoot,
  normalizeMemoryDocumentPath,
  parseMemoryLineRef,
  protectedMemoryLineHashes,
  readMemoryDocument,
  redactMemorySecrets,
  splitMemoryLines,
} from './memory-file-layout.js';
import { writeMemoryDocumentAtomic } from './memory-files.js';
import { reconcileMemoryFts } from './memory-index.js';
import { memoryDocumentStableId } from './memory-tools-vnext.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export const CONSOLIDATION_RETENTION_ROWS = 10;
export const CONSOLIDATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const CONSOLIDATION_MAX_LINE_LOSS_SHARE = 0.25;
export const CONSOLIDATION_MAX_BYTE_LOSS_SHARE = 0.25;

export class ConsolidationStale extends Error {
  constructor(message = 'memory changed while the consolidation ran') {
    super(message);
  }
}

export interface EvidenceMessage {
  role: string;
  text: string;
  at: number;
}

export interface CapturedFile {
  id: string;
  title: string;
  path: string;
  version: string;
  content: string;
  source: string | null;
}

export interface ConsolidationCapture {
  teamId: string;
  projectId: string | null;
  agentId: string;
  indexId: string;
  indexVersion: string;
  indexText: string;
  files: CapturedFile[];
  evidence: EvidenceMessage[];
  rootHash: string;
  protectedLines: Record<string, string[]>;
}

export interface SafeModelOp {
  op: 'merge' | 'retire' | 'demote';
  refs: string[];
  path?: string;
  text?: string;
  destination?: string;
  evidence: string[];
  why: string;
}

export interface ModelEdit extends SafeModelOp {}
export type ModelDrop = never;

export interface ConsolidationEditRecord {
  kind: 'merge' | 'retire' | 'demote';
  path: string;
  refs: string[];
  before: string;
  after: string;
  destination?: string;
  evidence: string[];
  why: string;
}

export interface ConsolidationPlan {
  text: string;
  edits: ConsolidationEditRecord[];
  drops: MemoryConsolidationDroppedFile[];
  files: Record<string, string>;
  beforeFiles: Record<string, string>;
  removedLines: number;
  removedBytes: number;
}

interface ConsolidationDeps {
  db: Db;
  dataDir: string;
}

function scopeOf(input: { teamId: string; projectId: string | null }): MemoryScope {
  return { teamId: input.teamId, projectId: input.projectId };
}

function curated(files: readonly MemoryDiskFile[]): MemoryDiskFile[] {
  return files.filter((file) => file.kind === 'index' || file.kind === 'topic');
}

function scopedFiles(dataDir: string, scope: MemoryScope): MemoryDiskFile[] {
  return curated(listMemoryScope(dataDir, scope));
}

function rootHash(dataDir: string, scope: MemoryScope): string {
  return memoryRootHash(scopedFiles(dataDir, scope));
}

const textOrEmpty = (value: unknown) => (typeof value === 'string' ? value : '');
const reasonOf = (value: unknown) =>
  textOrEmpty(value)
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .slice(0, 300);

function answerJson(raw: string): unknown {
  const fenced = /^```\w*\n([\s\S]*?)\n```$/.exec(raw.trim());
  try {
    return JSON.parse((fenced?.[1] ?? raw).trim());
  } catch {
    throw new Error('consolidation answer is not JSON');
  }
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out = value.filter((entry): entry is string => typeof entry === 'string' && entry !== '');
  return out.length === value.length ? out : null;
}

export function parseConsolidationAnswer(raw: string): {
  edits: SafeModelOp[];
  dropFiles: ModelDrop[];
} {
  const answer = answerJson(raw);
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
    throw new Error('consolidation answer is not an object');
  }
  const record = answer as Record<string, unknown>;
  const rawEdits = Array.isArray(record.edits)
    ? record.edits
    : Array.isArray(record.ops)
      ? record.ops
      : [];
  const edits: SafeModelOp[] = [];
  for (const entry of rawEdits) {
    if (entry === null || typeof entry !== 'object')
      throw new Error('consolidation op is not an object');
    const edit = entry as Record<string, unknown>;
    const op = edit.op ?? edit.kind;
    if (op !== 'merge' && op !== 'retire' && op !== 'demote') {
      throw new Error('consolidation accepts only merge, retire, and demote ops');
    }
    const refs = stringArray(edit.refs ?? edit.lines);
    if (
      refs === null ||
      refs.length === 0 ||
      refs.some((ref) => parseMemoryLineRef(ref) === null)
    ) {
      throw new Error('consolidation op refs must be L<n>#<hash> references');
    }
    const evidence = stringArray(edit.evidence) ?? [];
    const path = typeof edit.path === 'string' ? normalizeMemoryDocumentPath(edit.path) : undefined;
    const destination =
      typeof edit.destination === 'string'
        ? normalizeMemoryDocumentPath(edit.destination)
        : typeof edit.destinationPath === 'string'
          ? normalizeMemoryDocumentPath(edit.destinationPath)
          : undefined;
    edits.push({
      op,
      refs: [...new Set(refs)],
      ...(path !== undefined ? { path } : {}),
      ...(typeof edit.text === 'string'
        ? { text: edit.text }
        : typeof edit.replacement === 'string'
          ? { text: edit.replacement }
          : {}),
      ...(destination !== undefined ? { destination } : {}),
      evidence,
      why: reasonOf(edit.why),
    });
  }
  if (Array.isArray(record.dropFiles) && record.dropFiles.length > 0) {
    throw new Error('dropFiles is not a safe consolidation op');
  }
  return { edits, dropFiles: [] };
}

function captureFile(scope: MemoryScope, file: MemoryDiskFile): CapturedFile {
  return {
    id: memoryDocumentStableId(scope, file.relPath),
    title: file.title,
    path: file.relPath,
    version: file.sha256,
    content: file.content,
    source: CONSOLIDATION_SOURCE,
  };
}

export function captureMemory(
  deps: ConsolidationDeps,
  scope: { teamId: string; agentId: string; projectId: string | null },
  evidence: EvidenceMessage[],
): ConsolidationCapture | null {
  reconcileMemoryFts(deps.db, deps.dataDir, { teamId: scope.teamId });
  const memoryScope = scopeOf(scope);
  const files = scopedFiles(deps.dataDir, memoryScope);
  const index = files.find((file) => file.kind === 'index');
  if (index === undefined) return null;
  const root = memoryScopeRoot(deps.dataDir, memoryScope);
  const protectedLines: Record<string, string[]> = {};
  for (const file of files) {
    const hashes = [...protectedMemoryLineHashes(root, file.relPath)];
    if (hashes.length > 0) protectedLines[file.relPath] = hashes;
  }
  return {
    teamId: scope.teamId,
    projectId: scope.projectId,
    agentId: scope.agentId,
    indexId: memoryDocumentStableId(memoryScope, MEMORY_INDEX_TITLE),
    indexVersion: index.sha256,
    indexText: index.content,
    files: files
      .filter((file) => file.kind === 'topic')
      .map((file) => captureFile(memoryScope, file)),
    evidence,
    rootHash: memoryRootHash(files),
    protectedLines,
  };
}

function annotated(text: string): string {
  if (text === '') return '(empty)';
  return splitMemoryLines(text)
    .map((line, index) => `${memoryLineRef(index + 1, line)} ${line}`)
    .join('\n');
}

export function consolidationPrompt(
  capture: ConsolidationCapture,
  head: string,
  previous: MemoryConsolidationRecord | null = null,
): string {
  const files =
    capture.files.length === 0
      ? '(none)'
      : capture.files
          .map((file) => {
            const excerpt = file.content.slice(0, CONSOLIDATION_FILE_EXCERPT_CHARS);
            const size = Buffer.byteLength(file.content);
            return `--- ${file.path} (${size} bytes)\n${annotated(excerpt)}${size > excerpt.length ? '\n(truncated)' : ''}`;
          })
          .join('\n');
  const evidence =
    capture.evidence.length === 0
      ? '(no recent messages in this scope)'
      : [
          '```',
          capture.evidence
            .map(
              (message, index) =>
                `[${index + 1}] ${message.role === 'user' ? '用户' : '总管'}：${message.text}`,
            )
            .join('\n'),
          '```',
        ].join('\n');
  const lastPass =
    previous === null
      ? ''
      : previous.undoneAt === null
        ? `\nPrevious pass (${previous.status}): ${previous.summary}`
        : `\nPrevious pass: the user undid it, so do not repeat these edits:\n${previous.edits
            .slice(0, 6)
            .map((edit) => `${edit.kind} ${edit.lines.join(',')}: ${edit.after || edit.before}`)
            .join('\n')}`;
  return `${head}

Scope: ${capture.projectId === null ? 'team' : capture.projectId}
Index budget: ${CONSOLIDATION_INDEX_MAX_LINES} lines, ${CONSOLIDATION_INDEX_MAX_BYTES} bytes. Current: ${splitMemoryLines(capture.indexText).length} lines, ${Buffer.byteLength(capture.indexText)} bytes.

Return JSON only: {"edits":[{"op":"merge|retire|demote","path":"MEMORY.md","refs":["L<n>#<hash>"],"text":"optional replacement","destination":"memory/topic.md for demote","evidence":["message or file evidence"],"why":"short reason"}]}
Only merge, retire, and demote are accepted. Every ref must copy the exact L<n>#<hash> annotation below. Owner-protected lines must not be retired or destructively merged. The whole batch is rejected if it removes more than 25% of lines or bytes.

Annotated MEMORY.md:
${annotated(capture.indexText)}

Memory files:
${files}

Recent messages:
${evidence}${lastPass}`;
}

export type PlanResult = { ok: true; plan: ConsolidationPlan } | { ok: false; why: string };

interface ResolvedRef {
  path: string;
  index: number;
  text: string;
  ref: string;
}

function resolveOpRefs(
  contents: ReadonlyMap<string, string>,
  op: SafeModelOp,
): ResolvedRef[] | string {
  const path = normalizeMemoryDocumentPath(op.path ?? MEMORY_INDEX_TITLE);
  const text = contents.get(path);
  if (text === undefined) return `memory file ${path} does not exist`;
  const lines = splitMemoryLines(text);
  const resolved: ResolvedRef[] = [];
  for (const ref of op.refs) {
    const parsed = parseMemoryLineRef(ref);
    if (parsed === null) return `malformed line reference ${ref}`;
    const line = lines[parsed.line - 1];
    if (line === undefined) return `line ${parsed.line} does not exist in ${path}`;
    if (memoryLineHash(line) !== parsed.hash) return `line reference ${ref} does not match ${path}`;
    resolved.push({ path, index: parsed.line - 1, text: line, ref });
  }
  return resolved;
}

function protectedRef(capture: ConsolidationCapture, ref: ResolvedRef): boolean {
  return (capture.protectedLines[ref.path] ?? []).includes(memoryLineHash(ref.text));
}

function insertionDestination(destination: string): string {
  const normalized = normalizeMemoryDocumentPath(destination);
  if (!normalized.startsWith('memory/') || normalized === MEMORY_INDEX_TITLE) {
    throw new HttpError(400, `invalid demote destination ${destination}`);
  }
  return normalized;
}

function validateReplacement(text: string | undefined): string | null {
  const raw = (text ?? '').trim();
  if (raw === '' || MEMORY_LINE_BREAK_RE.test(raw)) return null;
  return redactMemorySecrets(raw).value.trim();
}

export function planConsolidation(
  capture: Pick<ConsolidationCapture, 'indexText' | 'files' | 'evidence' | 'protectedLines'>,
  answer: { edits: SafeModelOp[] },
): PlanResult {
  const contents = new Map<string, string>([[MEMORY_INDEX_TITLE, capture.indexText]]);
  for (const file of capture.files) contents.set(file.path, file.content);
  if (capture.indexText.trim() === '') return { ok: false, why: 'the index is empty' };
  const edits = answer.edits.slice(0, CONSOLIDATION_MAX_EDITS);
  if (edits.length === 0) return { ok: false, why: '' };
  const used = new Set<string>();
  const removed = new Map<string, Set<number>>();
  const insertions = new Map<string, Map<number, string[]>>();
  const demoted = new Map<string, string[]>();
  const recorded: ConsolidationEditRecord[] = [];
  const markRemoved = (path: string, index: number) => {
    const set = removed.get(path) ?? new Set<number>();
    set.add(index);
    removed.set(path, set);
  };
  const addInsertion = (path: string, index: number, text: string) => {
    const forFile = insertions.get(path) ?? new Map<number, string[]>();
    forFile.set(index, [...(forFile.get(index) ?? []), text]);
    insertions.set(path, forFile);
  };
  for (const op of edits) {
    const path = normalizeMemoryDocumentPath(op.path ?? MEMORY_INDEX_TITLE);
    const resolved = resolveOpRefs(contents, { ...op, path });
    if (typeof resolved === 'string') return { ok: false, why: resolved };
    if (resolved.some((ref) => used.has(`${ref.path}:${ref.ref}`))) {
      return { ok: false, why: 'two ops name the same line' };
    }
    for (const ref of resolved) used.add(`${ref.path}:${ref.ref}`);
    if (op.op === 'merge' && resolved.length < 2)
      return { ok: false, why: 'merge needs two or more refs' };
    if (
      (op.op === 'merge' || op.op === 'retire') &&
      resolved.some((ref) => protectedRef(capture as ConsolidationCapture, ref))
    ) {
      return { ok: false, why: 'owner-protected memory cannot be retired or destructively merged' };
    }
    if (op.op === 'retire' && op.evidence.length === 0) {
      return { ok: false, why: 'retire needs evidence refs' };
    }
    let replacement = '';
    if (op.op === 'merge' || op.op === 'demote') {
      replacement = validateReplacement(op.text) ?? '';
      if (op.op === 'merge' && replacement === '')
        return { ok: false, why: 'merge needs one replacement line' };
    }
    if (op.op === 'demote') {
      if (op.destination === undefined)
        return { ok: false, why: 'demote needs a destination memory file' };
      const destination = insertionDestination(op.destination);
      if (destination === path) return { ok: false, why: 'demote destination equals its source' };
      const moved = resolved.map((ref) => ref.text);
      demoted.set(destination, [...(demoted.get(destination) ?? []), ...moved]);
      if (replacement === '')
        replacement = `- [${destination.slice('memory/'.length)}](${encodeURIComponent(destination)})`;
    }
    const first = Math.min(...resolved.map((ref) => ref.index));
    for (const ref of resolved) markRemoved(path, ref.index);
    if (replacement !== '') addInsertion(path, first, replacement);
    const before = resolved
      .slice()
      .sort((a, b) => a.index - b.index)
      .map((ref) => ref.text)
      .join('\n');
    recorded.push({
      kind: op.op,
      path,
      refs: op.refs,
      before,
      after: replacement,
      ...(op.destination !== undefined
        ? { destination: insertionDestination(op.destination) }
        : {}),
      evidence: op.evidence,
      why: op.why,
    });
  }
  const beforeFiles: Record<string, string> = Object.fromEntries(contents);
  const afterFiles: Record<string, string> = {};
  const touched = new Set([...contents.keys(), ...demoted.keys()]);
  for (const path of touched) {
    const before = contents.get(path) ?? '';
    const lines = before === '' ? [] : splitMemoryLines(before);
    const removedLines = removed.get(path) ?? new Set<number>();
    const inserts = insertions.get(path) ?? new Map<number, string[]>();
    const next: string[] = [];
    for (const [index, line] of lines.entries()) {
      if (inserts.has(index)) next.push(...(inserts.get(index) ?? []));
      if (!removedLines.has(index)) next.push(line);
    }
    let content = next.join('\n');
    const additions = demoted.get(path) ?? [];
    if (additions.length > 0)
      content = `${content.replace(MEMORY_TRAILING_LINE_BREAK_RE, '')}${content === '' ? '' : '\n'}${additions.join('\n')}`;
    afterFiles[path] = content;
  }
  const beforeEntries = Object.entries(beforeFiles);
  const afterEntries = Object.entries(afterFiles).filter(([, content]) => content !== '');
  const countLines = (entries: [string, string][]) =>
    entries.reduce((sum, [, text]) => sum + (text === '' ? 0 : splitMemoryLines(text).length), 0);
  const countBytes = (entries: [string, string][]) =>
    entries.reduce((sum, [, text]) => sum + Buffer.byteLength(text), 0);
  const beforeLineCount = countLines(beforeEntries);
  const beforeByteCount = countBytes(beforeEntries);
  const afterLineCount = countLines(afterEntries);
  const afterByteCount = countBytes(afterEntries);
  const removedLines = Math.max(0, beforeLineCount - afterLineCount);
  const removedBytes = Math.max(0, beforeByteCount - afterByteCount);
  if (beforeLineCount > 0 && removedLines / beforeLineCount > CONSOLIDATION_MAX_LINE_LOSS_SHARE) {
    return { ok: false, why: 'the batch would remove more than 25% of memory lines' };
  }
  if (beforeByteCount > 0 && removedBytes / beforeByteCount > CONSOLIDATION_MAX_BYTE_LOSS_SHARE) {
    return { ok: false, why: 'the batch would remove more than 25% of memory bytes' };
  }
  const nextIndex = afterFiles[MEMORY_INDEX_TITLE] ?? '';
  if (nextIndex.trim() === '') return { ok: false, why: 'the index would be empty' };
  if (recorded.length === 0) return { ok: false, why: '' };
  return {
    ok: true,
    plan: {
      text: nextIndex,
      edits: recorded,
      drops: [],
      files: afterFiles,
      beforeFiles,
      removedLines,
      removedBytes,
    },
  };
}

export interface RecordMeta {
  teamId: string;
  agentId: string;
  projectId: string | null;
  status: MemoryConsolidationStatus;
  summary: string;
  provider: string | null;
  modelId: string | null;
  startedAt: number;
  beforeText: string;
  afterText: string;
  edits: unknown[];
  dropFiles: MemoryConsolidationDroppedFile[];
}

function prune(db: Db | Tx, teamId: string, projectId: string | null) {
  const rows = db
    .select({
      id: memoryConsolidation.id,
      status: memoryConsolidation.status,
      startedAt: memoryConsolidation.startedAt,
    })
    .from(memoryConsolidation)
    .where(
      and(
        eq(memoryConsolidation.teamId, teamId),
        projectId === null
          ? isNull(memoryConsolidation.projectId)
          : eq(memoryConsolidation.projectId, projectId),
      ),
    )
    .orderBy(desc(memoryConsolidation.startedAt))
    .all();
  const cutoff = nowMs() - CONSOLIDATION_RETENTION_MS;
  const newestApplied = rows.find((row) => row.status === 'applied')?.id ?? null;
  const limit =
    newestApplied === null ? CONSOLIDATION_RETENTION_ROWS : CONSOLIDATION_RETENTION_ROWS - 1;
  let others = 0;
  const stale = rows.filter((row) => {
    if (row.id === newestApplied) return false;
    if (others >= limit || row.startedAt < cutoff) return true;
    others += 1;
    return false;
  });
  for (const row of stale)
    db.delete(memoryConsolidation).where(eq(memoryConsolidation.id, row.id)).run();
}

function insertRecord(
  db: Db | Tx,
  meta: RecordMeta,
  id = newRecordId(),
): MemoryConsolidationRecord {
  const row = db
    .insert(memoryConsolidation)
    .values({
      id,
      teamId: meta.teamId,
      agentId: meta.agentId,
      projectId: meta.projectId,
      status: meta.status,
      summary: meta.summary,
      provider: meta.provider,
      modelId: meta.modelId,
      edits: meta.edits as never,
      dropFiles: meta.dropFiles,
      beforeText: meta.beforeText,
      afterText: meta.afterText,
      startedAt: meta.startedAt,
      finishedAt: nowMs(),
      undoneAt: null,
    })
    .returning()
    .get();
  return toRecord(row);
}

function toRecord(row: typeof memoryConsolidation.$inferSelect): MemoryConsolidationRecord {
  return {
    id: row.id,
    teamId: row.teamId,
    projectId: row.projectId,
    status: row.status,
    summary: row.summary,
    provider: row.provider,
    modelId: row.modelId,
    edits: row.edits,
    dropFiles: row.dropFiles.map((drop) => {
      const { title, memoryId, why } = drop;
      return { title, memoryId, why };
    }),
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    undoneAt: row.undoneAt,
  };
}

export function recordConsolidation(
  db: Db,
  meta: RecordMeta & { status: 'empty' | 'rejected' },
): MemoryConsolidationRecord {
  return db.transaction((tx) => {
    const record = insertRecord(tx, meta);
    prune(tx, meta.teamId, meta.projectId);
    return record;
  });
}

function undoRoot(dataDir: string, scope: MemoryScope, runId: string): string {
  return join(memoryScopeRoot(dataDir, scope), '.consolidation-undo', runId);
}

function writeRunJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  writeFileSync(
    path,
    `${redactMemorySecrets(JSON.stringify(redactSecrets(value).value, null, 2)).value}\n`,
    {
      encoding: 'utf8',
      mode: 0o600,
    },
  );
  chmodSync(path, 0o600);
}

function copyProtectionIfPresent(sourceRoot: string, undoBeforeRoot: string): void {
  const protection = join(sourceRoot, '.memory-protection.json');
  if (!existsSync(protection)) return;
  mkdirSync(undoBeforeRoot, { recursive: true, mode: 0o700 });
  const target = join(undoBeforeRoot, '.memory-protection.json');
  writeFileSync(target, readFileSync(protection, 'utf8'), { encoding: 'utf8', mode: 0o600 });
  chmodSync(target, 0o600);
}

function pruneUndoDirs(root: string): void {
  const parent = join(root, '.consolidation-undo');
  if (!existsSync(parent)) return;
  const cutoff = nowMs() - CONSOLIDATION_RETENTION_MS;
  const entries = readdirSync(parent, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const path = join(parent, entry.name);
      return { path, at: Math.round(statSync(path).mtimeMs) };
    })
    .sort((a, b) => b.at - a.at);
  for (const [index, entry] of entries.entries()) {
    if (index < CONSOLIDATION_RETENTION_ROWS && entry.at >= cutoff) continue;
    rmSync(entry.path, { recursive: true, force: true });
  }
}

export function applyConsolidation(
  deps: ConsolidationDeps,
  capture: ConsolidationCapture,
  plan: ConsolidationPlan,
  meta: Omit<RecordMeta, 'status' | 'summary' | 'beforeText' | 'afterText' | 'edits' | 'dropFiles'>,
): MemoryConsolidationRecord {
  const scope = scopeOf(capture);
  const beforeHash = rootHash(deps.dataDir, scope);
  if (beforeHash !== capture.rootHash) throw new ConsolidationStale();
  const runId = newRecordId();
  const root = memoryScopeRoot(deps.dataDir, scope);
  const undoDir = undoRoot(deps.dataDir, scope, runId);
  const beforeRoot = join(undoDir, 'before');
  const liveFiles = scopedFiles(deps.dataDir, scope);
  mkdirSync(beforeRoot, { recursive: true, mode: 0o700 });
  copyMemoryScopeFiles(liveFiles, beforeRoot);
  copyProtectionIfPresent(root, beforeRoot);
  const afterFiles = Object.entries(plan.files).filter(([path, content]) => {
    void content;
    return path === MEMORY_INDEX_TITLE || path.startsWith('memory/');
  });
  for (const [relPath, content] of afterFiles) {
    const current = readMemoryDocument(deps.dataDir, scope, relPath);
    if (content === '') {
      if (current !== null) {
        writeMemoryDocumentAtomic(deps, {
          scope,
          relPath,
          content: '',
          expectedBaseVersion: current.sha256,
          actor: 'consolidation',
        });
      }
      continue;
    }
    writeMemoryDocumentAtomic(deps, {
      scope,
      relPath,
      content,
      ...(current !== null ? { expectedBaseVersion: current.sha256 } : {}),
      actor: 'consolidation',
    });
  }
  for (const edit of plan.edits) {
    if (edit.kind !== 'demote' || edit.destination === undefined) continue;
    copyProtectedLines(root, edit.path, edit.destination, splitMemoryLines(edit.before));
  }
  const afterHash = rootHash(deps.dataDir, scope);
  writeRunJson(join(undoDir, 'run.json'), {
    version: 1,
    runId,
    teamId: capture.teamId,
    projectId: capture.projectId,
    createdAt: nowMs(),
    beforeHash,
    afterHash,
    ops: plan.edits,
  });
  pruneUndoDirs(root);
  return deps.db.transaction((tx) => {
    const record = insertRecord(
      tx,
      {
        ...meta,
        teamId: capture.teamId,
        projectId: capture.projectId,
        status: 'applied',
        summary: '',
        beforeText: capture.indexText,
        afterText: plan.text,
        edits: plan.edits.map((edit) => ({
          ...edit,
          lines: edit.refs.map((ref) => parseMemoryLineRef(ref)?.line ?? 0),
        })),
        dropFiles: [],
      },
      runId,
    );
    prune(tx, capture.teamId, capture.projectId);
    return record;
  });
}

function readUndoFiles(beforeRoot: string): { relPath: string; content: string }[] {
  if (!existsSync(beforeRoot)) return [];
  const out: { relPath: string; content: string }[] = [];
  const visit = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const relPath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) visit(path, relPath);
      else if (entry.isFile() && !entry.name.startsWith('.'))
        out.push({ relPath, content: readFileSync(path, 'utf8') });
    }
  };
  visit(beforeRoot, '');
  return out.filter(
    (file) => file.relPath === MEMORY_INDEX_TITLE || file.relPath.startsWith('memory/'),
  );
}

function restoreProtectionIfPresent(beforeRoot: string, root: string): void {
  const backup = join(beforeRoot, '.memory-protection.json');
  const live = join(root, '.memory-protection.json');
  if (!existsSync(backup)) return;
  writeFileSync(live, readFileSync(backup, 'utf8'), { encoding: 'utf8', mode: 0o600 });
  chmodSync(live, 0o600);
}

export function undoConsolidation(
  db: Db,
  teamId: string,
  consolidationId: string,
  options: { dataDir?: string } = {},
): MemoryConsolidationRecord {
  const row = db
    .select()
    .from(memoryConsolidation)
    .where(and(eq(memoryConsolidation.id, consolidationId), eq(memoryConsolidation.teamId, teamId)))
    .get();
  if (row === undefined) throw new HttpError(404, `consolidation ${consolidationId}`);
  if (row.status !== 'applied') throw new HttpError(409, 'this pass applied no edits');
  if (row.undoneAt !== null) throw new HttpError(409, 'this pass was already undone');
  if (options.dataDir === undefined)
    throw new HttpError(409, 'memory consolidation undo data is unavailable');
  const scope = scopeOf({ teamId, projectId: row.projectId });
  const undoDir = undoRoot(options.dataDir, scope, consolidationId);
  const runPath = join(undoDir, 'run.json');
  if (!existsSync(runPath)) throw new HttpError(409, 'memory consolidation undo data is gone');
  const run = JSON.parse(readFileSync(runPath, 'utf8')) as { afterHash?: unknown };
  if (typeof run.afterHash !== 'string')
    throw new HttpError(409, 'memory consolidation undo data is corrupt');
  if (rootHash(options.dataDir, scope) !== run.afterHash) {
    throw new HttpError(409, 'memory changed after this pass');
  }
  const beforeRoot = join(undoDir, 'before');
  const beforeFiles = readUndoFiles(beforeRoot);
  if (beforeFiles.length === 0) throw new HttpError(409, 'memory consolidation undo data is gone');
  const root = memoryScopeRoot(options.dataDir, scope);
  const beforePaths = new Set(beforeFiles.map((file) => file.relPath));
  for (const live of scopedFiles(options.dataDir, scope)) {
    if (!beforePaths.has(live.relPath)) unlinkSync(live.absPath);
  }
  copyMemoryScopeFiles(
    beforeFiles.map((file) => {
      const content = file.content;
      const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
      const relPath = normalizeMemoryDocumentPath(file.relPath);
      return {
        docKey: '',
        teamId,
        projectId: row.projectId,
        agentId: null,
        scope: row.projectId === null ? 'team' : 'project',
        relPath,
        absPath: join(root, relPath),
        kind: relPath === MEMORY_INDEX_TITLE ? 'index' : 'topic',
        title: relPath.split('/').at(-1) ?? relPath,
        content,
        sha256,
        size: Buffer.byteLength(content),
        mtimeMs: nowMs(),
        updatedAt: nowMs(),
      } satisfies MemoryDiskFile;
    }),
    root,
  );
  restoreProtectionIfPresent(beforeRoot, root);
  reconcileMemoryFts(db, options.dataDir, { teamId });
  const undoneAt = nowMs();
  db.update(memoryConsolidation).set({ undoneAt }).where(eq(memoryConsolidation.id, row.id)).run();
  return toRecord({ ...row, undoneAt });
}

export function listConsolidations(
  db: Db,
  teamId: string,
  projectId: string | null,
  limit = CONSOLIDATION_RETENTION_ROWS,
): MemoryConsolidationRecord[] {
  return db
    .select()
    .from(memoryConsolidation)
    .where(
      and(
        eq(memoryConsolidation.teamId, teamId),
        projectId === null
          ? isNull(memoryConsolidation.projectId)
          : eq(memoryConsolidation.projectId, projectId),
      ),
    )
    .orderBy(desc(memoryConsolidation.startedAt))
    .limit(limit)
    .all()
    .map(toRecord);
}

export function lastConsolidationAt(
  db: Db,
  teamId: string,
  projectId: string | null,
): { startedAt: number; finishedAt: number } | null {
  const row = db
    .select({
      startedAt: memoryConsolidation.startedAt,
      finishedAt: memoryConsolidation.finishedAt,
    })
    .from(memoryConsolidation)
    .where(
      and(
        eq(memoryConsolidation.teamId, teamId),
        projectId === null
          ? isNull(memoryConsolidation.projectId)
          : eq(memoryConsolidation.projectId, projectId),
      ),
    )
    .orderBy(desc(memoryConsolidation.startedAt))
    .get();
  return row ?? null;
}

export function memoryChangedAfter(
  deps: ConsolidationDeps,
  scope: { teamId: string; agentId: string; projectId: string | null },
  after: number,
): number | null {
  const changed = scopedFiles(deps.dataDir, scopeOf(scope))
    .map((file) => file.updatedAt)
    .filter((updatedAt) => updatedAt > after)
    .sort((a, b) => b - a)[0];
  return changed ?? null;
}

export function entryCount(
  deps: ConsolidationDeps,
  scope: { teamId: string; agentId: string; projectId: string | null },
): number {
  const files = scopedFiles(deps.dataDir, scopeOf(scope));
  const index = files.find((file) => file.kind === 'index');
  const lines = splitMemoryLines(index?.content ?? '').filter((line) => line.trim() !== '').length;
  return lines + files.filter((file) => file.kind === 'topic').length;
}

export type ConsolidationModelRunner = (prompt: string) => string | Promise<string>;

export async function runMemoryConsolidation(
  deps: ConsolidationDeps,
  input: {
    scope: { teamId: string; agentId: string; projectId: string | null };
    evidence: EvidenceMessage[];
    runner: ConsolidationModelRunner;
    promptHead: string;
    provider?: string | null;
    modelId?: string | null;
  },
): Promise<MemoryConsolidationRecord> {
  const startedAt = nowMs();
  const capture = captureMemory(deps, input.scope, input.evidence);
  if (capture === null) throw new HttpError(404, 'memory scope');
  const raw = await input.runner(consolidationPrompt(capture, input.promptHead));
  const answer = parseConsolidationAnswer(raw);
  const planned = planConsolidation(capture, answer);
  const meta = {
    teamId: input.scope.teamId,
    agentId: input.scope.agentId,
    projectId: input.scope.projectId,
    provider: input.provider ?? null,
    modelId: input.modelId ?? null,
    startedAt,
  };
  if (!planned.ok) {
    return recordConsolidation(deps.db, {
      ...meta,
      status: planned.why === '' ? 'empty' : 'rejected',
      summary: planned.why,
      beforeText: capture.indexText,
      afterText: planned.why === '' ? capture.indexText : '',
      edits: [],
      dropFiles: [],
    });
  }
  return applyConsolidation(deps, capture, planned.plan, meta);
}
