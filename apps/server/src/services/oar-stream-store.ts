import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  type OarSessionKind,
  type OarSessionStatus,
  type RecordStream,
  redactSecrets,
  STREAM_RECORD_FORMAT_VERSION,
  type StreamAppendRequest,
  type StreamAppendResponse,
  type StreamCreateSessionRequest,
  type StreamFileRecord,
  type StreamReadRequest,
  type StreamReadResponse,
  type StreamRecord,
  type StreamServerEvent,
  type StreamViewCheckpoint,
  type StreamWriteCheckpointRequest,
  streamAppendRequestSchema,
  streamAppendResponseSchema,
  streamFileRecordSchema,
  streamReadRequestSchema,
  streamReadResponseSchema,
} from '@cairn/shared';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { session, streamCheckpoint } from '../db/schema.js';
import type { Db } from '../db/types.js';
import { newRecordId, nowMs } from '../lib/ids.js';

type SessionRow = typeof session.$inferSelect;

interface StreamPosition {
  cursors: Record<string, number>;
  fingerprints: Map<string, string>;
  maxGlobalSeq: number;
}

export class StreamSequenceGapError extends Error {
  constructor(
    message: string,
    readonly expectedSeq: number,
    readonly actualSeq: number,
  ) {
    super(message);
    this.name = 'StreamSequenceGapError';
  }
}

export class StreamSequenceConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamSequenceConflictError';
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function fingerprintFrame(input: { at: number; kind: string; payload: unknown }): string {
  return createHash('sha256')
    .update(stableJson({ at: input.at, kind: input.kind, payload: input.payload }))
    .digest('hex');
}

export const OAR_OPENING_TIMEOUT_MS = 60_000;

export type OpeningSessionFailureReason = 'machine_disconnected' | 'opening_timeout';

export interface ReconcileOpeningSessionsInput {
  kind: OarSessionKind;
  isMachineConnected: (machineId: string) => boolean;
  teamId?: string;
  machineId?: string;
}

export interface ReconciledOpeningSession {
  sessionId: string;
  machineId: string | null;
  reason: OpeningSessionFailureReason;
}

export type CreateOarSessionInput = StreamCreateSessionRequest;
export type CreateOarSessionIfAbsentInput = CreateOarSessionInput & {
  dispatchClientMessageId?: string;
  parentChiefThreadId?: string | null;
};
export type WriteStreamCheckpointInput = StreamWriteCheckpointRequest;

export interface UpdateOarSessionStatusInput {
  sessionId: string;
  status: OarSessionStatus;
  runtimeSessionId?: string;
}

export interface ListOarSessionsInput {
  teamId: string;
  kind?: OarSessionKind;
  status?: OarSessionStatus;
  limit?: number;
}

/**
 * Dispatch-time facts the runtime never repeats on its own stream: the initial
 * prompt and the append-only context the worker was opened with. Stored next to
 * the session's JSONL as `<sessionId>.meta.json`; it is not a stream record, so
 * it never consumes an epoch-local `oarSeq`.
 */
export const oarSessionStreamMetadataSchema = z.object({
  prompt: z.string().optional(),
  cwd: z.string().optional(),
  projectId: z.string().nullable().optional(),
  appendSystemPrompt: z
    .object({
      present: z.boolean(),
      chars: z.number().int().nonnegative(),
      sha256: z.string().nullable(),
      memoryIds: z.array(z.string()).optional(),
      memoriesOmitted: z.number().int().nonnegative().optional(),
    })
    .nullable()
    .optional(),
  projectInstructions: z
    .object({
      source: z.string(),
      present: z.boolean(),
      chars: z.number().int().nonnegative(),
      name: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});
export type OarSessionStreamMetadata = z.infer<typeof oarSessionStreamMetadataSchema>;

export type OarSessionListener = (event: StreamServerEvent) => void;

export function oarStreamPath(streamsDir: string, sessionId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9-_]*$/.test(sessionId)) {
    throw new Error(`unsafe stream session id ${sessionId}`);
  }
  return join(streamsDir, `${sessionId}.jsonl`);
}

/**
 * Read one session's JSONL stream file without the store: no directory side
 * effects and no torn-tail healing, so inspectors and other read-only callers
 * share the store's record validation.
 */
