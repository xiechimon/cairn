import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SESSION_JSONL_MAX_BYTES,
  type TranscriptUpload,
  transcriptPromptRowId,
} from '@cairn/shared';
import { desc, eq } from 'drizzle-orm';
import { build, chiefMessage, message, plan as planTable, step } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { NotFoundError } from './builds.js';
import { assertMachineClaim } from './machine-claim-scope.js';
import { stepMessageCreatedAt, withFencedTransaction } from './machine-deps.js';
import {
  isChiefConversation,
  type MachineDeps,
  ownedStep,
  ownedStepRow,
  publishStepStatus,
  upsertChiefRow,
  upsertMessage,
} from './machines.js';
import { stepScopeProjectId } from './picked-project.js';

export interface PendingUpload {
  stepId: string;
  name: string;
  machineId: string;
  generation?: number;
}

export function createUploadUrls(
  deps: MachineDeps,
  machineId: string,
  stepId: string,
  files: { name: string }[],
  origin: string,
  uploads: Map<string, PendingUpload>,
  generation?: number,
): { uploads: { name: string; url: string; method: 'PUT'; headers: Record<string, string> }[] } {
  assertMachineClaim(deps, { machineId, stepId, generation });
  const out = files.map((f) => {
    const uploadId = newRecordId();
    uploads.set(uploadId, { stepId, name: f.name, machineId, generation });
    return {
      name: f.name,
      url: `${origin}/api/machine/upload/${uploadId}`,
      method: 'PUT' as const,
      headers: {},
    };
  });
  return { uploads: out };
}

export function receivePlanUpload(deps: MachineDeps, upload: PendingUpload, content: string): void {
  withFencedTransaction(deps, (settled) => {
    assertMachineClaim(settled, upload);
    storePlanUpload(settled, upload, content);
  });
}

function storePlanUpload(deps: MachineDeps, upload: PendingUpload, content: string): void {
  const stepRow = ownedStepRow(deps, upload.machineId, upload.stepId);
  if (stepRow.kind !== 'plan') {
    throw new HttpError(400, `step ${upload.stepId} is a ${stepRow.kind} step, not a plan step`);
  }
  if (stepRow.status !== 'claimed') {
    throw new HttpError(409, `step ${upload.stepId} is ${stepRow.status}, plan upload rejected`);
  }
  const buildId = stepRow.buildId;
  if (!buildId) throw new NotFoundError(`step ${upload.stepId}`);
  const last = deps.db
    .select({
      id: planTable.id,
      version: planTable.version,
      content: planTable.content,
      stepId: planTable.stepId,
    })
    .from(planTable)
    .where(eq(planTable.buildId, buildId))
    .orderBy(desc(planTable.version))
    .limit(1)
    .get();
  if (last !== undefined && last.stepId === upload.stepId && last.content === content) {
    deps.db.update(build).set({ planDocId: last.id }).where(eq(build.id, buildId)).run();
    publishStepStatus(deps, upload.stepId);
    return;
  }
  const id = newRecordId();
  deps.db
    .insert(planTable)
    .values({
      id,
      buildId,
      version: (last?.version ?? 0) + 1,
      content,
      stepId: upload.stepId,
      createdAt: nowMs(),
    })
    .run();
  deps.db.update(build).set({ planDocId: id }).where(eq(build.id, buildId)).run();
  publishStepStatus(deps, upload.stepId);
}

export function receiveUpload(
  deps: MachineDeps,
  upload: PendingUpload,
  body: TranscriptUpload,
): void {
  withFencedTransaction(deps, (settled) => {
    assertMachineClaim(settled, upload);
    storeTranscriptUpload(settled, upload, body);
  });
}

function storeTranscriptUpload(
  deps: MachineDeps,
  upload: PendingUpload,
  body: TranscriptUpload,
): void {
  ownedStep(deps, upload.machineId, upload.stepId);
  if (body.stepId !== upload.stepId) throw new NotFoundError(`upload for step ${upload.stepId}`);
  const stepRow = deps.db.select().from(step).where(eq(step.id, upload.stepId)).get();
  const conversationId = stepRow?.buildId;
  if (!conversationId) throw new NotFoundError(`step ${upload.stepId}`);
  for (const m of body.messages) {
    const isChief = isChiefConversation(conversationId);
    const existing = isChief
      ? deps.db.select().from(chiefMessage).where(eq(chiefMessage.id, m.id)).get()
      : deps.db.select().from(message).where(eq(message.id, m.id)).get();
    const source = existing?.fileSource;
    const fileSource =
      m.role === 'assistant' &&
      existing !== undefined &&
      upload.generation !== undefined &&
      source?.stepId === upload.stepId &&
      source.machineId === upload.machineId &&
      source.generation === upload.generation &&
      stepRow?.claimedAt === upload.generation &&
      (isChief
        ? 'threadId' in existing && existing.threadId === conversationId
        : 'conversationId' in existing && existing.conversationId === conversationId)
        ? source
        : null;
    const createdAt = stepMessageCreatedAt(stepRow, m.createdAt);
    if (isChief) {
      upsertChiefRow(deps, {
        id: m.id,
        threadId: conversationId,
        role: m.role,
        content: m.content,
        createdAt,
        projectId: stepScopeProjectId(stepRow),
        fileSource,
        origin:
          m.role === 'user' && m.id === transcriptPromptRowId(body.stepId) ? 'task-prompt' : null,
      });
      continue;
    }
    upsertMessage(deps, {
      id: m.id,
      conversationId,
      role: m.role,
      content: m.content,
      createdAt,
      fileSource,
      origin:
        m.role === 'user' && m.id === transcriptPromptRowId(body.stepId) ? 'task-prompt' : null,
    });
  }
}

export function stepSessionPath(attachmentsDir: string, stepId: string): string {
  return join(attachmentsDir, 'step-sessions', `${stepId}.jsonl`);
}

export function receiveSessionUpload(
  deps: MachineDeps,
  upload: PendingUpload,
  content: string,
): void {
  withFencedTransaction(deps, (settled) => {
    assertMachineClaim(settled, upload);
    storeSessionUpload(settled, upload, content);
  });
}

function storeSessionUpload(deps: MachineDeps, upload: PendingUpload, content: string): void {
  ownedStep(deps, upload.machineId, upload.stepId);
  const size = Buffer.byteLength(content, 'utf8');
  if (size > SESSION_JSONL_MAX_BYTES) {
    throw new HttpError(413, `session jsonl ${size}B over ${SESSION_JSONL_MAX_BYTES}B cap`);
  }
  const dest = stepSessionPath(deps.attachmentsDir, upload.stepId);
  mkdirSync(join(deps.attachmentsDir, 'step-sessions'), { recursive: true });
  writeFileSync(dest, content, 'utf8');
}

export function readStepSession(attachmentsDir: string, stepId: string): string | null {
  const dest = stepSessionPath(attachmentsDir, stepId);
  if (!existsSync(dest)) return null;
  return readFileSync(dest, 'utf8');
}

export function getStepSession(
  deps: MachineDeps,
  machineId: string,
  stepId: string,
): { stepId: string; content: string } {
  ownedStep(deps, machineId, stepId);
  const content = readStepSession(deps.attachmentsDir, stepId);
  if (content === null) throw new HttpError(404, 'session not found');
  return { stepId, content };
}
