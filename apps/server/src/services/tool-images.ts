import { type ComputerRelayResult, OWN_COMPUTER_NOT_OWNER } from '@cairn/shared';
import { and, eq, like } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefThread, computerCall, step } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { attachCoordinatorFile } from './agent-attachments.js';
import { isOwner } from './instance-owner.js';
import type { MachineDeps } from './machine-deps.js';
import { ownComputerOffered } from './own-computer.js';

const HANDLE = /^img-([0-9a-f]{12})-([1-9])$/;
const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

function handleOf(callId: string, index: number): string {
  return `img-${callId.slice(0, 12)}-${index + 1}`;
}

export function withImageHandles(
  db: Db,
  stepRow: typeof step.$inferSelect,
  toolCallId: string | undefined,
  result: ComputerRelayResult,
): ComputerRelayResult {
  if (stepRow.kind !== 'chief' || toolCallId === undefined || !result.images?.length) return result;
  if (!ownComputerOffered(db, stepRow.buildId)) return result;
  const row = db
    .select({ id: computerCall.id, resultImages: computerCall.resultImages })
    .from(computerCall)
    .where(and(eq(computerCall.stepId, stepRow.id), eq(computerCall.toolCallId, toolCallId)))
    .all()
    .find((candidate) => (candidate.resultImages ?? []).length > 0);
  if (row === undefined) return result;
  const lines = (row.resultImages ?? []).map(
    (image, index) =>
      `[image ${handleOf(row.id, index)} (${image.mimeType}): the user does not see tool images; to show it in the chat, call attach_file {"image": "${handleOf(row.id, index)}"}]`,
  );
  return { ...result, text: `${result.text}\n${lines.join('\n')}` };
}

export function attachToolImage(
  deps: MachineDeps,
  stepRow: typeof step.$inferSelect,
  params: Record<string, unknown>,
): ComputerRelayResult {
  const { db } = deps;
  const threadRow = db.select().from(chiefThread).where(eq(chiefThread.id, stepRow.buildId)).get();
  if (stepRow.kind !== 'chief' || threadRow === undefined)
    throw new HttpError(400, 'attach_file image works only in a Coordinator conversation');
  if (!isOwner(db, threadRow.userId)) return { text: OWN_COMPUTER_NOT_OWNER };
  const caption = params.caption;
  if (caption !== undefined && (typeof caption !== 'string' || caption.length > 500))
    throw new HttpError(400, 'attach_file caption must be a string of at most 500 characters');
  if (params.path !== undefined)
    throw new HttpError(400, 'attach_file takes either path or image, not both');
  const handle = typeof params.image === 'string' ? params.image.trim() : '';
  const match = HANDLE.exec(handle);
  const notFound = {
    text: `attach_file: no image ${JSON.stringify(handle)} in this conversation. Pass an image id exactly as a tool result printed it ([image img-…]).`,
  };
  if (match === null) return notFound;
  const prefix = match[1] as string;
  const index = Number(match[2]) - 1;
  const image = db
    .select({ id: computerCall.id, resultImages: computerCall.resultImages })
    .from(computerCall)
    .innerJoin(step, eq(step.id, computerCall.stepId))
    .where(
      and(
        like(computerCall.id, `${prefix}%`),
        eq(computerCall.teamId, threadRow.teamId),
        eq(step.kind, 'chief'),
        eq(step.buildId, threadRow.id),
      ),
    )
    .all()
    .map((row) => row.resultImages?.[index])
    .find((candidate) => candidate !== undefined);
  const ext = image === undefined ? undefined : EXT_BY_MIME[image.mimeType];
  if (image === undefined || ext === undefined) return notFound;
  const attached = attachCoordinatorFile(deps, stepRow, threadRow, {
    fileName: `${handle}.${ext}`,
    caption: typeof caption === 'string' && caption.trim() !== '' ? caption : 'Screenshot',
    bytes: Buffer.from(image.data, 'base64'),
  });
  return { text: JSON.stringify(attached) };
}