export function readOarStreamFileRecords(
  streamsDir: string,
  sessionId: string,
  options?: { healTornTail?: boolean },
): StreamFileRecord[] {
  const path = oarStreamPath(streamsDir, sessionId);
  if (!existsSync(path)) return [];
  let bytes = readFileSync(path);
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 10) {
    const cut = bytes.lastIndexOf(10) + 1;
    // Reading is read-only: a torn final line is ignored in memory. Only the append path
    // heals the file so readers never rewrite stream data.
    if (options?.healTornTail === true) truncateSync(path, cut);
    bytes = bytes.subarray(0, cut);
  }
  const text = bytes.toString('utf8');
  if (text.trim() === '') return [];
  const records: StreamFileRecord[] = [];
  let expectedGlobalSeq = 1;
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line === '' && index === lines.length - 1) continue;
    const record = streamFileRecordSchema.parse(JSON.parse(line));
    if (record.sessionId !== sessionId) {
      throw new Error(`corrupt stream ${sessionId}: foreign session record ${record.sessionId}`);
    }
    if (record.globalSeq !== expectedGlobalSeq) {
      throw new Error(
        `corrupt stream ${sessionId}: expected globalSeq ${expectedGlobalSeq}, got ${record.globalSeq}`,
      );
    }
    records.push(record);
    expectedGlobalSeq += 1;
  }
  return records;
}

export class OarStreamStore implements RecordStream {
  private readonly positions = new Map<string, StreamPosition>();
  private readonly listeners = new Map<string, Set<OarSessionListener>>();

  constructor(
    private readonly deps: {
      db: Db;
      streamsDir: string;
      now?: () => number;
      newId?: () => string;
      openingTimeoutMs?: number;
    },
  ) {
    mkdirSync(deps.streamsDir, { recursive: true, mode: 0o700 });
    chmodSync(deps.streamsDir, 0o700);
  }

  subscribe(sessionId: string, listener: OarSessionListener): () => void {
    let listeners = this.listeners.get(sessionId);
    if (listeners === undefined) {
      listeners = new Set();
      this.listeners.set(sessionId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners?.size === 0) this.listeners.delete(sessionId);
    };
  }

  private publish(sessionId: string, event: StreamServerEvent): void {
    for (const listener of this.listeners.get(sessionId) ?? []) listener(event);
  }

  async createSession(input: CreateOarSessionInput): Promise<SessionRow> {
    return (await this.createSessionIfAbsent(input)).session;
  }

  async createSessionIfAbsent(
    input: CreateOarSessionIfAbsentInput,
  ): Promise<{ session: SessionRow; created: boolean }> {
    if (input.dispatchClientMessageId !== undefined) {
      const existing = this.sessionByDispatchClientMessageId(
        input.teamId,
        input.kind,
        input.dispatchClientMessageId,
      );
      if (existing !== undefined) return { session: existing, created: false };
    }
    const now = this.now();
    const row: SessionRow = {
      id: this.newId(),
      teamId: input.teamId,
      kind: input.kind,
      runtime: input.runtime,
      runtimeSessionId: input.runtimeSessionId ?? null,
      machineId: input.machineId ?? null,
      parentChiefThreadId: input.parentChiefThreadId ?? null,
      dispatchClientMessageId: input.dispatchClientMessageId ?? null,
      status: 'opening',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      disposeAfterIdleMs: null,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
    };
    const inserted = this.deps.db
      .insert(session)
      .values(row)
      .onConflictDoNothing({
        target: [session.teamId, session.kind, session.dispatchClientMessageId],
      })
      .run();
    if (inserted.changes > 0) return { session: row, created: true };
    if (input.dispatchClientMessageId !== undefined) {
      const existing = this.sessionByDispatchClientMessageId(
        input.teamId,
        input.kind,
        input.dispatchClientMessageId,
      );
      if (existing !== undefined) return { session: existing, created: false };
    }
    throw new Error(`OAR session insert conflict for ${row.id}`);
  }

  sessionByDispatchClientMessageId(
    teamId: string,
    kind: OarSessionKind,
    dispatchClientMessageId: string,
  ): SessionRow | undefined {
    return this.deps.db
      .select()
      .from(session)
      .where(
        and(
          eq(session.teamId, teamId),
          eq(session.kind, kind),
          eq(session.dispatchClientMessageId, dispatchClientMessageId),
        ),
      )
      .get();
  }

