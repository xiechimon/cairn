import { createHash } from 'node:crypto';
import {
  type ActionEntry,
  type ActionSurface,
  type AskUserQuestion,
  type ExternalActionClass,
  type FavoriteModelInput,
  isConnectorActionId,
  isExternalActionClass,
  type ProjectTargetInput,
  projectArchiveAction,
  projectDeleteAction,
  projectUnarchiveAction,
  SLICE1_ACTIONS,
  settingsFavoriteModelAction,
  type TodoDeleteInput,
  todoDeleteAction,
} from '@cairn/shared';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { actionJournal, actionProposal, project, todo } from '../db/schema.js';
import { HttpError, notFound, parseWith } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import {
  ALWAYS_CHOICE,
  APPROVE_CHOICE,
  DECLINE_SEND_CHOICE,
  proposeAction,
  REFUSE_CHOICE,
  SEND_CHOICE,
  settlePendingProposal,
} from './action-proposals.js';
import { catalogModel } from './favorite-models.js';
import { isOwnerDecider } from './instance-owner.js';
import { isPersonalSpace } from './personal-space.js';
import { deleteProject } from './projects.js';

export interface ExecuteActionDeps {
  db: Db;
  reposDir: string;
  hub?: { publish(teamId: string, frame: () => object): void };
}

export interface ExecuteActionRequest {
  id: string;
  input: unknown;
  actor: 'user' | 'coordinator';
  surface: ActionSurface;
  teamId: string;
  threadId?: string;
  scopeProjectId?: string | null;
  untrustedTurn?: boolean;
  registry?: readonly ActionEntry[];
}

export type ExecuteActionResult =
  | { status: 'executed'; journalId: string; output: unknown }
  | { status: 'pending'; proposalId: string; created: boolean };

const CARD_TITLE_MAX_CHARS = 80;
const CARD_PROJECT_MAX_CHARS = 40;
const CARD_TARGET_MAX_CHARS = 60;

const EXTERNAL_CLASS_VERBS: Record<ExternalActionClass, string> = {
  send: '对外发送',
  submit: '对外提交',
};

function cardText(raw: string, max: number): string {
  const plain = raw
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/[^\p{L}\p{M}\p{N}\s\-_.,:/@]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
}

interface BoundProposal {
  input: unknown;
  card?: AskUserQuestion[];
}

function bindTodoDelete(db: Db, input: TodoDeleteInput, teamId: string): BoundProposal {
  const rows = db
    .select({
      id: todo.id,
      v: todo.v,
      seqNum: todo.seqNum,
      title: todo.title,
      phase: todo.phase,
      projectName: project.name,
    })
    .from(todo)
    .innerJoin(project, eq(project.id, todo.projectId))
    .where(and(inArray(todo.id, input.todoIds), eq(todo.teamId, teamId)))
    .all();
  const missing = input.todoIds.find((id) => !rows.some((row) => row.id === id));
  if (missing !== undefined) throw notFound(`todo ${missing}`);
  const lines = rows
    .sort((a, b) => a.seqNum - b.seqNum)
    .map(
      (row) =>
        `「${cardText(row.title, CARD_TITLE_MAX_CHARS)}」（项目 ${cardText(row.projectName, CARD_PROJECT_MAX_CHARS)}，${row.phase}）`,
    );
  return {
    input: {
      todoIds: input.todoIds,
      versions: Object.fromEntries(rows.map((row) => [row.id, row.v])),
    },
    card: [
      {
        header: '审批',
        question: `删除 ${rows.length} 个任务：${lines.join('；')}。它们的构建、对话和定时会一起删除，无法恢复。`,
        options: [{ label: APPROVE_CHOICE }, { label: REFUSE_CHOICE }],
      },
    ],
  };
}

const CALL_FIELD_LABELS: Record<string, string> = {
  to: '收件人',
  recipient: '收件人',
  recipient_email: '收件人',
  recipients: '收件人',
  cc: '抄送',
  bcc: '密送',
  subject: '主题',
  title: '标题',
  body: '正文',
  text: '内容',
  message: '内容',
  content: '内容',
  url: '网址',
  command: '命令',
};
const CALL_FIELD_ORDER = ['收件人', '抄送', '密送', '主题', '标题', '网址', '命令', '正文', '内容'];
const CALL_RECIPIENT_KEY =
  /^(to|cc|bcc|email|emails|recipient|recipients|attendee|attendees)$|recipient|attendee|_emails?$|_list$|^to_/i;
