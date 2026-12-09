import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ArtifactOfAttachment,
  ATTACHMENT_MAX_BYTES,
  artifactKindOf,
  type DesignPageRecord,
  type DesignShareRecord,
  type DesignVersionRecord,
  designSharePath,
  isArtifactName,
  isExcalidrawScene,
} from '@cairn/shared';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  attachment,
  chiefMessage,
  designComment,
  designShare,
  designVersion,
} from '../db/schema.js';
import { HttpError, taskArchived } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { TEAM_ATTACHMENTS_QUOTA_BYTES, teamAttachmentBytes } from './attachment-gc.js';
import { writeAttachmentFile } from './attachments.js';
import { requireTeamTodo } from './tool-guards.js';

type VersionRow = typeof designVersion.$inferSelect;

export interface DesignVersionInput {
  teamId: string;
  /** Task-scoped artifacts keep the historical `todoId` scope. */
  todoId?: string | null;
  /** Coordinator-thread artifacts are scoped as `thread:<threadId>`. */
  threadId?: string | null;
  fileName: string;
  attachmentId: string;
  sha256: string | null;
  createdBy: string;
  createdAt: number;
}

/** One stable scope for both task artifacts and Coordinator-thread artifacts. */
export function artifactScopeKey(input: {
  todoId?: string | null;
  threadId?: string | null;
}): string {
  if (input.todoId !== undefined && input.todoId !== null && input.todoId !== '')
    return input.todoId;
  if (input.threadId !== undefined && input.threadId !== null && input.threadId !== '')
    return `thread:${input.threadId}`;
  throw new HttpError(400, 'an artifact needs a todoId or a threadId');
}

function currentVersion(db: Db, scopeKey: string, fileName: string): VersionRow | undefined {
  return db
    .select()
    .from(designVersion)
    .where(and(eq(designVersion.scopeKey, scopeKey), eq(designVersion.fileName, fileName)))
    .orderBy(desc(designVersion.seq))
    .get();
}

export function recordDesignVersion(db: Db, input: DesignVersionInput): VersionRow | undefined {
  if (!isArtifactName(input.fileName)) return undefined;
  const scopeKey = artifactScopeKey(input);
  const current = currentVersion(db, scopeKey, input.fileName);
  if (current !== undefined && input.sha256 !== null && current.sha256 === input.sha256) {
    return undefined;
  }
  const row: VersionRow = {
    id: newRecordId(),
    teamId: input.teamId,
    todoId: input.todoId ?? null,
    threadId: input.threadId ?? null,
    scopeKey,
    fileName: input.fileName,
    seq: (current?.seq ?? 0) + 1,
    attachmentId: input.attachmentId,
    sha256: input.sha256,
    source: 'agent',
    restoredFromVersionId: null,
    createdBy: input.createdBy,
    createdAt: input.createdAt,
  };
  db.insert(designVersion).values(row).run();
  return row;
}

function versionRecord(db: Db, row: VersionRow): DesignVersionRecord {
  const size = db
    .select({ sizeBytes: attachment.sizeBytes })
    .from(attachment)
    .where(eq(attachment.id, row.attachmentId))
    .get();
  const restored =
    row.restoredFromVersionId === null
      ? undefined
      : db
          .select({ seq: designVersion.seq })
          .from(designVersion)
          .where(eq(designVersion.id, row.restoredFromVersionId))
          .get();
  return {
    id: row.id,
    // Todo-scoped APIs never see thread-scoped rows; keep the public record shape stable.
    todoId: row.todoId ?? '',
    fileName: row.fileName,
    seq: row.seq,
    attachmentId: row.attachmentId,
    sizeBytes: size?.sizeBytes ?? 0,
    source: row.source,
    restoredFromSeq: restored?.seq ?? null,
    createdAt: row.createdAt,
  };
}