  async listSessions(input: ListOarSessionsInput): Promise<SessionRow[]> {
    const filters = [eq(session.teamId, input.teamId)];
    if (input.kind !== undefined) filters.push(eq(session.kind, input.kind));
    if (input.status !== undefined) filters.push(eq(session.status, input.status));
    return this.deps.db
      .select()
      .from(session)
      .where(and(...filters))
      .orderBy(desc(session.updatedAt), desc(session.id))
      .limit(input.limit ?? 100)
      .all();
  }

  reconcileOpeningSessions(input: ReconcileOpeningSessionsInput): ReconciledOpeningSession[] {
    const filters = [eq(session.kind, input.kind), eq(session.status, 'opening')];
    if (input.teamId !== undefined) filters.push(eq(session.teamId, input.teamId));
    if (input.machineId !== undefined) filters.push(eq(session.machineId, input.machineId));
    const now = this.now();
    const timeoutMs = this.deps.openingTimeoutMs ?? OAR_OPENING_TIMEOUT_MS;
    const reconciled: ReconciledOpeningSession[] = [];
    for (const row of this.deps.db
      .select()
      .from(session)
      .where(and(...filters))
      .all()) {
      // A SIGKILL between appendFileSync and the DB status update leaves the row `opening`
      // while the JSONL already proves the runner streamed. That task is active, not a
      // dead opening: failing it here would misclassify live work after a server restart.
      if (this.hasDurableRecords(row.id)) continue;
      const reason: OpeningSessionFailureReason | null =
        row.machineId === null || !input.isMachineConnected(row.machineId)
          ? 'machine_disconnected'
          : now - row.updatedAt >= timeoutMs
            ? 'opening_timeout'
            : null;
      if (reason === null) continue;
      const changed = this.deps.db
        .update(session)
        .set({
          status: 'failed',
          closedAt: row.closedAt ?? now,
          updatedAt: now,
        })
        .where(and(eq(session.id, row.id), eq(session.status, 'opening')))
        .run();
      if (changed.changes > 0) {
        reconciled.push({ sessionId: row.id, machineId: row.machineId, reason });
      }
    }
    return reconciled;
  }

  async updateSessionStatus(input: UpdateOarSessionStatusInput): Promise<SessionRow> {
    const row = this.requireSession(input.sessionId);
    const now = this.now();
    const terminal = input.status === 'completed' || input.status === 'failed';
    this.deps.db
      .update(session)
      .set({
        status: input.status,
        runtimeSessionId: input.runtimeSessionId ?? row.runtimeSessionId,
        closedAt: terminal ? (row.closedAt ?? now) : row.closedAt,
        updatedAt: now,
      })
      .where(eq(session.id, input.sessionId))
      .run();
    return this.requireSession(input.sessionId);
  }