const CALL_VALUE_MAX_CHARS = 4000;
const CALL_KEY_MAX_CHARS = 60;
const CALL_TOTAL_MAX_CHARS = 8000;

function tooLongToReview(what: string): HttpError {
  return new HttpError(
    400,
    `${what} is too long for the owner to review on one approval card, so nothing was parked or sent. Shorten the call or split it into smaller sends.`,
  );
}

function callValueText(value: unknown): string {
  const raw = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return raw
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch) => (ch === '\n' ? ch : ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function callKeyText(key: string): string {
  const text = key
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > CALL_KEY_MAX_CHARS)
    throw tooLongToReview(`argument name "${text.slice(0, 20)}…"`);
  return text;
}

function quoted(text: string): string {
  return text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

function callFieldLines(key: string, value: unknown): string {
  const text = callValueText(value);
  if (text.length > CALL_VALUE_MAX_CHARS) throw tooLongToReview(`argument "${callKeyText(key)}"`);
  const label = CALL_FIELD_LABELS[key];
  if (label === undefined) return `参数：\n${quoted(`${callKeyText(key)}：${text}`)}`;
  return text.includes('\n') || text.length > 80
    ? `${label}：\n${quoted(text)}`
    : `${label}：${text}`;
}

function describeCall(input: unknown): string {
  if (typeof input !== 'object' || input === null) return callFieldLines('content', input);
  const rank = (key: string) => {
    const at = CALL_FIELD_ORDER.indexOf(CALL_FIELD_LABELS[key] ?? '');
    if (CALL_RECIPIENT_KEY.test(key)) return at < 0 ? 0 : at;
    return at < 0 ? 100 : at + 10;
  };
  const text = Object.entries(input as Record<string, unknown>)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value], index) => ({ key, value, index }))
    .sort((a, b) => rank(a.key) - rank(b.key) || a.index - b.index)
    .map((field) => callFieldLines(field.key, field.value))
    .join('\n');
  if (text.length > CALL_TOTAL_MAX_CHARS) throw tooLongToReview('the call');
  return text;
}

function outboundCallCard(entry: ActionEntry, input: unknown): AskUserQuestion[] {
  const subject = entry.id.slice('connector.'.length).replace('.', ' · ');
  return [
    {
      header: '审批',
      question: `对外发送：${cardText(subject, CARD_TARGET_MAX_CHARS)}\n${describeCall(input)}\n\n只会按上面的内容发出，发出后无法收回。`,
      options: [{ label: SEND_CHOICE }, { label: DECLINE_SEND_CHOICE }],
    },
  ];
}

function externalCard(entry: ActionEntry, targetId: string): AskUserQuestion[] {
  const actionClass = entry.class;
  const verb = isExternalActionClass(actionClass) ? EXTERNAL_CLASS_VERBS[actionClass] : actionClass;
  const options = entry.standingGrant
    ? [{ label: APPROVE_CHOICE }, { label: ALWAYS_CHOICE }, { label: REFUSE_CHOICE }]
    : [{ label: APPROVE_CHOICE }, { label: REFUSE_CHOICE }];
  return [
    {
      header: '审批',
      question: `${verb}到「${cardText(targetId, CARD_TARGET_MAX_CHARS)}」，发出后无法收回。`,
      options,
    },
  ];
}

function bindProjectDelete(db: Db, input: ProjectTargetInput, teamId: string): BoundProposal {
  const row = requireOwnedProject(db, input.projectId, teamId);
  return {
    input,
    card: [
      {
        header: '审批',
        question: `删除项目「${cardText(row.name, CARD_PROJECT_MAX_CHARS)}」：它的任务、构建、对话和定时会一起删除，正在运行的工作会被移除，删除后无法恢复。`,
        options: [{ label: APPROVE_CHOICE }, { label: REFUSE_CHOICE }],
      },
    ],
  };
}

