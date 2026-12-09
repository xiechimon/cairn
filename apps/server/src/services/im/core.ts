import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AskUserQuestion,
  ImConnectionRecord,
  ImConnectionStatus,
  ImDiagnosticEvent,
  ImDiagnosticEventKind,
  ImPairedSender,
  ImPairingRequestRecord,
  ImPlatform,
  ImSendFailureReason,
  ImWechatLoginPoll,
  ImWechatLoginStart,
} from '@cairn/shared';
import {
  chatBlockSchema,
  decisionOfOption,
  IM_PLATFORMS,
  imPlatformOfTranscriptRow,
  imTranscriptRowId,
  isAllowedAttachmentExt,
  redactPostText,
  type ServerTextKey,
  SHOW_CHART_TOOL,
  SHOW_DIFF_TOOL,
  serverText,
} from '@cairn/shared';
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { type CommitEffects, runAfterCommit } from '../../db/commit-effects.js';
import {
  attachment,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  externalEffect,
  imConnection,
  imPairingRequest,
  imSeenInbound,
  imTurnOrigin,
  notification,
  todo,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { isStrictNoop } from '../../lib/noop.js';
import type { KeySecretBox } from '../../lib/secret-box.js';
import { answerProposal, dispatchActionWakes, type ProposalStatus } from '../action-proposals.js';
import { attachmentMime } from '../agent-attachments.js';
import {
  extOf,
  isValidFileName,
  validateAttachmentUpload,
  writeAttachmentFile,
} from '../attachments.js';
import {
  answerChiefQuestion,
  type ChiefDeps,
  coordinatorThreadRow,
  enqueueChiefStep,
  ensureChief,
  extractText,
  insertChiefMessageOnce,
} from '../chief.js';
import {
  askQuestionContentOf,
  proposalIdOfCard,
  publishQuestion,
  readQuestion,
} from '../chief-question-store.js';
import { stopChiefTurn } from '../chief-turns.js';
import {
  cancelPendingEffects,
  drainEffects,
  effectDedupeKey,
  effectRegistry,
  failEffect,
  recordEffect,
  retryEffect,
  runEffectRow,
  waitEffect,
} from '../external-effects.js';
import { answerForwardedCard, messageThreadAsUser } from '../thread-message.js';
import { turnProvenance } from '../turn-provenance.js';
import { asSendError } from './errors.js';
import {
  generatePairingCode,
  hasAdminCommandAccess,
  isOwnerAllowlisted,
  isPairingExpired,
  isValidPairingCode,
  PAIRING_MAX_PENDING,
  parseOwnerAllowlist,
} from './pairing.js';
import type { ImAwayNoticeInput, ImRuntimeHooks, ImStepRow } from './runtime.js';
import type {
  ImAdapter,
  ImCardMessageRef,
  ImEnv,
  ImInboundAction,
  ImInboundFile,
  ImInboundMessage,
  ImLiveSession,
  ImOutboundMessage,
} from './types.js';

type ConnectionRow = typeof imConnection.$inferSelect;
type LiveSession = ImLiveSession;

export interface ImServiceDeps extends ChiefDeps {
  box: Pick<KeySecretBox, 'seal' | 'open'>;
  env: ImEnv;
  adapters: Partial<Record<ImPlatform, ImAdapter>>;
  attachmentsDir: string;
  reposDir: string;
  ownerAllowlist?: string;
  publicUrl?: string;
  statusCardDelayMs?: number;
}

export interface ImService {
  runtime: ImRuntimeHooks;
  listConnections(teamId: string): ImConnectionRecord[];
  createConnection(
    teamId: string,
    platform: ImPlatform,
    fields: Record<string, string>,
    opts?: { pairedSenders?: ImPairedSender[] },
  ): Promise<ImConnectionRecord>;
  startWechatLogin(): Promise<ImWechatLoginStart>;
  pollWechatLogin(teamId: string, loginId: string): Promise<ImWechatLoginPoll>;
  deleteConnection(teamId: string, connId: string): Promise<{ ok: true }>;
  reconnectConnection(teamId: string, connId: string): Promise<ImConnectionRecord>;
  listPairingRequests(teamId: string): ImPairingRequestRecord[];
  listDiagnostics(teamId: string, opts?: { connId?: string; limit?: number }): ImDiagnosticEvent[];
  decidePairingRequest(
    teamId: string,
    requestId: string,
    decision: 'approved' | 'rejected',
  ): Promise<ImPairingRequestRecord>;
  approvePairingCode?(teamId: string, code: string): Promise<ImPairingRequestRecord>;
  resume(): Promise<void>;
  shutdown(): Promise<void>;
}

const isSupportedPlatform = (platform: string): platform is ImPlatform =>
  (IM_PLATFORMS as readonly string[]).includes(platform);

const SEND_ATTEMPTS = 4;
const IM_DIAGNOSTICS_MAX_EVENTS = 50;
const IM_STATUS_CARD_DELAY_MS = 15_000;
const TURN_FAILURE_REASONS: readonly [RegExp, ServerTextKey][] = [
  [/ACP initialization timed out/i, 'im_failure_timeout'],
  [/MCP servers did not become ready in time/i, 'im_failure_tools'],
  [/(?:ACP exited|auth_unavailable|运行时与共享服务断开连接)/i, 'im_failure_disconnected'],
  [/team skills distribution failed/i, 'im_failure_skills'],
];
const PROPOSAL_ENDING_KEYS = {
  refused: 'proposal_refused',
  executed: 'proposal_executed',
  failed: 'proposal_failed',
  expired: 'proposal_expired',
  superseded: 'proposal_superseded',
} as const satisfies Record<Exclude<ProposalStatus, 'pending'>, ServerTextKey>;

function scrubFailureLine(text: string): string {
  return (
    text
      .split('\n')[0]
      ?.replace(/https?:\/\/\S+/g, '')
      .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, ' ')
      .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, ' ')
      .replace(/\b(?:sk|pk|ghp|gho|ghs|xox[abprs])[-_][A-Za-z0-9_-]{4,}\b/gi, ' ')
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, ' ')
      .replace(/\b[A-Za-z][A-Za-z0-9.-]*:\d{2,5}\b/g, ' ')
      .replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, ' ')
      .replace(/(?:^|\s)(?:[A-Za-z]:)?[\\/][^\s]+/g, ' ')
      .replace(/\p{Cc}/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[。.!！?？:：]+$/, '')
      .slice(0, 120)
      .trim() ?? ''
  );
}

const AWAY_NOTICE_WINDOW_MS = 10 * 60 * 1000;

const REPLY_ONLY_TOOL_RE = /notify_user|suggest_replies|tool_search/;

function toolCallNameOf(content: unknown): string {
  const parsed = typeof content === 'string' ? safeJson(content) : content;
  const call = (parsed as { call?: { name?: unknown } } | null)?.call;
  return typeof call?.name === 'string' ? call.name : '';
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

interface Origin {
  connId: string;
  chatKey: string;
  senderId: string;
  threadId: string;
}

function questionCard(requestId: string, questions: readonly AskUserQuestion[]) {
  const [question] = questions;
  if (questions.length !== 1 || question === undefined || question.options.length === 0) {
    return undefined;
  }
  return {
    requestId,
    text: `${question.question}\n\n${question.options.map((o, i) => `${i + 1}. ${o.label}${o.description?.trim() ? ` — ${o.description.trim()}` : ''}`).join('\n')}`.trim(),
    buttons: [
      question.options.map((o, i) => ({ label: o.label, value: `imcb:${requestId}:${i}` })),
    ],
  };
}

function sessionOffset(session: LiveSession): string | number | null {
  return typeof session.offset === 'function' ? session.offset() : null;
}

function sendBackoffMs(attempt: number): number {
  return Math.min(5000 * 2 ** attempt, 30_000);
}

function imSendConnId(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const connId = (payload as Record<string, unknown>).connId;
  return typeof connId === 'string' ? connId : null;
}

function imSendNotice(payload: unknown): { notificationId: string } | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const notice = (payload as Record<string, unknown>).notice;
  if (typeof notice !== 'object' || notice === null) return null;
  const notificationId = (notice as Record<string, unknown>).notificationId;
  return typeof notificationId === 'string' ? { notificationId } : null;
}

function awaySubjectSeen(db: Db, subject: string, type: string, snippet: string): boolean {
  const recent = db
    .select({
      type: sql<string | null>`json_extract(${externalEffect.payload}, '$.notice.type')`,
      snippet: sql<string | null>`json_extract(${externalEffect.payload}, '$.notice.snippet')`,
    })
    .from(externalEffect)
    .where(
      and(
        eq(externalEffect.kind, 'im-send'),
        gte(externalEffect.createdAt, nowMs() - AWAY_NOTICE_WINDOW_MS),
        inArray(externalEffect.state, ['pending', 'sending', 'delivered']),
        sql`json_extract(${externalEffect.payload}, '$.notice.subject') = ${subject}`,
      ),
    )
    .all();
  return recent.some((row) => {
    if (type === 'chief_message') {
      return row.type === type ? (row.snippet ?? '') === snippet : row.type !== 'chief_message';
    }
    return row.type === type && (row.snippet ?? '') === snippet;
  });
}

function imSendButtons(raw: unknown): { label: string; value: string }[][] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rows: { label: string; value: string }[][] = [];
  for (const rawRow of raw) {
    if (!Array.isArray(rawRow)) return undefined;
    const row: { label: string; value: string }[] = [];
    for (const rawButton of rawRow) {
      if (typeof rawButton !== 'object' || rawButton === null) return undefined;
      const button = rawButton as Record<string, unknown>;
      if (typeof button.label !== 'string' || typeof button.value !== 'string') return undefined;
      row.push({ label: button.label, value: button.value });
    }
    if (row.length === 0) return undefined;
    rows.push(row);
  }
  return rows.length === 0 ? undefined : rows;
}