export function listDesignPages(db: Db, teamId: string, todoId: string): DesignPageRecord[] {
  requireTeamTodo(db, todoId, teamId);
  const rows = db
    .select()
    .from(designVersion)
    .where(and(eq(designVersion.todoId, todoId), eq(designVersion.teamId, teamId)))
    .orderBy(desc(designVersion.seq))
    .all();
  const pages = new Map<string, { current: VersionRow; count: number }>();
  for (const row of rows) {
    const page = pages.get(row.fileName);
    if (page === undefined) pages.set(row.fileName, { current: row, count: 1 });
    else page.count += 1;
  }
  return [...pages.entries()]
    .sort((a, b) => a[1].current.createdAt - b[1].current.createdAt)
    .map(([fileName, page]) => {
      const share = db
        .select({ token: designShare.token })
        .from(designShare)
        .where(
          and(
            eq(designShare.todoId, todoId),
            eq(designShare.fileName, fileName),
            isNull(designShare.revokedAt),
          ),
        )
        .get();
      return {
        fileName,
        kind: artifactKindOf(fileName),
        current: versionRecord(db, page.current),
        versionCount: page.count,
        openComments: openCommentCount(db, todoId, fileName),
        shareToken: share?.token ?? null,
      };
    });
}

/** Create an open comment on a Coordinator-thread artifact. */
export function createThreadDesignComment(
  db: Db,
  input: {
    teamId: string;
    threadId: string;
    fileName: string;
    versionId: string;
    pin: number;
    userId: string;
    note: string;
    text: string;
    elementId: string;
    selector: string;
    label: string;
    htmlHint: string;
  },
): { id: string } {
  const scopeKey = `thread:${input.threadId}`;
  const version = db
    .select()
    .from(designVersion)
    .where(
      and(
        eq(designVersion.id, input.versionId),
        eq(designVersion.scopeKey, scopeKey),
        eq(designVersion.teamId, input.teamId),
        eq(designVersion.fileName, input.fileName),
      ),
    )
    .get();
  if (version === undefined) throw new HttpError(404, `design version ${input.versionId}`);
  const id = newRecordId();
  const now = nowMs();
  db.insert(designComment)
    .values({
      id,
      teamId: input.teamId,
      todoId: null,
      threadId: input.threadId,
      scopeKey,
      fileName: input.fileName,
      versionId: version.id,
      pin: input.pin,
      elementId: input.elementId,
      selector: input.selector,
      label: input.label,
      text: input.text,
      htmlHint: input.htmlHint,
      position: { x: 0, y: 0, width: 0, height: 0 },
      viewport: 'desktop',
      style: null,
      note: input.note,
      markAttachmentId: null,
      status: 'open',
      messageId: null,
      anchor: null,
      sentAt: null,
      createdBy: input.userId,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return { id };
}

/**
 * Feeds comments on Coordinator-thread artifacts back into that thread. Worker artifacts stay on
 * the existing `designCommentIds` -> todo message path, so both producers see the same feedback.
 */
export function sendThreadDesignFeedback(
  db: Db,
  input: {
    teamId: string;
    threadId: string;
    commentIds: readonly string[];
    content: string;
    userId: string;
  },
): { messageId: string; commentCount: number } {
  if (input.commentIds.length === 0) throw new HttpError(400, 'no design comments selected');
  const scopeKey = `thread:${input.threadId}`;
  const rows = db
    .select()
    .from(designComment)
    .where(
      and(
        eq(designComment.teamId, input.teamId),
        eq(designComment.scopeKey, scopeKey),
        inArray(designComment.id, [...input.commentIds]),
      ),
    )
    .orderBy(designComment.pin)
    .all();
  if (rows.length !== new Set(input.commentIds).size) {
    throw new HttpError(404, 'design comment not found');
  }
  if (rows.some((row) => row.status !== 'open')) {
    throw new HttpError(409, 'some comments were already sent or resolved');
  }
  const summary = rows
    .map((row) => `- ${row.fileName} #${row.pin}: ${row.text}${row.note ? ` — ${row.note}` : ''}`)
    .join('\n');
  const note = input.content.trim();
  const content = [note, `Artifact comments:\n${summary}`]
    .filter((part) => part !== '')
    .join('\n\n');
  const messageId = newRecordId();
  const now = nowMs();
  db.transaction(() => {
    db.insert(chiefMessage)
      .values({
        id: messageId,
        threadId: input.threadId,
        role: 'user',
        content,
        origin: 'user',
        projectId: null,
        createdAt: now,
      })
      .run();
    db.update(designComment)
      .set({ status: 'sent', messageId, sentAt: now, updatedAt: now })
      .where(
        and(
          inArray(
            designComment.id,
            rows.map((row) => row.id),
          ),
          eq(designComment.status, 'open'),
        ),
      )
      .run();
  });
  return { messageId, commentCount: rows.length };
}

/** Thread-scoped artifact pages for Coordinator-delivered docs/pages/images. */
export function listThreadDesignPages(
  db: Db,
  teamId: string,
  threadId: string,
): Array<{ fileName: string; versionSeq: number; versionCount: number; openComments: number }> {
  const scopeKey = `thread:${threadId}`;
  const rows = db
    .select()
    .from(designVersion)
    .where(and(eq(designVersion.scopeKey, scopeKey), eq(designVersion.teamId, teamId)))
    .orderBy(desc(designVersion.seq))
    .all();
  const pages = new Map<string, { seq: number; count: number }>();
  for (const row of rows) {
    const page = pages.get(row.fileName);
    if (page === undefined) pages.set(row.fileName, { seq: row.seq, count: 1 });
    else {
      page.count += 1;
      page.seq = Math.max(page.seq, row.seq);
    }
  }
  return [...pages.entries()].map(([fileName, page]) => ({
    fileName,
    versionSeq: page.seq,
    versionCount: page.count,
    openComments: openCommentCount(db, scopeKey, fileName),
  }));
}

/** Versions of one Coordinator-thread artifact, newest first. */
export function listThreadDesignVersions(
  db: Db,
  teamId: string,
  threadId: string,
  fileName: string,
): Array<{ id: string; seq: number; attachmentId: string; createdAt: number }> {
  return db
    .select({
      id: designVersion.id,
      seq: designVersion.seq,
      attachmentId: designVersion.attachmentId,
      createdAt: designVersion.createdAt,
    })
    .from(designVersion)
    .where(
      and(
        eq(designVersion.scopeKey, `thread:${threadId}`),
        eq(designVersion.teamId, teamId),
        eq(designVersion.fileName, fileName),
      ),
    )
    .orderBy(desc(designVersion.seq))
    .all();
}

function openCommentCount(db: Db, scopeKey: string, fileName: string): number {
  return (
    db
      .select({ n: sql<number>`count(*)` })
      .from(designComment)
      .where(
        and(
          eq(designComment.scopeKey, scopeKey),
          eq(designComment.fileName, fileName),
          eq(designComment.status, 'open'),
        ),
      )
      .get()?.n ?? 0
  );
}

export function artifactOfAttachment(
  db: Db,
  teamId: string,
  attachmentId: string,
): ArtifactOfAttachment {
  const version = db
    .select()
    .from(designVersion)
    .where(and(eq(designVersion.attachmentId, attachmentId), eq(designVersion.teamId, teamId)))
    .orderBy(desc(designVersion.seq))
    .get();
  if (!version) throw new HttpError(404, `artifact of attachment ${attachmentId}`);
  const count = db
    .select({ n: sql<number>`count(*)` })
    .from(designVersion)
    .where(
      and(
        eq(designVersion.scopeKey, version.scopeKey),
        eq(designVersion.fileName, version.fileName),
      ),
    )
    .get();
  return {
    todoId: version.todoId ?? '',
    fileName: version.fileName,
    kind: artifactKindOf(version.fileName),
    versionId: version.id,
    versionSeq: version.seq,
    versionCount: count?.n ?? 1,
    openComments: openCommentCount(db, version.scopeKey, version.fileName),
  };
}

export function listDesignVersions(
  db: Db,
  teamId: string,
  todoId: string,
  fileName: string,
): DesignVersionRecord[] {
  requireTeamTodo(db, todoId, teamId);
  return db
    .select()
    .from(designVersion)
    .where(
      and(
        eq(designVersion.todoId, todoId),
        eq(designVersion.teamId, teamId),
        eq(designVersion.fileName, fileName),
      ),
    )
    .orderBy(desc(designVersion.seq))
    .all()
    .map((row) => versionRecord(db, row));
}

export function restoreDesignVersion(
  db: Db,
  input: { teamId: string; todoId: string; versionId: string; userId: string },
): DesignVersionRecord {
  const todoRow = requireTeamTodo(db, input.todoId, input.teamId);
  if (todoRow.archivedAt !== null) throw taskArchived();
  const from = db
    .select()
    .from(designVersion)
    .where(
      and(
        eq(designVersion.id, input.versionId),
        eq(designVersion.todoId, input.todoId),
        eq(designVersion.teamId, input.teamId),
      ),
    )
    .get();
  if (!from) throw new HttpError(404, `design version ${input.versionId}`);
  const row = db.transaction(() => {
    const current = currentVersion(db, from.scopeKey, from.fileName);
    const next: VersionRow = {
      id: newRecordId(),
      teamId: from.teamId,
      todoId: from.todoId,
      threadId: from.threadId,
      scopeKey: from.scopeKey,
      fileName: from.fileName,
      seq: (current?.seq ?? 0) + 1,
      attachmentId: from.attachmentId,
      sha256: from.sha256,
      source: 'restore',
      restoredFromVersionId: from.id,
      createdBy: input.userId,
      createdAt: nowMs(),
    };
    db.insert(designVersion).values(next).run();
    return next;
  });
  return versionRecord(db, row);
}

export function saveUserVersion(
  deps: { db: Db; attachmentsDir: string },
  input: { teamId: string; todoId: string; fileName: string; userId: string; content: string },
): DesignVersionRecord {
  const { db } = deps;
  const todoRow = requireTeamTodo(db, input.todoId, input.teamId);
  if (todoRow.archivedAt !== null) throw taskArchived();
  if (artifactKindOf(input.fileName) !== 'whiteboard') {
    throw new HttpError(400, 'only a whiteboard can be saved from the panel');
  }
  if (currentVersion(db, input.todoId, input.fileName) === undefined) {
    throw new HttpError(404, `artifact ${input.fileName}`);
  }
  if (!isExcalidrawScene(input.content)) throw new HttpError(400, 'not an Excalidraw scene');
  const bytes = Buffer.from(input.content, 'utf8');
  if (bytes.length > ATTACHMENT_MAX_BYTES) {
    throw new HttpError(400, 'the whiteboard exceeds the 10 MiB attachment cap');
  }
  if (teamAttachmentBytes(db, input.teamId) + bytes.length > TEAM_ATTACHMENTS_QUOTA_BYTES) {
    throw new HttpError(413, 'attachment quota exceeded');
  }
  const id = newRecordId();
  const storageKey = `${input.teamId}/${id}.excalidraw`;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  writeAttachmentFile(deps.attachmentsDir, storageKey, bytes);
  try {
    const row = db.transaction(() => {
      const now = nowMs();
      db.insert(attachment)
        .values({
          id,
          teamId: input.teamId,
          todoId: input.todoId,
          sha256,
          createdBy: input.userId,
          fileName: input.fileName,
          mimeType: 'text/plain',
          sizeBytes: bytes.length,
          storageKey,
          grantId: newRecordId(),
          scope: 'design',
          status: 'ready',
          createdAt: now,
        })
        .run();
      const current = currentVersion(db, artifactScopeKey(input), input.fileName);
      const next: VersionRow = {
        id: newRecordId(),
        teamId: input.teamId,
        todoId: input.todoId,
        threadId: null,
        scopeKey: artifactScopeKey(input),
        fileName: input.fileName,
        seq: (current?.seq ?? 0) + 1,
        attachmentId: id,
        sha256,
        source: 'user',
        restoredFromVersionId: null,
        createdBy: input.userId,
        createdAt: now,
      };
      db.insert(designVersion).values(next).run();
      return next;
    });
    return versionRecord(db, row);
  } catch (error) {
    rmSync(join(deps.attachmentsDir, storageKey), { force: true });
    throw error;
  }
}

export function requireDesignVersion(db: Db, teamId: string, versionId: string): VersionRow {
  const row = db
    .select()
    .from(designVersion)
    .where(and(eq(designVersion.id, versionId), eq(designVersion.teamId, teamId)))
    .get();
  if (!row) throw new HttpError(404, `design version ${versionId}`);
  return row;
}

export function readDesignVersionHtml(
  db: Db,
  attachmentsDir: string,
  version: Pick<VersionRow, 'attachmentId' | 'teamId' | 'fileName'>,
): Buffer {
  if (artifactKindOf(version.fileName) !== 'page') {
    throw new HttpError(404, `design page ${version.fileName}`);
  }
  const file = db
    .select({ storageKey: attachment.storageKey, status: attachment.status })
    .from(attachment)
    .where(and(eq(attachment.id, version.attachmentId), eq(attachment.teamId, version.teamId)))
    .get();
  if (file?.status !== 'ready') throw new HttpError(410, 'design version file is gone');
  try {
    return readFileSync(join(attachmentsDir, file.storageKey));
  } catch {
    throw new HttpError(410, 'design version file is gone');
  }
}

export const DESIGN_PAGE_SANDBOX = 'sandbox allow-scripts allow-forms allow-downloads';
const PRINT_SCRIPT =
  '<script>addEventListener("load",function(){setTimeout(function(){print()},300)})</script>';
const HTML_START_TAG = /^\s*(?:<!doctype[^>]*>\s*)?<html(?=[\s>/])((?:[^>"']|"[^"]*"|'[^']*')*)>/i;
const HTML_ATTRIBUTE = /([^\s"'=<>/`]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g;
const BODY_CLOSE = /<\/body\s*>/gi;

function isSlideDeckHtml(html: string): boolean {
  const attributes = HTML_START_TAG.exec(
    html.replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?-->/g, ''),
  )?.[1];
  if (attributes === undefined) return false;
  return Array.from(attributes.matchAll(HTML_ATTRIBUTE), (match) =>
    match[1]?.toLowerCase(),
  ).includes('data-slides');
}

function injectBeforeBodyEnd(html: string, payload: string): string {
  let at = -1;
  for (const match of html.matchAll(BODY_CLOSE)) at = match.index;
  return at < 0 ? html + payload : html.slice(0, at) + payload + html.slice(at);
}

const SLIDE_DECK_PRINT_STYLE =
  '<style data-cairn-deck-print>@page{size:1920px 1080px;margin:0}html,body{margin:0!important;padding:0!important}section.slide{width:1920px!important;height:1080px!important;box-sizing:border-box;overflow:hidden!important;page-break-after:always;break-after:page;position:relative}section.slide:last-of-type{page-break-after:auto;break-after:auto}</style>';

const SLIDE_DECK_STANDALONE_PAYLOAD = `<style data-cairn-standalone-deck>html[data-cairn-standalone],html[data-cairn-standalone] body{margin:0!important;width:100vw!important;height:100vh!important;overflow:hidden!important;background:#111!important;position:relative!important}[data-cairn-slide]{position:fixed!important;left:50%!important;top:50%!important;width:1920px!important;height:1080px!important;margin:0!important;box-sizing:border-box;overflow:hidden!important;transform-origin:center center!important}[data-cairn-slide]:not([data-cairn-on]),[data-cairn-slide]:not([data-cairn-on]) *{visibility:hidden!important}#cairn-deck-pager{position:fixed;right:16px;bottom:16px;z-index:2147483647;display:inline-flex;align-items:center;gap:8px;padding:6px 10px;border-radius:9999px;background:rgba(24,24,24,.78);color:#fff;font:500 13px/1 system-ui,sans-serif;backdrop-filter:blur(8px)}#cairn-deck-pager button{border:0;background:transparent;color:inherit;cursor:pointer;padding:2px 6px;border-radius:6px;font:inherit}#cairn-deck-pager button:disabled{opacity:.35;cursor:default}</style><script data-cairn-standalone-deck>(function(){
  var slides=Array.prototype.filter.call(document.querySelectorAll('section.slide'),function(s){return !(s.parentElement&&s.parentElement.closest('section.slide'));});
  if(slides.length===0)return;
  document.documentElement.setAttribute('data-cairn-standalone','');
  slides.forEach(function(s,i){s.setAttribute('data-cairn-slide',String(i+1));});
  var index=0;
  function fit(){var scale=Math.min(window.innerWidth/1920,window.innerHeight/1080);slides.forEach(function(s){s.style.transform='translate(-50%,-50%) scale('+scale+')';});}
  var bar=document.createElement('div');bar.id='cairn-deck-pager';
  var prev=document.createElement('button');prev.type='button';prev.textContent='<';
  var label=document.createElement('span');
  var next=document.createElement('button');next.type='button';next.textContent='>';
  bar.appendChild(prev);bar.appendChild(label);bar.appendChild(next);document.body.appendChild(bar);
  function show(n){
    index=Math.max(0,Math.min(slides.length-1,n));
    slides.forEach(function(s,i){if(i===index)s.setAttribute('data-cairn-on','');else s.removeAttribute('data-cairn-on');});
    label.textContent=(index+1)+' / '+slides.length;
    prev.disabled=index===0;next.disabled=index===slides.length-1;
  }
  prev.addEventListener('click',function(){show(index-1);});
  next.addEventListener('click',function(){show(index+1);});
  document.addEventListener('keydown',function(ev){
    if(ev.isComposing||ev.defaultPrevented||ev.metaKey||ev.ctrlKey||ev.altKey)return;
    var k=ev.key;
    if(k==='ArrowLeft'||k==='ArrowUp'||k==='PageUp'){ev.preventDefault();show(index-1);}
    else if(k==='ArrowRight'||k==='ArrowDown'||k==='PageDown'||k===' '){ev.preventDefault();show(index+1);}
    else if(k==='Home'){ev.preventDefault();show(0);}
    else if(k==='End'){ev.preventDefault();show(slides.length-1);}
  });
  window.addEventListener('resize',fit);
  fit();
  show(0);
})();</script>`;

export function designPageResponse(html: Buffer, opts: { print: boolean }): Response {
  const source = html.toString('utf8');
  let body: Buffer;
  if (isSlideDeckHtml(source)) {
    const rendered = opts.print
      ? injectBeforeBodyEnd(source, SLIDE_DECK_PRINT_STYLE + PRINT_SCRIPT)
      : injectBeforeBodyEnd(source, SLIDE_DECK_STANDALONE_PAYLOAD);
    body = Buffer.from(rendered, 'utf8');
  } else {
    body = opts.print ? Buffer.concat([html, Buffer.from(PRINT_SCRIPT)]) : html;
  }
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'private, max-age=60',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': opts.print
        ? `${DESIGN_PAGE_SANDBOX} allow-modals; frame-ancestors 'none'`
        : `${DESIGN_PAGE_SANDBOX}; frame-ancestors 'none'`,
    },
  });
}

export function relayOrigin(): string | null {
  const value = process.env.CAIRN_RELAY_ORIGIN?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

function liveShare(db: Db, todoId: string, fileName: string) {
  return db
    .select()
    .from(designShare)
    .where(
      and(
        eq(designShare.todoId, todoId),
        eq(designShare.fileName, fileName),
        isNull(designShare.revokedAt),
      ),
    )
    .get();
}

export function createDesignShare(
  db: Db,
  input: { teamId: string; todoId: string; fileName: string; userId: string },
): DesignShareRecord {
  const origin = relayOrigin();
  if (origin === null) throw new HttpError(409, 'a share link needs a relay', 'relay-missing');
  const todoRow = requireTeamTodo(db, input.todoId, input.teamId);
  if (todoRow.archivedAt !== null) throw taskArchived();
  if (
    artifactKindOf(input.fileName) !== 'page' ||
    currentVersion(db, input.todoId, input.fileName) === undefined
  ) {
    throw new HttpError(404, `design page ${input.fileName}`);
  }
  const row = db.transaction(() => {
    const existing = liveShare(db, input.todoId, input.fileName);
    if (existing !== undefined) return existing;
    const next = {
      id: newRecordId(),
      teamId: input.teamId,
      todoId: input.todoId,
      threadId: null,
      scopeKey: input.todoId,
      fileName: input.fileName,
      token: randomBytes(32).toString('base64url'),
      createdBy: input.userId,
      createdAt: nowMs(),
      revokedAt: null,
    };
    db.insert(designShare).values(next).run();
    return next;
  });
  return {
    token: row.token,
    path: `${origin}${designSharePath(row.token)}`,
    createdAt: row.createdAt,
  };
}

export function revokeDesignShare(
  db: Db,
  input: { teamId: string; todoId: string; fileName: string },
): void {
  requireTeamTodo(db, input.todoId, input.teamId);
  db.update(designShare)
    .set({ revokedAt: nowMs() })
    .where(
      and(
        eq(designShare.todoId, input.todoId),
        eq(designShare.teamId, input.teamId),
        eq(designShare.fileName, input.fileName),
        isNull(designShare.revokedAt),
      ),
    )
    .run();
}

export function readSharedPage(db: Db, attachmentsDir: string, token: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const share = db
    .select()
    .from(designShare)
    .where(and(eq(designShare.token, token), isNull(designShare.revokedAt)))
    .get();
  if (share === undefined) return null;
  const current = currentVersion(db, share.scopeKey, share.fileName);
  if (current === undefined) return null;
  try {
    return readDesignVersionHtml(db, attachmentsDir, current);
  } catch {
    return null;
  }
}