function bindFavoriteModel(db: Db, input: FavoriteModelInput, teamId: string): BoundProposal {
  const row = catalogModel(input, teamId, db);
  return {
    input,
    card: [
      {
        header: '审批',
        question: `把「${cardText(row.modelName, CARD_TITLE_MAX_CHARS)}」（${cardText(row.providerLabel, CARD_PROJECT_MAX_CHARS)}）加进常用模型？加进后你在聊天里为任务点名模型时，Coordinator 就能用它；你可以在 设置 · 模型 里随时移除。`,
        options: [{ label: APPROVE_CHOICE }, { label: REFUSE_CHOICE }],
      },
    ],
  };
}

function bindProposal(db: Db, entry: ActionEntry, input: unknown, teamId: string): BoundProposal {
  if (entry.id === settingsFavoriteModelAction.id) {
    return bindFavoriteModel(db, input as FavoriteModelInput, teamId);
  }
  if (entry.id === todoDeleteAction.id) return bindTodoDelete(db, input as TodoDeleteInput, teamId);
  if (entry.id === projectDeleteAction.id) {
    return bindProjectDelete(db, input as ProjectTargetInput, teamId);
  }
  const targetId = entry.targetOf(input);
  if (isExternalActionClass(entry.class)) {
    if (entry.scope === 'project') requireOwnedProject(db, targetId, teamId);
    if (isConnectorActionId(entry.id)) return { input, card: outboundCallCard(entry, input) };
    return { input, card: externalCard(entry, targetId) };
  }
  requireOwnedProject(db, targetId, teamId);
  return { input };
}

type JournalTx = Parameters<Parameters<Db['transaction']>[0]>[0];