function imSendPayload(payload: unknown): { connId: string; message: ImOutboundMessage } | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const raw = payload as Record<string, unknown>;
  if (typeof raw.connId !== 'string' || typeof raw.chatKey !== 'string') return null;
  if (typeof raw.text !== 'string') return null;
  return {
    connId: raw.connId,
    message: {
      chatKey: raw.chatKey,
      text: raw.text,
      ...(typeof raw.replyToMessageId === 'string'
        ? { replyToMessageId: raw.replyToMessageId }
        : {}),
      ...(imSendButtons(raw.buttons) !== undefined ? { buttons: imSendButtons(raw.buttons) } : {}),
    },
  };
}

export function createImService(deps: ImServiceDeps): ImService {
  const imLocale = () => deps.user.locale ?? 'zh';
  const live = new Map<string, LiveSession>();
  const mixed = new Set<string>();
  const imOwnedMessageIds = new Set<string>();
  const queueChains = new Map<string, Promise<void>>();
  const activeStatusByChat = new Map<string, ImCardMessageRef>();
  const pendingStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pairingCodes = new Map<
    string,
    { code: string; requestId: string; connId: string; senderId: string; requestedAt: number }
  >();
  const ownerAllowlist = parseOwnerAllowlist(
    deps.ownerAllowlist ?? process.env.CAIRN_IM_OWNER_ALLOWLIST,
  );
  const statusCardDelayMs = deps.statusCardDelayMs ?? IM_STATUS_CARD_DELAY_MS;
  const cancelPendingStatusTimer = (chatStateKey: string): void => {
    const timer = pendingStatusTimers.get(chatStateKey);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingStatusTimers.delete(chatStateKey);
    }
  };
  const diagnosticsByTeam = new Map<string, ImDiagnosticEvent[]>();
  const stepInboundRefs = new Map<
    string,
    { connId: string; chatKey: string; messageId: string }[]
  >();

  const recordDiagnostic = (
    row: Pick<ConnectionRow, 'id' | 'teamId' | 'platform'> | undefined,
    kind: ImDiagnosticEventKind,
    detail: string | null,
    status: ImConnectionStatus | null = null,
  ): void => {
    if (row === undefined || !isSupportedPlatform(row.platform)) return;
    const trimmed = detail === null ? null : redactPostText(detail).slice(0, 500);
    const list = diagnosticsByTeam.get(row.teamId) ?? [];
    list.push({
      id: newRecordId(),
      teamId: row.teamId,
      connId: row.id,
      platform: row.platform,
      kind,
      status,
      detail: trimmed,
      at: nowMs(),
    });
    if (list.length > IM_DIAGNOSTICS_MAX_EVENTS) {
      list.splice(0, list.length - IM_DIAGNOSTICS_MAX_EVENTS);
    }
    diagnosticsByTeam.set(row.teamId, list);
  };

  const safeReact = async (
    connId: string,
    session: LiveSession,
    chatKey: string,
    messageId: string,
    emoji: string,
    action: 'add' | 'remove',
  ): Promise<void> => {
    if (session.react === undefined) return;
    try {
      await session.react(chatKey, messageId, emoji, action);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordDiagnostic(connRow(connId), 'react_error', `${action}:${emoji} ${msg}`);
    }
  };

  const chainChatTask = (connId: string, chatKey: string, task: () => Promise<void>): void => {
    const key = `${connId}\n${chatKey}`;
    const prev = queueChains.get(key) ?? Promise.resolve();
    const next = prev.then(task).catch(() => {});
    queueChains.set(key, next);
  };

  const connRow = (connId: string): ConnectionRow | undefined =>
    deps.db.select().from(imConnection).where(eq(imConnection.id, connId)).get();

  const requireConn = (teamId: string, connId: string): ConnectionRow => {
    const row = connRow(connId);
    if (row === undefined || row.teamId !== teamId) {
      throw new HttpError(404, `im connection ${connId}`);
    }
    return row;
  };

  const wechatLoginAdapter = (): Required<Pick<ImAdapter, 'loginStart' | 'loginWait'>> => {
    const adapter = deps.adapters.wechat;
    if (adapter?.loginStart === undefined || adapter.loginWait === undefined) {
      throw new HttpError(400, 'wechat qr login is not available');
    }
    return {
      loginStart: adapter.loginStart.bind(adapter),
      loginWait: adapter.loginWait.bind(adapter),
    };
  };

  const recordOf = (row: ConnectionRow): ImConnectionRecord => ({
    id: row.id,
    platform: row.platform,
    accountLabel: row.accountLabel,
    status: row.status,
    statusDetail: row.statusDetail,
    pairedSenders: row.pairedSenders,
    lastSendError: row.lastSendError,
    lastSendErrorReason: row.lastSendErrorReason,
    createdAt: row.createdAt,
  });

  const recordSendFailure = (
    connId: string,
    failure: { message: string; reason: ImSendFailureReason | null },
  ): void => {
    deps.db
      .update(imConnection)
      .set({ lastSendError: failure.message.slice(0, 500), lastSendErrorReason: failure.reason })
      .where(eq(imConnection.id, connId))
      .run();
  };

  const clearSendFailure = (connId: string): void => {
    deps.db
      .update(imConnection)
      .set({ lastSendError: null, lastSendErrorReason: null })
      .where(eq(imConnection.id, connId))
      .run();
  };

  const markStatus = (connId: string, status: ImConnectionStatus, detail: string | null): void => {
    const row = connRow(connId);
    if (row === undefined) return;
    const trimmed = detail === null ? null : redactPostText(detail).slice(0, 500);
    if (row.status === status && row.statusDetail === trimmed) return;
    deps.db
      .update(imConnection)
      .set({ status, statusDetail: trimmed, updatedAt: nowMs() })
      .where(eq(imConnection.id, connId))
      .run();
    recordDiagnostic(row, 'status', trimmed, status);
  };

  const noticeTargets = (teamId: string): { connId: string; chatKey: string }[] =>
    deps.db
      .select()
      .from(imConnection)
      .where(
        and(
          eq(imConnection.teamId, teamId),
          eq(imConnection.status, 'ready'),
          inArray(imConnection.platform, IM_PLATFORMS),
        ),
      )
      .orderBy(desc(imConnection.updatedAt), asc(imConnection.id))
      .all()
      .flatMap((row) => {
        if (!live.has(row.id)) return [];
        const recipient = row.pairedSenders.find(
          (candidate): candidate is typeof candidate & { chatKey: string } =>
            candidate.chatKey !== null && candidate.chatKey !== '',
        );
        return recipient === undefined ? [] : [{ connId: row.id, chatKey: recipient.chatKey }];
      });

  const sanitizeOutbound = (msg: ImOutboundMessage): ImOutboundMessage => ({
    ...msg,
    text: redactPostText(msg.text),
    ...(msg.buttons === undefined
      ? {}
      : {
          buttons: msg.buttons.map((row) =>
            row.map((btn) => ({ ...btn, label: redactPostText(btn.label) })),
          ),
        }),
  });

  const deliverOnce = async (
    connId: string,
    msg: ImOutboundMessage,
    opts?: { allowReplaceStatus?: boolean },
  ): Promise<'delivered' | 'dropped' | 'permanent' | 'failed' | 'offline'> => {
    const session = live.get(connId);
    if (session === undefined) return 'offline';
    const safeMsg = sanitizeOutbound(msg);
    const chatStateKey = `${connId}\n${safeMsg.chatKey}`;
    cancelPendingStatusTimer(chatStateKey);
    const statusRef = activeStatusByChat.get(chatStateKey);
    const hasButtons = safeMsg.buttons !== undefined && safeMsg.buttons.length > 0;
    if (statusRef !== undefined) {
      activeStatusByChat.delete(chatStateKey);
      if (opts?.allowReplaceStatus === true && !hasButtons && session.replaceStatus !== undefined) {
        const replaced = await session.replaceStatus(statusRef, safeMsg).catch(() => false);
        if (replaced) {
          if (live.get(connId) === session) {
            clearSendFailure(connId);
            recordDiagnostic(connRow(connId), 'outbound_ok', 'replaced');
          }
          return 'delivered';
        }
      }
      await session.clearStatus?.(statusRef).catch(() => {});
    }
    for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt += 1) {
      try {
        await session.send(safeMsg);
        if (live.get(connId) === session) {
          clearSendFailure(connId);
          recordDiagnostic(connRow(connId), 'outbound_ok', 'sent');
        }
        return 'delivered';
      } catch (err) {
        const sendErr = asSendError(err);
        const current = live.get(connId) === session;
        if (current && sendErr.authExpired) markStatus(connId, 'expired', sendErr.message);
        if (sendErr.kind === 'drop') {
          if (current)
            recordDiagnostic(connRow(connId), 'outbound_error', `dropped: ${sendErr.message}`);
          return 'dropped';
        }
        if (sendErr.kind === 'permanent') {
          if (current) {
            recordSendFailure(connId, sendErr);
            recordDiagnostic(connRow(connId), 'outbound_error', `permanent: ${sendErr.message}`);
          }
          return 'permanent';
        }
        if (!current) return 'offline';
        if (attempt === SEND_ATTEMPTS - 1) {
          recordSendFailure(connId, sendErr);
          recordDiagnostic(connRow(connId), 'outbound_error', `failed: ${sendErr.message}`);
          return 'failed';
        }
        await deps.env.sleep(sendErr.retryAfterMs ?? sendBackoffMs(attempt));
        if (live.get(connId) !== session) return 'offline';
      }
    }
    return 'failed';
  };

  effectRegistry.set('im-send', {
    policy: 'unsafe',
    scopeGone: (_db, effectRow) => {
      const connId = imSendConnId(effectRow.payload);
      return connId === null || connRow(connId) === undefined;
    },
    send: async (effectRow, db) => {
      const msg = imSendPayload(effectRow.payload);
      if (msg === null) throw failEffect('im-send payload is malformed');
      const notice = imSendNotice(effectRow.payload);
      const noticeStillUnread = () => {
        if (notice === null) return false;
        const row = db
          .select({ readAt: notification.readAt })
          .from(notification)
          .where(eq(notification.id, notice.notificationId))
          .get();
        return row !== undefined && row.readAt === null;
      };
      if (notice !== null && !noticeStillUnread()) return { skipped: 'seen' };
      const outcome = await deliverOnce(msg.connId, msg.message, {
        allowReplaceStatus: effectRow.stepId !== null,
      });
      if (outcome === 'delivered') return { sent: true };
      if (notice !== null && noticeStillUnread()) {
        const teamId = connRow(msg.connId)?.teamId;
        if (teamId !== undefined) {
          for (const target of noticeTargets(teamId)) {
            if (target.connId === msg.connId) continue;
            const next = await deliverOnce(target.connId, {
              ...msg.message,
              chatKey: target.chatKey,
            });
            if (next === 'delivered') {
              db.update(notification)
                .set({ deliveryTarget: `im:${target.connId}` })
                .where(eq(notification.id, notice.notificationId))
                .run();
              return { sent: true, connectionId: target.connId };
            }
          }
        }
      }
      if (outcome === 'offline') throw waitEffect('im session offline');
      if (outcome === 'permanent' || outcome === 'dropped')
        throw failEffect(`im send refused (${outcome})`);
      throw retryEffect('im send attempts exhausted');
    },
  });

  const enqueueSend = (
    connId: string,
    rawMsg: ImOutboundMessage,
    scope?: {
      kind: 'step' | 'imConnection';
      id: string;
      stepId?: string;
      claimGeneration?: number;
      dedupe: string;
      slot?: string;
      requestId?: string;
      owned?: string[];
      senderId?: string;
      deliveryId?: string;
      notice?: {
        subject: string;
        type: string;
        notificationId: string;
        snippet: string;
      };
      defer?: CommitEffects;
    },
  ): void => {
    const msg = sanitizeOutbound(rawMsg);
    const conn = connRow(connId);
    if (conn === undefined) return;
    const { row } = recordEffect(deps.db, {
      teamId: conn.teamId,
      scopeKind: scope?.kind ?? 'imConnection',
      scopeId: scope?.id ?? connId,
      stepId: scope?.stepId,
      claimGeneration: scope?.claimGeneration,
      kind: 'im-send',
      dedupeKey: effectDedupeKey(
        'im-send',
        connId,
        msg.chatKey,
        scope?.dedupe ?? '',
        ...(scope?.slot !== undefined
          ? [scope.slot]
          : [msg.text, msg.replyToMessageId ?? '', JSON.stringify(msg.buttons ?? null)]),
      ),
      payload: {
        connId,
        chatKey: msg.chatKey,
        text: msg.text,
        replyToMessageId: msg.replyToMessageId ?? null,
        buttons: msg.buttons ?? null,
        requestId: scope?.requestId ?? null,
        owned: scope?.owned ?? null,
        originSenderId: scope?.senderId ?? null,
        deliveryId: scope?.deliveryId ?? null,
        notice: scope?.notice ?? null,
      },
    });
    if (row.state !== 'pending') return;
    const dispatch = () => {
      chainChatTask(connId, msg.chatKey, async () => {
        await runEffectRow(deps.db, effectRegistry, row.id);
      });
    };
    if (scope?.defer !== undefined) runAfterCommit(scope.defer, 'imAwaySend', dispatch);
    else dispatch();
  };

  const sendToOrigin = (
    origin: Origin,
    text: string,
    stepRef: { id: string; claimedAt?: number | null },
    card?: { requestId: string; buttons: { label: string; value: string }[][]; owned: string[] },
  ): void => {
    const trimmed = text.trim();
    if (trimmed === '') return;
    enqueueSend(
      origin.connId,
      {
        chatKey: origin.chatKey,
        text: trimmed,
        ...(card !== undefined ? { buttons: card.buttons } : {}),
      },
      {
        kind: 'step',
        id: stepRef.id,
        stepId: stepRef.id,
        ...(stepRef.claimedAt !== null && stepRef.claimedAt !== undefined
          ? { claimGeneration: stepRef.claimedAt }
          : {}),
        dedupe: `${stepRef.id}:${card?.requestId ?? ''}`,
        ...(card !== undefined
          ? { requestId: card.requestId, owned: card.owned, senderId: origin.senderId }
          : {}),
      },
    );
    for (const id of card?.owned ?? []) imOwnedMessageIds.add(id);
  };

  const originOf = (stepId: string): Origin | undefined => {
    const row = deps.db.select().from(imTurnOrigin).where(eq(imTurnOrigin.stepId, stepId)).get();
    if (row === undefined) return undefined;
    return {
      connId: row.connId,
      chatKey: row.chatKey,
      senderId: row.senderId,
      threadId: row.threadId,
    };
  };

  const turnOwners = (stepId: string): Set<string> => {
    const owners = new Set<string>();
    const inputs = deps.db
      .select({ ownerMessageIds: coordinatorInput.ownerMessageIds })
      .from(coordinatorInput)
      .where(and(eq(coordinatorInput.stepId, stepId), ne(coordinatorInput.state, 'released')))
      .all();
    for (const input of inputs) {
      for (const id of input.ownerMessageIds ?? []) owners.add(id);
    }
    return owners;
  };

  const imOwned = (id: string): boolean => {
    if (imPlatformOfTranscriptRow(id) !== null) return true;
    if (imOwnedMessageIds.has(id)) return true;
    const found = deps.db
      .select({ id: externalEffect.id })
      .from(externalEffect)
      .where(
        and(
          eq(externalEffect.kind, 'im-send'),
          sql`exists (select 1 from json_each(${externalEffect.payload}, '$.owned') where value = ${id})`,
        ),
      )
      .get();
    if (found === undefined) return false;
    imOwnedMessageIds.add(id);
    return true;
  };

  const turnIsImOnly = (stepId: string): boolean => {
    if (mixed.has(stepId)) return false;
    for (const id of turnOwners(stepId)) {
      if (!imOwned(id)) return false;
    }
    return true;
  };

  const turnRowsSince = (stepRow: ImStepRow) => {
    const since = stepRow.claimedAt ?? stepRow.createdAt;
    return gte(chiefMessage.createdAt, since);
  };

  const lastAssistantText = (stepRow: ImStepRow): string | null => {
    const rows = deps.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, stepRow.buildId),
          eq(chiefMessage.role, 'assistant'),
          turnRowsSince(stepRow),
          sql`CASE WHEN json_valid(${chiefMessage.content}) THEN json_type(${chiefMessage.content}) != 'object' ELSE 0 END`,
        ),
      )
      .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
      .limit(20)
      .all();
    for (const row of rows) {
      const text = extractText(row.content);
      if (text !== null && text.trim() !== '') return text.trim();
    }
    return null;
  };

  const turnFailureText = (stepRow: ImStepRow): string => {
    const row = deps.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `chief-err-${stepRow.id}`))
      .get();
    let message = '';
    if (typeof row?.content === 'string') {
      try {
        const parsed = JSON.parse(row.content) as { message?: unknown } | null;
        if (typeof parsed?.message === 'string') message = parsed.message;
      } catch {}
    }
    const locale = imLocale();
    const known = TURN_FAILURE_REASONS.find(([pattern]) => pattern.test(message));
    const scrubbed = known === undefined ? scrubFailureLine(message) : serverText(locale, known[1]);
    const sentence = scrubbed === '' ? serverText(locale, 'im_failure_unknown') : scrubbed;
    return serverText(locale, 'im_turn_failed', { reason: sentence });
  };

  const blockFallbacks = (stepRow: ImStepRow): string[] => {
    const rows = deps.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, stepRow.buildId),
          eq(chiefMessage.role, 'assistant'),
          turnRowsSince(stepRow),
          sql`json_valid(${chiefMessage.content}) AND json_extract(${chiefMessage.content}, '$.call.name') IN (${SHOW_DIFF_TOOL}, ${SHOW_CHART_TOOL})`,
        ),
      )
      .orderBy(chiefMessage.createdAt, sql`rowid`)
      .all();
    return rows.flatMap((row) => {
      const call = (row.content as { call?: { result?: unknown; isError?: boolean } } | null)?.call;
      if (call?.isError === true) return [];
      const text = extractText(call?.result);
      if (text === null) return [];
      try {
        const block = chatBlockSchema.safeParse(JSON.parse(text));
        return block.success ? [block.data.fallbackMarkdown] : [];
      } catch {
        return [];
      }
    });
  };

  const sniffExt = (bytes: Buffer): string | null => {
    const starts = (hex: string) =>
      bytes.subarray(0, hex.length / 2).equals(Buffer.from(hex, 'hex'));
    if (starts('89504e470d0a1a0a')) return 'png';
    if (starts('ffd8ff')) return 'jpg';
    const head6 = bytes.subarray(0, 6).toString('latin1');
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'gif';
    if (
      bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
      bytes.subarray(8, 12).toString('latin1') === 'WEBP'
    )
      return 'webp';
    if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      for (const ch of text) {
        const code = ch.charCodeAt(0);
        if (code < 32 && code !== 9 && code !== 10 && code !== 13) return null;
      }
      return 'txt';
    } catch {
      return null;
    }
  };

  const storeInboundFile = (
    teamId: string,
    connId: string,
    file: ImInboundFile,
    index: number,
  ): { id: string; name: string; key: string } => {
    const bytes = Buffer.from(file.dataBase64 ?? '', 'base64');
    const named = isValidFileName(file.name) ? file.name : `im-file-${index}`;
    const fileName = isAllowedAttachmentExt(extOf(named))
      ? named
      : `im-file-${index}.${sniffExt(bytes) ?? 'bin'}`;
    const mimeType = attachmentMime(fileName, bytes);
    validateAttachmentUpload(
      { db: deps.db, teamId },
      { fileName, mimeType, size: bytes.length, scope: 'message' },
    );
    const id = newRecordId();
    const key = `${teamId}/${id}.${extOf(fileName)}`;
    writeAttachmentFile(deps.attachmentsDir, key, bytes);
    try {
      deps.db
        .insert(attachment)
        .values({
          id,
          teamId,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          createdBy: `im:${connId}`,
          fileName,
          mimeType,
          sizeBytes: bytes.length,
          storageKey: key,
          grantId: newRecordId(),
          scope: 'message',
          status: 'ready',
          createdAt: nowMs(),
        })
        .run();
    } catch (error) {
      rmSync(join(deps.attachmentsDir, key), { force: true });
      throw error;
    }
    return { id, name: fileName, key };
  };

  const inboundUserText = (msg: ImInboundMessage, stored: { name: string; key: string }[]) => {
    const tokens = stored.map((file) => `![${file.name}](attachment:${file.key})`);
    const text = msg.text.trim();
    return [...tokens, ...(text === '' ? [] : [text])].join('\n');
  };

  const inboundPrompt = (
    row: ConnectionRow,
    msg: ImInboundMessage,
    stored: { id: string; name: string }[],
    dropped: number,
  ): string => {
    const where = msg.chat.kind === 'group' ? `群聊「${msg.chat.title ?? msg.chat.key}」` : '私聊';
    const who = msg.sender.name ?? `sender ${msg.sender.id}`;
    const lines = [
      `主人通过 ${row.platform} ${where}收到 ${who} 的消息。对方在等你回复，这不是后台事件：照平时一样处理，该建任务就建，该查就查，回复会发回同一个聊天。`,
      '',
      msg.text === '' ? '（这条消息没有文字，只有下面的附件。）' : msg.text,
    ];
    if (stored.length > 0) {
      lines.push('', '对方发来的附件（用 attachment 工具打开 attachment= 的 id）：');
      for (const file of stored) lines.push(`- ${file.name} attachment=${file.id}`);
    }
    if (dropped > 0) lines.push(`（另有 ${dropped} 个附件没有取到。）`);
    return lines.join('\n');
  };

  const savePollOffset = (connId: string, offset: string | number): string | null => {
    const row = connRow(connId);
    if (row === undefined) return null;
    const value = String(offset);
    if (row.pollOffset === value) return value;
    deps.db
      .update(imConnection)
      .set({ pollOffset: value, updatedAt: nowMs() })
      .where(eq(imConnection.id, connId))
      .run();
    return value;
  };

  const persistPollOffset = (connId: string, row: ConnectionRow): void => {
    const session = live.get(connId);
    if (session === undefined) return;
    const offset = sessionOffset(session);
    if (offset === null) return;
    const saved = savePollOffset(connId, offset);
    if (saved !== null) row.pollOffset = saved;
  };

  const saveSecretField = (connId: string, key: string, value: string): void => {
    const row = connRow(connId);
    if (row === undefined) return;
    let fields: Record<string, string>;
    try {
      fields = openFields(row);
    } catch {
      return;
    }
    if (fields[key] === value) return;
    deps.db
      .update(imConnection)
      .set({
        secretCipher: deps.box.seal(JSON.stringify({ ...fields, [key]: value })),
        updatedAt: nowMs(),
      })
      .where(eq(imConnection.id, connId))
      .run();
  };

  const findPendingCardChoice = (
    connId: string,
    chatKey: string,
    text: string,
  ): { requestId: string; optionIndex: number } | null => {
    const trimmed = text.trim();
    if (trimmed === '') return null;
    const ascii = trimmed.replace(/[０-９]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    );
    const numMatch = /^([1-9]\d?)[.。、]?$/.exec(ascii);
    const numericIndex = numMatch === null ? null : Number(numMatch[1]) - 1;
    const normalizedLabel = trimmed.toLowerCase();
    const recentCards = deps.db
      .select({ payload: externalEffect.payload })
      .from(externalEffect)
      .where(
        and(
          eq(externalEffect.kind, 'im-send'),
          eq(externalEffect.state, 'delivered'),
          sql`json_extract(${externalEffect.payload}, '$.connId') = ${connId}`,
          sql`json_extract(${externalEffect.payload}, '$.chatKey') = ${chatKey}`,
          sql`json_extract(${externalEffect.payload}, '$.requestId') IS NOT NULL`,
        ),
      )
      .orderBy(desc(externalEffect.createdAt), sql`rowid desc`)
      .limit(5)
      .all();
    for (const effect of recentCards) {
      const requestId =
        typeof effect.payload === 'object' &&
        effect.payload !== null &&
        typeof (effect.payload as Record<string, unknown>).requestId === 'string'
          ? ((effect.payload as Record<string, unknown>).requestId as string)
          : null;
      if (requestId === null) continue;
      const card = deps.db
        .select({ content: chiefMessage.content })
        .from(chiefMessage)
        .where(eq(chiefMessage.id, requestId))
        .get();
      const content = card === undefined ? null : askQuestionContentOf(card.content);
      if (content === null || content.status !== 'pending' || content.questions.length !== 1) {
        continue;
      }
      const [question] = content.questions;
      if (question === undefined || question.options.length === 0) continue;
      if (numericIndex !== null) {
        return numericIndex >= 0 && numericIndex < question.options.length
          ? { requestId, optionIndex: numericIndex }
          : null;
      }
      const labelIndex = question.options.findIndex(
        (option) => option.label.trim().toLowerCase() === normalizedLabel,
      );
      return labelIndex >= 0 ? { requestId, optionIndex: labelIndex } : null;
    }
    return null;
  };

  const rememberInbound = (connId: string, messageId: string): boolean => {
    const res = deps.db
      .insert(imSeenInbound)
      .values({ connId, messageId, createdAt: nowMs() })
      .onConflictDoNothing()
      .run();
    if (res.changes === 0) return false;
    const cutoff = deps.db
      .select({ createdAt: imSeenInbound.createdAt })
      .from(imSeenInbound)
      .where(eq(imSeenInbound.connId, connId))
      .orderBy(desc(imSeenInbound.createdAt), desc(imSeenInbound.messageId))
      .limit(1)
      .offset(500)
      .get();
    if (cutoff !== undefined) {
      deps.db
        .delete(imSeenInbound)
        .where(
          and(
            eq(imSeenInbound.connId, connId),
            sql`${imSeenInbound.createdAt} < ${cutoff.createdAt}`,
          ),
        )
        .run();
    }
    return true;
  };

  const recordPairingRequest = (row: ConnectionRow, msg: ImInboundMessage): void => {
    const now = nowMs();
    const existing = deps.db
      .select()
      .from(imPairingRequest)
      .where(and(eq(imPairingRequest.connId, row.id), eq(imPairingRequest.senderId, msg.sender.id)))
      .get();
    if (existing !== undefined) {
      if (existing.status === 'pending' && !isPairingExpired(existing.requestedAt, now)) {
        deps.db
          .update(imPairingRequest)
          .set({
            senderName: msg.sender.name,
            chatKey: msg.chat.key,
            updatedAt: now,
          })
          .where(eq(imPairingRequest.id, existing.id))
          .run();
        return;
      }
      if (existing.status === 'rejected') {
        return;
      }
      // Expired pending request: issue a fresh 8-char pairing code and reset TTL.
      const code = generatePairingCode();
      deps.db
        .update(imPairingRequest)
        .set({
          senderName: msg.sender.name,
          chatKey: msg.chat.key,
          status: 'pending',
          requestedAt: now,
          decidedAt: null,
          updatedAt: now,
        })
        .where(eq(imPairingRequest.id, existing.id))
        .run();
      pairingCodes.set(`${row.id}\n${msg.sender.id}`, {
        code,
        requestId: existing.id,
        connId: row.id,
        senderId: msg.sender.id,
        requestedAt: now,
      });
      enqueueSend(
        row.id,
        {
          chatKey: msg.chat.key,
          text: `${serverText(imLocale(), 'im_pairing_requested')} (${code})`,
          replyToMessageId: msg.messageId,
        },
        { kind: 'imConnection', id: row.id, dedupe: `pairing:${msg.sender.id}:${now}` },
      );
      return;
    }
    const activePendingCount = deps.db
      .select({ requestedAt: imPairingRequest.requestedAt })
      .from(imPairingRequest)
      .where(and(eq(imPairingRequest.connId, row.id), eq(imPairingRequest.status, 'pending')))
      .all()
      .filter((entry) => !isPairingExpired(entry.requestedAt, now)).length;
    if (activePendingCount >= PAIRING_MAX_PENDING) {
      recordDiagnostic(row, 'inbound', 'pairing_limit_reached');
      return;
    }
    const requestId = newRecordId();
    const code = generatePairingCode();
    deps.db
      .insert(imPairingRequest)
      .values({
        id: requestId,
        connId: row.id,
        senderId: msg.sender.id,
        senderName: msg.sender.name,
        chatKey: msg.chat.key,
        status: 'pending',
        requestedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    pairingCodes.set(`${row.id}\n${msg.sender.id}`, {
      code,
      requestId,
      connId: row.id,
      senderId: msg.sender.id,
      requestedAt: now,
    });
    enqueueSend(
      row.id,
      {
        chatKey: msg.chat.key,
        text: `${serverText(imLocale(), 'im_pairing_requested')} (${code})`,
        replyToMessageId: msg.messageId,
      },
      { kind: 'imConnection', id: row.id, dedupe: `pairing:${msg.sender.id}` },
    );
  };

  const trackInboundLifecycle = (connId: string, msg: ImInboundMessage, stepId: string): void => {
    const refs = stepInboundRefs.get(stepId) ?? [];
    refs.push({ connId, chatKey: msg.chat.key, messageId: msg.messageId });
    stepInboundRefs.set(stepId, refs);
    const chatStateKey = `${connId}\n${msg.chat.key}`;
    cancelPendingStatusTimer(chatStateKey);
    const baseUrl = (deps.publicUrl ?? process.env.CAIRN_PUBLIC_URL ?? '').replace(/\/+$/, '');
    const deepLink = baseUrl !== '' ? `${baseUrl}/?thread=${encodeURIComponent(stepId)}` : '';
    const statusText =
      deepLink !== ''
        ? `${serverText(imLocale(), 'im_working')} (${deepLink})`
        : serverText(imLocale(), 'im_working');
    const timer = setTimeout(() => {
      pendingStatusTimers.delete(chatStateKey);
      chainChatTask(connId, msg.chat.key, async () => {
        const session = live.get(connId);
        if (session === undefined) return;
        if (!activeStatusByChat.has(chatStateKey) && session.postStatus !== undefined) {
          const ref = await session.postStatus(msg.chat.key, statusText).catch(() => null);
          if (ref !== null) activeStatusByChat.set(chatStateKey, ref);
        }
      });
    }, statusCardDelayMs);
    timer.unref?.();
    pendingStatusTimers.set(chatStateKey, timer);
    chainChatTask(connId, msg.chat.key, async () => {
      const session = live.get(connId);
      if (session === undefined) return;
      await safeReact(connId, session, msg.chat.key, msg.messageId, 'eyes', 'add');
    });
  };

  const handleStopCommand = (connId: string, row: ConnectionRow, msg: ImInboundMessage): void => {
    const active = deps.db
      .select({
        stepId: imTurnOrigin.stepId,
        threadId: imTurnOrigin.threadId,
      })
      .from(imTurnOrigin)
      .innerJoin(chiefThread, eq(chiefThread.id, imTurnOrigin.threadId))
      .where(
        and(
          eq(imTurnOrigin.connId, connId),
          eq(imTurnOrigin.chatKey, msg.chat.key),
          eq(imTurnOrigin.senderId, msg.sender.id),
          isNotNull(chiefThread.activeRun),
        ),
      )
      .orderBy(desc(imTurnOrigin.createdAt))
      .get();
    if (active === undefined) {
      enqueueSend(
        connId,
        {
          chatKey: msg.chat.key,
          text: serverText(imLocale(), 'im_stop_none_active'),
          replyToMessageId: msg.messageId,
        },
        { kind: 'imConnection', id: connId, dedupe: `stop-idle:${msg.messageId}` },
      );
      return;
    }
    const owners = deps.db
      .select({ ownerMessageIds: coordinatorInput.ownerMessageIds })
      .from(coordinatorInput)
      .where(eq(coordinatorInput.stepId, active.stepId))
      .all()
      .flatMap((input) => input.ownerMessageIds ?? []);
    try {
      stopChiefTurn(deps, row.teamId, active.threadId, owners[0]);
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 409)) throw err;
    }
  };

  const onMessage = (connId: string, msg: ImInboundMessage): void => {
    const session = live.get(connId);
    const row = connRow(connId);
    if (session === undefined || row === undefined) return;
    persistPollOffset(connId, row);
    if (!rememberInbound(connId, msg.messageId)) return;
    const pairedSender = row.pairedSenders.find((sender) => sender.id === msg.sender.id);
    const allowlisted = isOwnerAllowlisted(msg.sender.id, ownerAllowlist);
    const paired = pairedSender !== undefined || allowlisted;
    recordDiagnostic(
      row,
      'inbound',
      `kind=${msg.chat.kind} paired=${paired ? 'yes' : 'no'} files=${msg.images.length + msg.files.length}`,
    );
    if (!paired) {
      recordPairingRequest(row, msg);
      return;
    }
    const canRunAdminCommands = hasAdminCommandAccess(pairedSender, msg.sender.id, ownerAllowlist);
    if (msg.images.length === 0 && msg.files.length === 0 && msg.text.trim() !== '') {
      const cardChoice = findPendingCardChoice(connId, msg.chat.key, msg.text);
      if (cardChoice !== null) {
        answerCard(connId, row, {
          chat: msg.chat,
          sender: msg.sender,
          value: `imcb:${cardChoice.requestId}:${cardChoice.optionIndex}`,
          messageId: msg.messageId,
        });
        return;
      }
      if (/^(stop|cancel)$/i.test(msg.text.trim())) {
        if (!canRunAdminCommands) {
          enqueueSend(
            connId,
            {
              chatKey: msg.chat.key,
              text: 'Admin commands require owner access.',
              replyToMessageId: msg.messageId,
            },
            { kind: 'imConnection', id: connId, dedupe: `admin-denied:${msg.messageId}` },
          );
          return;
        }
        handleStopCommand(connId, row, msg);
        return;
      }
      const directMatch =
        /^\/to\s+#?(\d+)\s+([\s\S]+)$/i.exec(msg.text.trim()) ??
        /^#(\d+)\s+([\s\S]+)$/.exec(msg.text.trim());
      if (directMatch !== null) {
        if (!canRunAdminCommands) {
          enqueueSend(
            connId,
            {
              chatKey: msg.chat.key,
              text: 'Admin commands require owner access.',
              replyToMessageId: msg.messageId,
            },
            { kind: 'imConnection', id: connId, dedupe: `admin-denied:${msg.messageId}` },
          );
          return;
        }
        const seqNum = Number(directMatch[1]);
        const directContent = (directMatch[2] ?? '').trim();
        if (Number.isInteger(seqNum) && seqNum > 0 && directContent !== '') {
          const targets = deps.db
            .select({ id: todo.id, seqNum: todo.seqNum })
            .from(todo)
            .where(
              and(eq(todo.teamId, row.teamId), eq(todo.seqNum, seqNum), isNull(todo.archivedAt)),
            )
            .all();
          if (targets.length === 1 && targets[0] !== undefined) {
            const target = targets[0];
            chainChatTask(connId, msg.chat.key, async () => {
              try {
                const sent = await messageThreadAsUser(
                  deps as never,
                  row.teamId,
                  target.id,
                  { content: directContent, clientMessageId: `im:${connId}:${msg.messageId}` },
                  { origin: 'user' },
                );
                enqueueSend(
                  connId,
                  {
                    chatKey: msg.chat.key,
                    text: `✓ #${target.seqNum} (${sent.delivered})`,
                    replyToMessageId: msg.messageId,
                  },
                  { kind: 'imConnection', id: connId, dedupe: `direct:${msg.messageId}` },
                );
              } catch (err) {
                enqueueSend(
                  connId,
                  {
                    chatKey: msg.chat.key,
                    text: err instanceof Error ? err.message : String(err),
                    replyToMessageId: msg.messageId,
                  },
                  { kind: 'imConnection', id: connId, dedupe: `direct-err:${msg.messageId}` },
                );
              }
            });
            return;
          }
        }
      }
    }
    const stored: { id: string; name: string; key: string }[] = [];
    let dropped = 0;
    for (const [index, file] of [...msg.images, ...msg.files].entries()) {
      if (file.dataBase64 === null) {
        dropped += 1;
        continue;
      }
      try {
        stored.push(storeInboundFile(row.teamId, connId, file, index));
      } catch {
        dropped += 1;
      }
    }
    const chiefRow = ensureChief(deps, row.teamId);
    const threadRow = coordinatorThreadRow(deps, chiefRow);
    const bodyText = inboundPrompt(row, msg, stored, dropped);
    const userText = inboundUserText(msg, stored);
    const userRowValues = (stepId: string, seq: number) => ({
      id: imTranscriptRowId(row.platform, stepId, seq),
      threadId: threadRow.id,
      role: 'user' as const,
      content: userText,
      projectId: threadRow.projectId,
      origin: 'user' as const,
      createdAt: nowMs(),
    });
    const writeUserRow = (stepId: string, seq: number) => {
      if (userText === '') return null;
      const values = userRowValues(stepId, seq);
      const written = insertChiefMessageOnce(deps.db, values);
      return written === null ? null : values;
    };
    const rowSeq = (stepId: string): number => {
      if (userText === '') return 0;
      const base = imTranscriptRowId(row.platform, stepId);
      const prefix = `${base}%`;
      return deps.db
        .select({ id: chiefMessage.id })
        .from(chiefMessage)
        .where(and(eq(chiefMessage.threadId, threadRow.id), sql`${chiefMessage.id} like ${prefix}`))
        .all()
        .filter((row) => row.id === base || /^-\d+$/.test(row.id.slice(base.length))).length;
    };
    let coalescedRow: ReturnType<typeof writeUserRow> = null;
    let coalescedStepId: string | null = null;
    const coalescePending = () => {
      const pendingRows = deps.db
        .select()
        .from(coordinatorInput)
        .where(
          and(
            eq(coordinatorInput.threadId, threadRow.id),
            eq(coordinatorInput.state, 'pending'),
            eq(coordinatorInput.kind, 'initial'),
          ),
        )
        .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
        .all();
      for (const candidate of pendingRows) {
        const origin = originOf(candidate.stepId);
        if (
          origin === undefined ||
          origin.connId !== connId ||
          origin.chatKey !== msg.chat.key ||
          !(turnProvenance(candidate.content) ?? '').startsWith('im:') ||
          !turnIsImOnly(candidate.id)
        ) {
          continue;
        }
        const updatedPrompt = candidate.content
          ? `${candidate.content}\n\n---\n\n${bodyText}`
          : bodyText;
        const written = writeUserRow(candidate.id, rowSeq(candidate.id) + 1);
        if (written === null && userText !== '') continue;
        const ownerMessageIds =
          written === null
            ? candidate.ownerMessageIds
            : [...(candidate.ownerMessageIds ?? []), written.id];
        const res = deps.db
          .update(coordinatorInput)
          .set({ content: updatedPrompt, ownerMessageIds })
          .where(and(eq(coordinatorInput.id, candidate.id), eq(coordinatorInput.state, 'pending')))
          .run();
        if (res.changes === 1) {
          coalescedRow = written;
          coalescedStepId = candidate.id;
          return true;
        }
        if (written !== null) {
          deps.db.delete(chiefMessage).where(eq(chiefMessage.id, written.id)).run();
        }
      }
      return false;
    };
    if (deps.db.transaction(() => coalescePending())) {
      if (coalescedRow !== null) deps.convHub?.publishMessage(threadRow.id, coalescedRow);
      if (coalescedStepId !== null) trackInboundLifecycle(connId, msg, coalescedStepId);
      return;
    }
    const stepId = newRecordId();
    const userRow = deps.db.transaction(() => {
      const written = writeUserRow(stepId, 1);
      enqueueChiefStep(deps, threadRow.id, {
        id: stepId,
        prompt: bodyText,
        trigger: 'wake',
        provenance: `im:${row.platform}:${connId}:${msg.chat.key}`,
        ownerMessageIds: written === null ? [] : [written.id],
        turnOrigin: 'woken',
      });
      return written;
    });
    if (userRow !== null) deps.convHub?.publishMessage(threadRow.id, userRow);
    deps.db
      .insert(imTurnOrigin)
      .values({
        stepId,
        connId,
        chatKey: msg.chat.key,
        senderId: msg.sender.id,
        threadId: threadRow.id,
        createdAt: nowMs(),
      })
      .onConflictDoNothing()
      .run();
    trackInboundLifecycle(connId, msg, stepId);
  };

  const onStatus = (connId: string, status: ImConnectionStatus, detail?: string): void => {
    markStatus(connId, status, detail ?? null);
  };

  const imCallback = (value: string): { requestId: string; optionIndex: number } | null => {
    const m = /^imcb:(.+):(\d+)$/.exec(value);
    if (m === null) return null;
    const optionIndex = Number(m[2]);
    if (!Number.isInteger(optionIndex) || optionIndex < 0) return null;
    return { requestId: m[1] ?? '', optionIndex };
  };

  const attachOrigin = (
    connId: string,
    action: ImInboundAction,
    threadId: string,
    stepId: string,
  ): void => {
    deps.db
      .insert(imTurnOrigin)
      .values({
        stepId,
        connId,
        chatKey: action.chat.key,
        senderId: action.sender.id,
        threadId,
        createdAt: nowMs(),
      })
      .onConflictDoNothing()
      .run();
  };

  const settleCardUi = (connId: string, action: ImInboundAction, summary: string): void => {
    if (action.cardMessage === undefined) return;
    void live
      .get(connId)
      ?.settleCard?.(action.cardMessage, summary)
      .catch(() => {});
  };

  const stepAlreadySentToIm = (stepId: string): boolean =>
    deps.db
      .select({ id: externalEffect.id })
      .from(externalEffect)
      .where(and(eq(externalEffect.kind, 'im-send'), eq(externalEffect.stepId, stepId)))
      .get() !== undefined;

  const unsentFinalAssistantText = (
    stepRow: ImStepRow,
    opts?: { isDirectUserTurn?: boolean },
  ): string | null => {
    const effects = deps.db
      .select({ createdAt: externalEffect.createdAt, payload: externalEffect.payload })
      .from(externalEffect)
      .where(and(eq(externalEffect.kind, 'im-send'), eq(externalEffect.stepId, stepRow.id)))
      .all();
    if (effects.length === 0) {
      const text = lastAssistantText(stepRow);
      return isStrictNoop(text, opts) ? null : text;
    }
    const sentTexts = new Set<string>();
    let lastNoticeAt = 0;
    let lastEffectIsCard = false;
    for (const effect of effects) {
      const payload =
        typeof effect.payload === 'object' && effect.payload !== null
          ? (effect.payload as Record<string, unknown>)
          : null;
      const requestId = typeof payload?.requestId === 'string' ? payload.requestId : null;
      if (requestId !== null) {
        const cardRow = deps.db
          .select({ content: chiefMessage.content })
          .from(chiefMessage)
          .where(eq(chiefMessage.id, requestId))
          .get();
        const card = cardRow === undefined ? null : askQuestionContentOf(cardRow.content);
        if (card === null || card.status === 'pending' || card.parkedAt !== undefined) return null;
      }
      if (typeof payload?.text === 'string' && payload.text.trim() !== '') {
        sentTexts.add(payload.text.trim());
      }
      if (effect.createdAt >= lastNoticeAt) {
        lastNoticeAt = effect.createdAt;
        lastEffectIsCard = requestId !== null;
      }
    }
    const sinceClaim = turnRowsSince(stepRow);
    if (!lastEffectIsCard) {
      const turnCalls = deps.db
        .select({ content: chiefMessage.content, createdAt: chiefMessage.createdAt })
        .from(chiefMessage)
        .where(
          and(
            eq(chiefMessage.threadId, stepRow.buildId),
            eq(chiefMessage.role, 'assistant'),
            sinceClaim,
            sql`json_valid(${chiefMessage.content}) AND json_extract(${chiefMessage.content}, '$.kind') = 'toolcall'`,
          ),
        )
        .all()
        .map((row) => ({ name: toolCallNameOf(row.content), createdAt: row.createdAt }));
      const noticeCalls = turnCalls.filter((row) => row.name === 'notify_user');
      const noticeCallAt =
        noticeCalls.length === 0
          ? lastNoticeAt
          : Math.max(...noticeCalls.map((row) => row.createdAt));
      const workedAfterNotice = turnCalls.some(
        (row) => row.createdAt >= noticeCallAt && !REPLY_ONLY_TOOL_RE.test(row.name),
      );
      if (!workedAfterNotice) return null;
    }
    const latestNoticeRow = deps.db
      .select({ rowid: sql<number>`rowid` })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, stepRow.buildId),
          eq(chiefMessage.role, 'system'),
          sinceClaim,
          sql`json_valid(${chiefMessage.content}) AND json_extract(${chiefMessage.content}, '$.kind') = 'chief_notice'`,
        ),
      )
      .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
      .limit(1)
      .get();
    const candidates = deps.db
      .select({
        content: chiefMessage.content,
        createdAt: chiefMessage.createdAt,
        rowid: sql<number>`rowid`,
      })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, stepRow.buildId),
          eq(chiefMessage.role, 'assistant'),
          sinceClaim,
          sql`CASE WHEN json_valid(${chiefMessage.content}) THEN json_type(${chiefMessage.content}) != 'object' ELSE 0 END`,
        ),
      )
      .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
      .limit(20)
      .all();
    for (const row of candidates) {
      const raw = extractText(row.content);
      if (raw === null || raw.trim() === '') continue;
      const trimmed = raw.trim();
      if (row.createdAt < lastNoticeAt) return null;
      if (
        row.createdAt === lastNoticeAt &&
        latestNoticeRow !== undefined &&
        row.rowid <= latestNoticeRow.rowid
      ) {
        return null;
      }
      if (sentTexts.has(trimmed)) return null;
      if (isStrictNoop(trimmed, opts)) return null;
      if (/\bnotify_user\b|\bprovenance\s*[:=]/i.test(trimmed)) return null;
      return trimmed;
    }
    return null;
  };

  const answerCard = (connId: string, row: ConnectionRow, action: ImInboundAction): void => {
    const parsed = imCallback(action.value);
    if (parsed === null) return;
    const delivered = deps.db
      .select({ id: externalEffect.id, payload: externalEffect.payload })
      .from(externalEffect)
      .where(
        and(
          eq(externalEffect.kind, 'im-send'),
          eq(externalEffect.state, 'delivered'),
          sql`json_extract(${externalEffect.payload}, '$.connId') = ${connId}`,
          sql`json_extract(${externalEffect.payload}, '$.requestId') = ${parsed.requestId}`,
        ),
      )
      .get();
    if (delivered === undefined) return;
    const deliveredPayload =
      typeof delivered.payload === 'object' && delivered.payload !== null
        ? (delivered.payload as Record<string, unknown>)
        : null;
    const originSenderId =
      typeof deliveredPayload?.originSenderId === 'string' && deliveredPayload.originSenderId !== ''
        ? deliveredPayload.originSenderId
        : null;
    if (originSenderId !== null && originSenderId !== action.sender.id) {
      enqueueSend(
        connId,
        {
          chatKey: action.chat.key,
          text: serverText(imLocale(), 'im_card_sender_only'),
          replyToMessageId: action.messageId,
        },
        {
          kind: 'imConnection',
          id: connId,
          dedupe: `card-unauth:${parsed.requestId}:${action.sender.id}:${action.messageId}`,
        },
      );
      return;
    }
    const card = deps.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, parsed.requestId))
      .get();
    const content = card === undefined ? null : askQuestionContentOf(card.content);
    if (card === undefined || content === null) return;
    if (content.status !== 'pending' || content.questions.length !== 1) {
      settleCardUi(connId, action, serverText(imLocale(), 'im_card_processed'));
      enqueueSend(
        connId,
        { chatKey: action.chat.key, text: serverText(imLocale(), 'im_card_already_handled') },
        {
          kind: 'imConnection',
          id: connId,
          dedupe: `card-stale:${parsed.requestId}:${action.sender.id}`,
        },
      );
      return;
    }
    const option = content.questions[0]?.options[parsed.optionIndex];
    if (option === undefined) return;
    const chat = { chatKey: action.chat.key };
    const proposalId = proposalIdOfCard(content);
    if (proposalId !== null) {
      try {
        const result = answerProposal(
          { ...deps, reposDir: deps.reposDir },
          {
            proposalId,
            teamId: row.teamId,
            decision: decisionOfOption(option),
            decidedBy: `im:${action.sender.id}`,
            viaCard: true,
            interactive: 'im',
          },
        );
        settleCardUi(
          connId,
          action,
          serverText(imLocale(), 'im_card_selected', { option: option.label }),
        );
        enqueueSend(
          connId,
          {
            ...chat,
            text:
              result.status === 'pending'
                ? serverText(imLocale(), 'im_card_processed_period')
                : serverText(imLocale(), PROPOSAL_ENDING_KEYS[result.status]),
          },
          { kind: 'imConnection', id: connId, dedupe: `card-done:${parsed.requestId}` },
        );
      } catch (error) {
        if (error instanceof HttpError) {
          settleCardUi(connId, action, serverText(imLocale(), 'im_card_processed'));
          enqueueSend(
            connId,
            { ...chat, text: serverText(imLocale(), 'im_card_approval_gone') },
            { kind: 'imConnection', id: connId, dedupe: `card-fail:${parsed.requestId}` },
          );
          return;
        }
        throw error;
      } finally {
        publishQuestion(deps, card.threadId, parsed.requestId);
        dispatchActionWakes(deps);
      }
      const wake = deps.db
        .select({ id: coordinatorInput.id })
        .from(coordinatorInput)
        .where(eq(coordinatorInput.id, `wake:${proposalId}:${card.threadId}`))
        .get();
      if (wake !== undefined) attachOrigin(connId, action, card.threadId, wake.id);
      return;
    }
    if (content.forwardedFrom !== undefined) {
      void answerForwardedCard(deps, row.teamId, {
        threadId: card.threadId,
        requestId: parsed.requestId,
        answers: [{ header: content.questions[0]?.header ?? '', choices: [option.label] }],
      })
        .then(() => {
          settleCardUi(
            connId,
            action,
            serverText(imLocale(), 'im_card_selected', { option: option.label }),
          );
        })
        .catch((error: unknown) => {
          if (!(error instanceof HttpError)) return;
          settleCardUi(connId, action, serverText(imLocale(), 'im_card_processed'));
          enqueueSend(
            connId,
            { ...chat, text: serverText(imLocale(), 'im_card_already_handled') },
            { kind: 'imConnection', id: connId, dedupe: `card-fail:${parsed.requestId}` },
          );
        });
      return;
    }
    try {
      answerChiefQuestion(deps, row.teamId, {
        threadId: card.threadId,
        requestId: parsed.requestId,
        answers: [{ header: content.questions[0]?.header ?? '', choices: [option.label] }],
      });
      settleCardUi(
        connId,
        action,
        serverText(imLocale(), 'im_card_selected', { option: option.label }),
      );
    } catch (error) {
      if (error instanceof HttpError) {
        settleCardUi(connId, action, serverText(imLocale(), 'im_card_processed'));
        enqueueSend(
          connId,
          { ...chat, text: serverText(imLocale(), 'im_card_already_handled') },
          { kind: 'imConnection', id: connId, dedupe: `card-fail:${parsed.requestId}` },
        );
        return;
      }
      throw error;
    }
    const resumed = deps.db
      .select({ id: coordinatorInput.id })
      .from(coordinatorInput)
      .where(
        and(
          eq(coordinatorInput.threadId, card.threadId),
          eq(coordinatorInput.state, 'pending'),
          sql`exists (select 1 from json_each(${coordinatorInput.ownerMessageIds}) where value = ${parsed.requestId})`,
        ),
      )
      .get();
    if (resumed !== undefined) attachOrigin(connId, action, card.threadId, resumed.id);
  };

  const onAction = (connId: string, action: ImInboundAction): void => {
    const session = live.get(connId);
    const row = connRow(connId);
    if (session === undefined || row === undefined) return;
    persistPollOffset(connId, row);
    if (!rememberInbound(connId, action.messageId)) return;
    const paired = row.pairedSenders.some((sender) => sender.id === action.sender.id);
    recordDiagnostic(row, 'action', `kind=${action.chat.kind} paired=${paired ? 'yes' : 'no'}`);
    if (!paired) return;
    answerCard(connId, row, action);
  };

  const openFields = (row: ConnectionRow): Record<string, string> => {
    const parsed = JSON.parse(deps.box.open(row.secretCipher)) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  };

  const startConnection = async (connId: string): Promise<void> => {
    const row = connRow(connId);
    if (row === undefined) return;
    const adapter = deps.adapters[row.platform];
    if (adapter === undefined) {
      markStatus(connId, 'error', `no adapter for platform ${row.platform}`);
      return;
    }
    let fields: Record<string, string>;
    try {
      fields = openFields(row);
    } catch {
      markStatus(connId, 'error', 'stored credentials could not be opened');
      return;
    }
    if (row.pollOffset !== null && row.pollOffset !== '') {
      fields = { ...fields, pollOffset: row.pollOffset };
    }
    let session: LiveSession;
    try {
      session = await adapter.connect(
        fields,
        {
          onMessage: (msg) => onMessage(connId, msg),
          onAction: (action) => onAction(connId, action),
          onStatus: (status, detail) => onStatus(connId, status, detail),
          onOffset: (offset) => {
            savePollOffset(connId, offset);
          },
          onSecretField: (key, value) => saveSecretField(connId, key, value),
        },
        deps.env,
        { connId, locale: imLocale() },
      );
    } catch (err) {
      const fresh = connRow(connId);
      if (fresh !== undefined && fresh.status !== 'expired' && fresh.status !== 'error') {
        markStatus(connId, 'error', err instanceof Error ? err.message : String(err));
      }
      return;
    }
    const fresh = connRow(connId);
    if (fresh === undefined || live.get(connId) !== undefined) {
      await session.stop().catch(() => {});
      return;
    }
    live.set(connId, session);
    void drainEffects(deps.db, effectRegistry).catch(() => {});
  };

  const noticeOrigins = (threadId: string) =>
    deps.db
      .select({ id: coordinatorInput.stepId, createdAt: coordinatorInput.createdAt })
      .from(coordinatorInput)
      .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'consumed')))
      .all()
      .flatMap((input) => {
        const origin = originOf(input.id);
        return origin !== undefined && turnIsImOnly(input.id)
          ? [{ row: { id: input.id, claimedAt: input.createdAt }, origin }]
          : [];
      });

  const service: ImService = {
    runtime: {
      notice(
        threadId: string,
        text: string,
        card?: { requestId: string },
        opts?: { final?: boolean; isDirectUserTurn?: boolean },
      ): void {
        if (card === undefined && isStrictNoop(text, { isDirectUserTurn: opts?.isDirectUserTurn }))
          return;
        const content = card === undefined ? null : readQuestion(deps.db, threadId, card.requestId);
        const outbound =
          card !== undefined && content?.status === 'pending'
            ? questionCard(card.requestId, content.questions)
            : undefined;
        const cardSend =
          outbound === undefined || content === null
            ? undefined
            : { ...outbound, owned: [outbound.requestId, ...(content.askedFor ?? [])] };
        for (const { row, origin } of noticeOrigins(threadId)) {
          if (cardSend === undefined && opts?.final === true && stepAlreadySentToIm(row.id))
            continue;
          sendToOrigin(origin, cardSend?.text ?? text, row, cardSend);
        }
      },

      turnFinished(stepRow: ImStepRow): void {
        if (stepRow.kind !== 'chief') return;
        const origin = originOf(stepRow.id);
        const inboundRefs = stepInboundRefs.get(stepRow.id) ?? [];
        stepInboundRefs.delete(stepRow.id);
        const settleChatLifecycle = (connId: string, chatKey: string) => {
          const terminalEmoji =
            stepRow.status === 'stopped'
              ? 'black_square_for_stop'
              : stepRow.status === 'failed'
                ? 'x'
                : 'white_check_mark';
          chainChatTask(connId, chatKey, async () => {
            const session = live.get(connId);
            if (session === undefined) return;
            const chatStateKey = `${connId}\n${chatKey}`;
            cancelPendingStatusTimer(chatStateKey);
            const statusRef = activeStatusByChat.get(chatStateKey);
            if (statusRef !== undefined) {
              activeStatusByChat.delete(chatStateKey);
              await session.clearStatus?.(statusRef).catch(() => {});
            }
            for (const ref of inboundRefs) {
              await safeReact(connId, session, ref.chatKey, ref.messageId, 'eyes', 'remove');
              await safeReact(connId, session, ref.chatKey, ref.messageId, terminalEmoji, 'add');
            }
          });
        };
        if (origin === undefined) {
          const first = inboundRefs[0];
          if (first !== undefined) {
            settleChatLifecycle(first.connId, first.chatKey);
          }
          return;
        }
        deps.db.delete(imTurnOrigin).where(eq(imTurnOrigin.stepId, stepRow.id)).run();
        if (!turnIsImOnly(stepRow.id)) {
          mixed.add(stepRow.id);
          settleChatLifecycle(origin.connId, origin.chatKey);
          return;
        }
        if (stepRow.status === 'failed') {
          sendToOrigin(origin, turnFailureText(stepRow), stepRow);
        } else if (stepRow.status === 'stopped') {
          sendToOrigin(origin, serverText(imLocale(), 'im_turn_stopped'), stepRow);
        } else {
          const text = unsentFinalAssistantText(stepRow, { isDirectUserTurn: true });
          const reply = [...blockFallbacks(stepRow), ...(text === null ? [] : [text])];
          if (reply.length > 0) sendToOrigin(origin, reply.join('\n\n'), stepRow);
        }
        settleChatLifecycle(origin.connId, origin.chatKey);
      },

      hasActiveOrigin(threadId: string): boolean {
        return noticeOrigins(threadId).length > 0;
      },

      sendAwayNotice(input: ImAwayNoticeInput): { sent: boolean; connectionId?: string } {
        if (input.question === undefined && isStrictNoop(input.body)) {
          return { sent: false };
        }
        const [target] = noticeTargets(input.teamId);
        if (target === undefined) return { sent: false };
        const subject =
          input.subjectId === undefined ? `thread:${input.entityId}` : `todo:${input.subjectId}`;
        if (
          input.question === undefined &&
          awaySubjectSeen(deps.db, subject, input.type, input.body)
        ) {
          return { sent: true, connectionId: target.connId };
        }
        const card =
          input.question === undefined
            ? undefined
            : questionCard(input.question.requestId, input.question.questions);
        const body = card?.text ?? input.body;
        const text = body.trim() === '' ? input.title : `${input.title}\n${body}`;
        const dedupe =
          input.question === undefined
            ? `notify-away:${input.deliveryId}`
            : `card:${input.entityId}:${input.question.requestId}`;
        enqueueSend(
          target.connId,
          {
            chatKey: target.chatKey,
            text,
            ...(card !== undefined ? { buttons: card.buttons } : {}),
          },
          {
            kind: 'imConnection',
            id: target.connId,
            dedupe,
            slot: dedupe,
            deliveryId: input.deliveryId,
            notice: {
              subject,
              type: input.type,
              notificationId: input.notificationId,
              snippet: input.body,
            },
            ...(input.question !== undefined
              ? { requestId: input.question.requestId, owned: input.question.owned }
              : {}),
            defer: input.effects,
          },
        );
        return { sent: true, connectionId: target.connId };
      },
    },

    listConnections(teamId: string): ImConnectionRecord[] {
      return deps.db
        .select()
        .from(imConnection)
        .where(and(eq(imConnection.teamId, teamId), inArray(imConnection.platform, IM_PLATFORMS)))
        .orderBy(desc(imConnection.createdAt))
        .all()
        .map(recordOf);
    },

    async createConnection(
      teamId: string,
      platform: ImPlatform,
      fields: Record<string, string>,
      opts?: { pairedSenders?: ImPairedSender[] },
    ): Promise<ImConnectionRecord> {
      const adapter = deps.adapters[platform];
      if (adapter === undefined) {
        throw new HttpError(400, `im platform ${platform} is not available yet`);
      }
      const checked = await adapter.check(fields, { teamId });
      if (!checked.ok) throw new HttpError(400, checked.reason);
      const now = nowMs();
      const id = newRecordId();
      deps.db
        .insert(imConnection)
        .values({
          id,
          teamId,
          userId: deps.user.id,
          platform,
          accountLabel: checked.accountLabel,
          secretCipher: deps.box.seal(JSON.stringify(fields)),
          pairedSenders: opts?.pairedSenders ?? [],
          status: 'connecting',
          createdAt: now,
          updatedAt: now,
        })
        .run();
      await startConnection(id);
      const row = connRow(id);
      if (row === undefined) throw new HttpError(500, 'im connection vanished');
      return recordOf(row);
    },

    async startWechatLogin(): Promise<ImWechatLoginStart> {
      return wechatLoginAdapter().loginStart(deps.env);
    },

    async pollWechatLogin(teamId: string, loginId: string): Promise<ImWechatLoginPoll> {
      const result = await wechatLoginAdapter().loginWait(loginId, deps.env);
      if (result.status !== 'done') return result;
      const scanner = result.fields.ilinkUserId?.trim() ?? '';
      const pairedSenders: ImPairedSender[] =
        scanner === '' ? [] : [{ id: scanner, name: null, chatKey: scanner, addedAt: nowMs() }];
      const connection = await service.createConnection(teamId, 'wechat', result.fields, {
        pairedSenders,
      });
      return { status: 'done', connection };
    },

    async deleteConnection(teamId: string, connId: string): Promise<{ ok: true }> {
      requireConn(teamId, connId);
      const session = live.get(connId);
      live.delete(connId);
      const connOrigins = deps.db
        .select({ stepId: imTurnOrigin.stepId })
        .from(imTurnOrigin)
        .where(eq(imTurnOrigin.connId, connId))
        .all();
      for (const origin of connOrigins) mixed.add(origin.stepId);
      deps.db.delete(imTurnOrigin).where(eq(imTurnOrigin.connId, connId)).run();
      cancelPendingEffects(
        deps.db,
        and(
          eq(externalEffect.kind, 'im-send'),
          sql`json_extract(${externalEffect.payload}, '$.connId') = ${connId}`,
        ),
      );
      deps.db.delete(imPairingRequest).where(eq(imPairingRequest.connId, connId)).run();
      deps.db.delete(imConnection).where(eq(imConnection.id, connId)).run();
      if (session !== undefined) await session.stop().catch(() => {});
      return { ok: true };
    },

    async reconnectConnection(teamId: string, connId: string): Promise<ImConnectionRecord> {
      const row = requireConn(teamId, connId);
      if (!isSupportedPlatform(row.platform)) {
        throw new HttpError(400, `im platform ${row.platform} is not supported`);
      }
      const session = live.get(connId);
      if (session !== undefined) {
        live.delete(connId);
        await session.stop().catch(() => {});
      }
      clearSendFailure(connId);
      markStatus(connId, 'connecting', null);
      await startConnection(row.id);
      const fresh = connRow(connId);
      if (fresh === undefined) throw new HttpError(404, `im connection ${connId}`);
      return recordOf(fresh);
    },

    listPairingRequests(teamId: string): ImPairingRequestRecord[] {
      const rows = deps.db
        .select({ request: imPairingRequest, platform: imConnection.platform })
        .from(imPairingRequest)
        .innerJoin(imConnection, eq(imPairingRequest.connId, imConnection.id))
        .where(and(eq(imConnection.teamId, teamId), inArray(imConnection.platform, IM_PLATFORMS)))
        .orderBy(desc(imPairingRequest.requestedAt))
        .limit(100)
        .all();
      return rows.map(({ request, platform }) => ({
        id: request.id,
        connId: request.connId,
        platform,
        senderId: request.senderId,
        senderName: request.senderName,
        chatKey: request.chatKey,
        status: request.status,
        requestedAt: request.requestedAt,
        decidedAt: request.decidedAt,
      }));
    },

    listDiagnostics(
      teamId: string,
      opts?: { connId?: string; limit?: number },
    ): ImDiagnosticEvent[] {
      const all = diagnosticsByTeam.get(teamId) ?? [];
      const connFilter = opts?.connId?.trim();
      const filtered =
        connFilter !== undefined && connFilter !== ''
          ? all.filter((ev) => ev.connId === connFilter)
          : all;
      const rawLimit = opts?.limit ?? IM_DIAGNOSTICS_MAX_EVENTS;
      const truncated = Math.trunc(rawLimit);
      const limit =
        Number.isFinite(rawLimit) && truncated >= 1
          ? Math.min(truncated, IM_DIAGNOSTICS_MAX_EVENTS)
          : IM_DIAGNOSTICS_MAX_EVENTS;
      return filtered.slice(-limit).reverse();
    },

    async decidePairingRequest(
      teamId: string,
      requestId: string,
      decision: 'approved' | 'rejected',
    ): Promise<ImPairingRequestRecord> {
      const found = deps.db
        .select({ request: imPairingRequest, conn: imConnection })
        .from(imPairingRequest)
        .innerJoin(imConnection, eq(imPairingRequest.connId, imConnection.id))
        .where(eq(imPairingRequest.id, requestId))
        .get();
      if (
        found === undefined ||
        found.conn.teamId !== teamId ||
        !isSupportedPlatform(found.conn.platform)
      ) {
        throw new HttpError(404, `im pairing request ${requestId}`);
      }
      if (found.request.status !== 'pending') {
        throw new HttpError(409, 'pairing request already decided');
      }
      const now = nowMs();
      if (isPairingExpired(found.request.requestedAt, now)) {
        pairingCodes.delete(`${found.conn.id}\n${found.request.senderId}`);
        deps.db
          .update(imPairingRequest)
          .set({ status: 'rejected', decidedAt: now, updatedAt: now })
          .where(eq(imPairingRequest.id, requestId))
          .run();
        throw new HttpError(410, 'pairing request expired');
      }
      pairingCodes.delete(`${found.conn.id}\n${found.request.senderId}`);
      deps.db.transaction(() => {
        deps.db
          .update(imPairingRequest)
          .set({ status: decision, decidedAt: now, updatedAt: now })
          .where(eq(imPairingRequest.id, requestId))
          .run();
        if (decision === 'approved') {
          const sender: ImPairedSender = {
            id: found.request.senderId,
            name: found.request.senderName,
            chatKey: found.request.chatKey,
            addedAt: now,
          };
          const existing = found.conn.pairedSenders;
          if (!existing.some((entry) => entry.id === sender.id)) {
            deps.db
              .update(imConnection)
              .set({ pairedSenders: [...existing, sender], updatedAt: now })
              .where(eq(imConnection.id, found.conn.id))
              .run();
          }
        }
      });
      if (decision === 'approved') {
        enqueueSend(
          found.conn.id,
          {
            chatKey: found.request.chatKey,
            text: serverText(imLocale(), 'im_pairing_approved'),
          },
          { kind: 'imConnection', id: found.conn.id, dedupe: `paired:${found.request.senderId}` },
        );
      }
      const row = deps.db
        .select()
        .from(imPairingRequest)
        .where(eq(imPairingRequest.id, requestId))
        .get();
      if (row === undefined) throw new HttpError(404, `im pairing request ${requestId}`);
      return {
        id: row.id,
        connId: row.connId,
        platform: found.conn.platform,
        senderId: row.senderId,
        senderName: row.senderName,
        chatKey: row.chatKey,
        status: row.status,
        requestedAt: row.requestedAt,
        decidedAt: row.decidedAt,
      };
    },

    async approvePairingCode(teamId: string, rawCode: string): Promise<ImPairingRequestRecord> {
      const normalized = rawCode.trim().toUpperCase();
      if (!isValidPairingCode(normalized)) {
        throw new HttpError(400, 'invalid pairing code');
      }
      const now = nowMs();
      for (const [key, entry] of pairingCodes.entries()) {
        if (entry.code !== normalized) continue;
        if (isPairingExpired(entry.requestedAt, now)) {
          pairingCodes.delete(key);
          throw new HttpError(410, 'pairing code expired');
        }
        return service.decidePairingRequest(teamId, entry.requestId, 'approved');
      }
      throw new HttpError(404, 'pairing code not found');
    },

    async resume(): Promise<void> {
      const rows = deps.db
        .select()
        .from(imConnection)
        .where(
          and(
            inArray(imConnection.status, ['connecting', 'ready', 'degraded']),
            inArray(imConnection.platform, IM_PLATFORMS),
          ),
        )
        .all();
      for (const row of rows) {
        await startConnection(row.id).catch(() => {});
      }
      await drainEffects(deps.db, effectRegistry).catch(() => {});
    },

    async shutdown(): Promise<void> {
      for (const timer of pendingStatusTimers.values()) clearTimeout(timer);
      pendingStatusTimers.clear();
      const sessions = [...live.values()];
      live.clear();
      for (const session of sessions) {
        await session.stop().catch(() => {});
      }
    },
  };

  return service;
}