  async append(rawInput: StreamAppendRequest): Promise<StreamAppendResponse> {
    const input = streamAppendRequestSchema.parse(rawInput);
    const row = this.requireSession(input.sessionId);
    const position = this.positionFor(row);
    const key = String(input.runEpoch);
    let cursor = position.cursors[key] ?? -1;
    let nextGlobalSeq = position.maxGlobalSeq + 1;
    let duplicates = 0;
    const accepted: StreamFileRecord[] = [];
    const acceptedFingerprints: Array<[string, string]> = [];
    for (const record of input.records) {
      const redacted = redactSecrets(record.payload);
      const fingerprint = fingerprintFrame({
        at: record.at,
        kind: record.kind,
        payload: redacted.value,
      });
      const frameKey = `${input.runEpoch}:${record.oarSeq}`;
      if (record.oarSeq <= cursor) {
        if (position.fingerprints.get(frameKey) !== fingerprint) {
          throw new StreamSequenceConflictError(
            `stream sequence conflict for session ${input.sessionId} epoch ${input.runEpoch} seq ${record.oarSeq}`,
          );
        }
        duplicates += 1;
        continue;
      }
      if (record.oarSeq !== cursor + 1) {
        throw new StreamSequenceGapError(
          `stream sequence gap for session ${input.sessionId} epoch ${input.runEpoch}: expected ${cursor + 1}, got ${record.oarSeq}`,
          cursor + 1,
          record.oarSeq,
        );
      }
      accepted.push({
        v: STREAM_RECORD_FORMAT_VERSION,
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        oarSeq: record.oarSeq,
        globalSeq: nextGlobalSeq,
        at: record.at,
        kind: record.kind,
        payload: redacted.value,
      });
      acceptedFingerprints.push([frameKey, fingerprint]);
      cursor = record.oarSeq;
      nextGlobalSeq += 1;
    }
    if (accepted.length > 0) {
      appendFileSync(
        oarStreamPath(this.deps.streamsDir, input.sessionId),
        accepted.map((record) => `${JSON.stringify(record)}\n`).join(''),
        { encoding: 'utf8', mode: 0o600 },
      );
      chmodSync(oarStreamPath(this.deps.streamsDir, input.sessionId), 0o600);
      for (const [frameKey, fingerprint] of acceptedFingerprints) {
        position.fingerprints.set(frameKey, fingerprint);
      }
      position.cursors[key] = cursor;
      position.maxGlobalSeq = accepted[accepted.length - 1]?.globalSeq ?? position.maxGlobalSeq;
      this.deps.db
        .update(session)
        .set({
          runEpoch: Math.max(row.runEpoch, input.runEpoch),
          nextGlobalSeq: position.maxGlobalSeq + 1,
          epochCursors: { ...position.cursors },
          status: row.status === 'opening' ? 'active' : row.status,
          updatedAt: this.now(),
        })
        .where(eq(session.id, input.sessionId))
        .run();
      this.publish(input.sessionId, {
        type: 'records',
        sessionId: input.sessionId,
        records: accepted,
      });
    }
    return streamAppendResponseSchema.parse({
      sessionId: input.sessionId,
      runEpoch: input.runEpoch,
      accepted: accepted.length,
      duplicates,
      lastGlobalSeq: position.maxGlobalSeq,
    });
  }

  async read(rawInput: StreamReadRequest): Promise<StreamReadResponse> {
    const input = streamReadRequestSchema.parse(rawInput);
    this.requireSession(input.sessionId);
    const records = this.readFileRecords(input.sessionId);
    let window: StreamRecord[];
    const afterSeq = input.afterSeq;
    const beforeSeq = input.beforeSeq;
    if (afterSeq !== undefined) {
      window = records.filter((record) => record.globalSeq > afterSeq).slice(0, input.limit);
    } else if (beforeSeq !== undefined) {
      window = records.filter((record) => record.globalSeq < beforeSeq).slice(-input.limit);
    } else {
      window = records.slice(-input.limit);
    }
    const first = window[0];
    const nextBeforeSeq =
      first !== undefined && records.some((record) => record.globalSeq < first.globalSeq)
        ? first.globalSeq
        : null;
    const checkpoint = this.latestCheckpoint(input.sessionId, input.viewKind);
    return streamReadResponseSchema.parse({
      sessionId: input.sessionId,
      records: window,
      checkpoint,
      latestGlobalSeq: records[records.length - 1]?.globalSeq ?? 0,
      nextBeforeSeq,
    });
  }

  /** Synchronous full read for trace/list projections; reads never rewrite the file. */
  readAll(sessionId: string): StreamRecord[] {
    this.requireSession(sessionId);
    return this.readFileRecords(sessionId).map((record) => ({
      sessionId: record.sessionId,
      runEpoch: record.runEpoch,
      oarSeq: record.oarSeq,
      globalSeq: record.globalSeq,
      at: record.at,
      kind: record.kind,
      payload: record.payload,
    }));
  }