function inputHash(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

function journalRow(
  request: ExecuteActionRequest,
  actionId: string,
  targetId: string,
  hash: string,
): typeof actionJournal.$inferInsert {
  return {
    id: newRecordId(),
    teamId: request.teamId,
    actionId,
    targetId,
    actor: request.actor,
    surface: request.surface,
    kind: 'run',
    inputHash: hash,
    createdAt: nowMs(),
  };
}

function requireOwnedProject(db: Pick<Db, 'select'>, projectId: string, teamId: string) {
  const row = db.select().from(project).where(eq(project.id, projectId)).get();
  if (row === undefined || row.teamId !== teamId || isPersonalSpace(row)) {
    throw notFound(`project ${projectId}`);
  }
  return row;
}

type ProposalRow = typeof actionProposal.$inferSelect;

function storedInputOf(row: ProposalRow): unknown {
  const stored = JSON.parse(row.inputJson) as unknown;
  if (stored !== null && typeof stored === 'object' && !Array.isArray(stored)) {
    const { cardDigest: _, untrustedTurn: __, ...rest } = stored as Record<string, unknown>;
    return rest;
  }
  return stored;
}

function grantConsumed(
  db: Db,
  teamId: string,
  actionId: string,
  targetId: string,
  hash: string,
  since: number,
): boolean {
  return db
    .select({ createdAt: actionJournal.createdAt })
    .from(actionJournal)
    .where(
      and(
        eq(actionJournal.teamId, teamId),
        eq(actionJournal.actionId, actionId),
        eq(actionJournal.targetId, targetId),
        eq(actionJournal.inputHash, hash),
        eq(actionJournal.kind, 'run'),
        eq(actionJournal.actor, 'coordinator'),
      ),
    )
    .all()
    .some((run) => run.createdAt >= since);
}

function coveringGrant(
  db: Db,
  teamId: string,
  entry: ActionEntry,
  targetId: string,
  input: unknown,
): ProposalRow | undefined {
  const rows = db
    .select()
    .from(actionProposal)
    .where(
      and(
        eq(actionProposal.teamId, teamId),
        eq(actionProposal.actionId, entry.id),
        eq(actionProposal.targetId, targetId),
        eq(actionProposal.status, 'executed'),
      ),
    )
    .all()
    .filter((row) => row.decidedBy !== null && isOwnerDecider(db, row.decidedBy, teamId));
  const standing = rows.find((row) => row.decision === 'always');
  if (standing !== undefined) return standing;
  const hash = inputHash(input);
  const approved = rows
    .filter((row) => row.decision === 'allow-once' && inputHash(storedInputOf(row)) === hash)
    .sort((a, b) => (b.decidedAt ?? b.createdAt) - (a.decidedAt ?? a.createdAt));
  return approved.find(
    (row) => !grantConsumed(db, teamId, entry.id, targetId, hash, row.decidedAt ?? row.createdAt),
  );
}

function archiveOn(
  tx: JournalTx,
  projectId: string,
  teamId: string,
  archived: boolean,
): { projectId: string; archivedAt: number | null } {
  const row = requireOwnedProject(tx, projectId, teamId);
  if ((row.archivedAt !== null) === archived) {
    return { projectId: row.id, archivedAt: row.archivedAt };
  }
  const archivedAt = archived ? nowMs() : null;
  tx.update(project).set({ archivedAt }).where(eq(project.id, row.id)).run();
  return { projectId: row.id, archivedAt };
}

export function executeAction(
  deps: ExecuteActionDeps,
  request: ExecuteActionRequest,
): ExecuteActionResult {
  const registry: readonly ActionEntry[] = request.registry ?? SLICE1_ACTIONS;
  const entry = registry.find((item) => item.id === request.id);
  if (entry === undefined) throw new HttpError(400, `unknown action ${request.id}`);
  const input = parseWith(entry.inputSchema, request.input, 'input');
  if (entry.class === 'owner-only') throw new HttpError(403, `action ${entry.id} is owner-only`);
  if (!entry.surfaces.includes(request.surface)) {
    throw new HttpError(403, `action ${entry.id} is not on surface ${request.surface}`);
  }
  const targetId = entry.targetOf(input);
  const asks = entry.class === 'confirm-once' || isExternalActionClass(entry.class);
  if (request.actor === 'coordinator' && asks) {
    const covered =
      isExternalActionClass(entry.class) &&
      (request.untrustedTurn !== true ||
        coveringGrant(deps.db, request.teamId, entry, targetId, input) !== undefined);
    if (!covered) {
      if (!request.threadId)
        throw new HttpError(400, 'coordinator confirm-once requires a threadId');
      const bound = bindProposal(deps.db, entry, input, request.teamId);
      const proposed = proposeAction(deps.db, {
        teamId: request.teamId,
        actionId: entry.id,
        targetId,
        input: bound.input,
        threadId: request.threadId,
        scopeProjectId: request.scopeProjectId ?? null,
        ...(request.untrustedTurn === true ? { untrusted: true } : {}),
        ...(bound.card === undefined ? {} : { card: bound.card }),
      });
      return { status: 'pending', ...proposed };
    }
  }
  if (entry.id === todoDeleteAction.id || entry.id === settingsFavoriteModelAction.id) {
    throw new HttpError(403, `action ${entry.id} runs only through an approved proposal`);
  }
  if (entry.scope === 'project') requireOwnedProject(deps.db, targetId, request.teamId);
  const hash = inputHash(input);
  if (isExternalActionClass(entry.class)) {
    const row = journalRow(request, entry.id, targetId, hash);
    deps.db.transaction(
      (tx) => {
        tx.insert(actionJournal).values(row).run();
        settlePendingProposal(tx, request.teamId, entry.id, targetId);
      },
      { behavior: 'immediate' },
    );
    return {
      status: 'executed',
      journalId: row.id,
      output: entry.outputSchema.parse({ authorized: true }),
    };
  }
  if (entry.id === projectDeleteAction.id) {
    const output = projectDeleteAction.outputSchema.parse({ projectId: targetId, deleted: true });
    const row = journalRow(request, entry.id, targetId, hash);
    const removed = deleteProject(deps, targetId, (tx, deleted) => {
      if (deleted.teamId !== request.teamId) throw notFound(`project ${targetId}`);
      tx.insert(actionJournal).values(row).run();
      settlePendingProposal(tx, request.teamId, entry.id, targetId);
    });
    if (!removed) throw notFound(`project ${targetId}`);
    deps.hub?.publish(request.teamId, () => ({ type: 'project.updated', projectId: targetId }));
    return { status: 'executed', journalId: row.id, output };
  }
  const archived = entry.id === projectArchiveAction.id;
  if (entry.id !== projectArchiveAction.id && entry.id !== projectUnarchiveAction.id) {
    throw new HttpError(400, `unknown action ${entry.id}`);
  }
  const row = journalRow(request, entry.id, targetId, hash);
  const output = deps.db.transaction(
    (tx) => {
      const next = archiveOn(tx, targetId, request.teamId, archived);
      tx.insert(actionJournal).values(row).run();
      return entry.outputSchema.parse(next);
    },
    { behavior: 'immediate' },
  );
  deps.hub?.publish(request.teamId, () => ({ type: 'project.updated', projectId: targetId }));
  return { status: 'executed', journalId: row.id, output };
}

export interface UndoJournalInput {
  journalId: string;
  teamId: string;
  actor: 'user' | 'coordinator';
  surface: ActionSurface;
  registry?: readonly ActionEntry[];
}

export function undoJournalEntry(
  deps: { db: Db; hub?: { publish(teamId: string, frame: () => object): void } },
  input: UndoJournalInput,
): { journalId: string } {
  const registry: readonly ActionEntry[] = input.registry ?? SLICE1_ACTIONS;
  let conflictJournalId: string | undefined;
  let undoneProjectId: string | null = null;
  const undoRowId = deps.db.transaction(
    (tx) => {
      const found = tx
        .select({ rowid: sql<number>`rowid`, row: actionJournal })
        .from(actionJournal)
        .where(eq(actionJournal.id, input.journalId))
        .get();
      if (found === undefined || found.row.teamId !== input.teamId) {
        throw notFound(`journal ${input.journalId}`);
      }
      const row = found.row;
      if (row.kind !== 'run' && row.kind !== 'undo') {
        throw new HttpError(409, `journal ${row.id} is not undoable`, 'not-undoable');
      }
      const entry = registry.find((item) => item.id === row.actionId);
      const inverse =
        entry === undefined || entry.inverse === null
          ? undefined
          : registry.find((item) => item.id === entry.inverse);
      const archivePair =
        inverse?.id === projectArchiveAction.id || inverse?.id === projectUnarchiveAction.id;
      if (inverse === undefined || !archivePair) {
        throw new HttpError(409, `action ${row.actionId} has no inverse`, 'no-inverse');
      }
      const blocker = tx
        .select({ id: actionJournal.id })
        .from(actionJournal)
        .where(
          and(
            eq(actionJournal.teamId, row.teamId),
            eq(actionJournal.targetId, row.targetId),
            inArray(actionJournal.kind, ['run', 'undo']),
            sql`rowid > ${found.rowid}`,
          ),
        )
        .orderBy(desc(sql`rowid`))
        .get();
      if (blocker !== undefined) {
        conflictJournalId = blocker.id;
        tx.insert(actionJournal)
          .values({
            id: newRecordId(),
            teamId: row.teamId,
            actionId: row.actionId,
            targetId: row.targetId,
            actor: input.actor,
            surface: input.surface,
            kind: 'undo-refused',
            inputHash: inputHash({ undoOf: row.id }),
            createdAt: nowMs(),
          })
          .run();
        return null;
      }
      const inverseInput = parseWith(inverse.inputSchema, { projectId: row.targetId }, 'input');
      archiveOn(tx, row.targetId, row.teamId, inverse.id === projectArchiveAction.id);
      undoneProjectId = row.targetId;
      const undoId = newRecordId();
      tx.insert(actionJournal)
        .values({
          id: undoId,
          teamId: row.teamId,
          actionId: inverse.id,
          targetId: row.targetId,
          actor: input.actor,
          surface: input.surface,
          kind: 'undo',
          inputHash: inputHash(inverseInput),
          createdAt: nowMs(),
        })
        .run();
      return undoId;
    },
    { behavior: 'immediate' },
  );
  if (undoRowId === null) {
    throw new HttpError(
      409,
      `journal ${input.journalId} cannot be undone: the target changed in ${conflictJournalId}`,
      'undo-refused',
      { conflictJournalId },
    );
  }
  if (undoneProjectId !== null)
    deps.hub?.publish(input.teamId, () => ({
      type: 'project.updated',
      projectId: undoneProjectId,
    }));
  return { journalId: undoRowId };
}
