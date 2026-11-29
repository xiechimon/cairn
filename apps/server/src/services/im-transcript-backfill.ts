import { IM_PLATFORMS, type ImPlatform, imTranscriptRowId } from '@cairn/shared';
import { and, eq, like } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { attachment, chiefMessage, step } from '../db/schema.js';
import { stepScopeProjectId } from './picked-project.js';
import { turnProvenance } from './turn-provenance.js';

const IM_PREFACE = /^主人通过 .*收到 .*的消息。请直接回复对方，回复会发回同一个聊天。$/;
const ONLY_ATTACHMENTS = '（这条消息没有文字，只有下面的附件。）';
const ATTACHMENTS_HEAD = '对方发来的附件（用 attachment 工具打开 attachment= 的 id）：';
const ATTACHMENT_REF = /^- (.+) attachment=(\S+)\s*$/;
const DROPPED_ATTACHMENTS = /^（另有 \d+ 个附件没有取到。）$/;

function platformOfProvenance(provenance: string | null): ImPlatform | null {
  const parts = provenance?.split(':') ?? [];
  if (parts[0] !== 'im' || parts[1] === undefined) return null;
  return (IM_PLATFORMS as readonly string[]).includes(parts[1]) ? (parts[1] as ImPlatform) : null;
}

function promptText(prompt: string): string {
  const kept: string[] = [];
  let attachments = false;
  for (const line of prompt.split('\n').slice(1)) {
    const trimmed = line.trim();
    if (IM_PREFACE.test(trimmed)) continue;
    if (trimmed === ATTACHMENTS_HEAD) {
      attachments = true;
      continue;
    }
    if (attachments || trimmed === ONLY_ATTACHMENTS || DROPPED_ATTACHMENTS.test(trimmed)) {
      continue;
    }
    if (trimmed === '---') continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

export function imOwnerText(stepRow: { ownerSaid: string | null; prompt: string | null }): string {
  const said = stepRow.ownerSaid?.trim() ?? '';
  if (said !== '') return said;
  return stepRow.prompt === null ? '' : promptText(stepRow.prompt);
}

export function imAttachmentTokens(db: Pick<Db, 'select'>, prompt: string | null): string[] {
  if (prompt === null) return [];
  const tokens: string[] = [];
  for (const line of prompt.split('\n')) {
    const match = ATTACHMENT_REF.exec(line.trim());
    if (match === null) continue;
    const [, name = '', id = ''] = match;
    const stored = db
      .select({
        fileName: attachment.fileName,
        storageKey: attachment.storageKey,
      })
      .from(attachment)
      .where(eq(attachment.id, id))
      .get();
    tokens.push(`![${stored?.fileName ?? name}](attachment:${stored?.storageKey ?? id})`);
  }
  return tokens;
}

/**
 * Writes the owner's own words for IM turns that ran before inbound messages became transcript
 * rows, so the Coordinator chat, search and the run trace read them like any other turn.
 */
export function backfillImTranscriptRows(db: Db): number {
  const steps = db
    .select()
    .from(step)
    .where(and(eq(step.kind, 'chief'), like(step.prompt, '[wake:wake] provenance=im:%')))
    .all();
  let written = 0;
  for (const stepRow of steps) {
    const platform = platformOfProvenance(turnProvenance(stepRow.prompt));
    if (platform === null) continue;
    const said = imOwnerText(stepRow);
    const content = [
      ...imAttachmentTokens(db, stepRow.prompt),
      ...(said === '' ? [] : [said]),
    ].join('\n');
    if (content === '') continue;
    const id = imTranscriptRowId(platform, stepRow.id);
    const row: typeof chiefMessage.$inferInsert = {
      id,
      threadId: stepRow.buildId,
      role: 'user',
      content,
      projectId: stepScopeProjectId(stepRow),
      origin: 'user',
      createdAt: stepRow.createdAt,
    };
    const inserted = db.insert(chiefMessage).values(row).onConflictDoNothing().run();
    if (inserted.changes === 1) written += 1;
    const owners = stepRow.ownerMessageIds ?? [];
    if (!owners.includes(id)) {
      db.update(step)
        .set({ ownerMessageIds: [...owners, id] })
        .where(eq(step.id, stepRow.id))
        .run();
    }
  }
  return written;
}