  writeSessionMetadata(sessionId: string, metadata: OarSessionStreamMetadata): void {
    this.requireSession(sessionId);
    const path = this.metadataPath(sessionId);
    writeFileSync(path, `${JSON.stringify(redactSecrets(metadata).value)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    chmodSync(path, 0o600);
  }

  readSessionMetadata(sessionId: string): OarSessionStreamMetadata | null {
    const path = this.metadataPath(sessionId);
    if (!existsSync(path)) return null;
    try {
      const parsed = oarSessionStreamMetadataSchema.safeParse(
        JSON.parse(readFileSync(path, 'utf8')) as unknown,
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async writeCheckpoint(input: WriteStreamCheckpointInput): Promise<StreamViewCheckpoint> {
    const row = this.requireSession(input.sessionId);
    const latestGlobalSeq = this.readFileRecords(input.sessionId).at(-1)?.globalSeq ?? 0;
    if (input.globalSeq > latestGlobalSeq) {
      throw new Error(
        `checkpoint globalSeq ${input.globalSeq} is ahead of session ${input.sessionId} tail ${latestGlobalSeq}`,
      );
    }
    const checkpoint: StreamViewCheckpoint = {
      sessionId: input.sessionId,
      globalSeq: input.globalSeq,
      viewKind: input.viewKind,
      state: redactSecrets(input.state).value,
      createdAt: this.now(),
    };
    this.deps.db
      .insert(streamCheckpoint)
      .values({
        id: this.newId(),
        teamId: row.teamId,
        sessionId: checkpoint.sessionId,
        globalSeq: checkpoint.globalSeq,
        viewKind: checkpoint.viewKind,
        state: checkpoint.state,
        createdAt: checkpoint.createdAt,
      })
      .run();
    return checkpoint;
  }

  private latestCheckpoint(
    sessionId: string,
    viewKind: StreamViewCheckpoint['viewKind'],
  ): StreamViewCheckpoint | null {
    const row = this.deps.db
      .select()
      .from(streamCheckpoint)
      .where(
        and(eq(streamCheckpoint.sessionId, sessionId), eq(streamCheckpoint.viewKind, viewKind)),
      )
      .orderBy(desc(streamCheckpoint.globalSeq))
      .limit(1)
      .all()[0];
    if (!row) return null;
    return {
      sessionId: row.sessionId,
      globalSeq: row.globalSeq,
      viewKind: row.viewKind,
      state: row.state,
      createdAt: row.createdAt,
    };
  }

  private requireSession(sessionId: string): SessionRow {
    const row = this.deps.db.select().from(session).where(eq(session.id, sessionId)).all()[0];
    if (!row) throw new Error(`unknown OAR session ${sessionId}`);
    return row;
  }

  /** True when the stream JSONL already carries a complete record for this session. */
  private hasDurableRecords(sessionId: string): boolean {
    if (!existsSync(oarStreamPath(this.deps.streamsDir, sessionId))) return false;
    try {
      return readOarStreamFileRecords(this.deps.streamsDir, sessionId).length > 0;
    } catch {
      // A corrupt stream is not proof of a live opening; the usual failure path applies.
      return false;
    }
  }

  private positionFor(row: SessionRow): StreamPosition {
    const cached = this.positions.get(row.id);
    if (cached) return cached;
    const position: StreamPosition = { cursors: {}, fingerprints: new Map(), maxGlobalSeq: 0 };
    for (const record of this.readFileRecords(row.id, { healTornTail: true })) {
      const key = String(record.runEpoch);
      const cursor = position.cursors[key] ?? -1;
      if (record.oarSeq !== cursor + 1) {
        throw new Error(
          `corrupt stream ${row.id}: epoch ${record.runEpoch} expected oarSeq ${cursor + 1}, got ${record.oarSeq}`,
        );
      }
      position.cursors[key] = record.oarSeq;
      position.fingerprints.set(
        `${record.runEpoch}:${record.oarSeq}`,
        fingerprintFrame({ at: record.at, kind: record.kind, payload: record.payload }),
      );
      position.maxGlobalSeq = record.globalSeq;
    }
    this.positions.set(row.id, position);
    return position;
  }

  private readFileRecords(
    sessionId: string,
    options?: { healTornTail?: boolean },
  ): StreamFileRecord[] {
    return readOarStreamFileRecords(this.deps.streamsDir, sessionId, options);
  }

  private metadataPath(sessionId: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9-_]*$/.test(sessionId)) {
      throw new Error(`unsafe stream session id ${sessionId}`);
    }
    return join(this.deps.streamsDir, `${sessionId}.meta.json`);
  }

  private now(): number {
    return this.deps.now?.() ?? nowMs();
  }

  private newId(): string {
    return this.deps.newId?.() ?? newRecordId();
  }
}
