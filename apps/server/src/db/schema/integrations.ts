import type {
  ImConnectionStatus,
  ImPairedSender,
  ImPairingRequestStatus,
  ImPlatform,
  ImSendFailureReason,
  MailAccountStatus,
  MailEventStatus,
  MailRank,
} from '@cairn/shared';
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { team, user } from './core.js';
import { epochMs, json } from './helpers.js';
import { secret } from './machines.js';

export const mailAccount = sqliteTable(
  'mail_account',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    userId: text('userId')
      .notNull()
      .references(() => user.id),
    provider: text('provider').$type<'gmail' | 'imap'>().notNull(),
    mailbox: text('mailbox').notNull(),
    status: text('status').$type<MailAccountStatus>().notNull(),
    generation: integer('generation').notNull().default(0),
    historyWatermark: text('historyWatermark'),
    uidValidity: text('uidValidity'),
    lastReconciledUid: integer('lastReconciledUid'),
    pushServiceAccountEmail: text('pushServiceAccountEmail'),
    secretId: text('secretId').references(() => secret.id),
    watchExpiration: epochMs('watchExpiration'),
    address: text('address'),
    imapHost: text('imapHost'),
    imapPort: integer('imapPort'),
    smtpHost: text('smtpHost'),
    smtpPort: integer('smtpPort'),
    defaultRank: text('defaultRank').$type<MailRank>().notNull().default('can_wait'),
    lastMailAt: epochMs('lastMailAt'),
    lastError: text('lastError'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    index('mail_account_team_idx').on(t.teamId),
    check(
      'mail_account_status',
      sql`${t.status} in ('disconnected', 'connecting', 'watching', 'degraded', 'revoked')`,
    ),
    check('mail_account_provider', sql`${t.provider} in ('gmail', 'imap')`),
  ],
);

export const mailEvent = sqliteTable(
  'mail_event',
  {
    id: text('id').primaryKey(),
    accountId: text('accountId')
      .notNull()
      .references(() => mailAccount.id),
    externalId: text('externalId').notNull(),
    status: text('status').$type<MailEventStatus>().notNull(),
    rank: text('rank').$type<MailRank | null>(),
    ruleId: text('ruleId'),
    ruleName: text('ruleName'),
    dropReason: text('dropReason'),
    generation: integer('generation').notNull(),
    displayName: text('displayName'),
    fromAddress: text('fromAddress'),
    subject: text('subject'),
    excerpt: text('excerpt'),
    messageId: text('messageId'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    uniqueIndex('mail_event_account_external_unique').on(t.accountId, t.externalId),
    index('mail_event_account_message_idx').on(t.accountId, t.messageId),
    check('mail_event_status', sql`${t.status} in ('received', 'ranked', 'delivered', 'dropped')`),
    check(
      'mail_event_rank',
      sql`${t.rank} is null or ${t.rank} in ('needs_you', 'can_wait', 'drop')`,
    ),
    check('mail_event_drop_reason', sql`${t.status} != 'dropped' or ${t.dropReason} is not null`),
    check(
      'mail_event_dropped_body',
      sql`${t.status} != 'dropped' or (${t.excerpt} is null and ${t.subject} is null and ${t.displayName} is null and ${t.fromAddress} is null)`,
    ),
  ],
);

export const mailRule = sqliteTable(
  'mail_rule',
  {
    id: text('id').primaryKey(),
    accountId: text('accountId')
      .notNull()
      .references(() => mailAccount.id),
    name: text('name').notNull(),
    matchKind: text('matchKind').$type<'sender_allow' | 'subject_contains'>().notNull(),
    pattern: text('pattern').notNull(),
    rank: text('rank').$type<MailRank>().notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    index('mail_rule_account_idx').on(t.accountId, t.createdAt, t.id),
    check('mail_rule_kind', sql`${t.matchKind} in ('sender_allow', 'subject_contains')`),
    check('mail_rule_rank', sql`${t.rank} in ('needs_you', 'can_wait', 'drop')`),
    check('mail_rule_pattern', sql`length(trim(${t.pattern})) > 0`),
  ],
);

export const imConnection = sqliteTable(
  'im_connection',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    userId: text('userId')
      .notNull()
      .references(() => user.id),
    platform: text('platform').$type<ImPlatform>().notNull(),
    accountLabel: text('accountLabel'),
    secretCipher: text('secretCipher').notNull(),
    pairedSenders: json<ImPairedSender[]>('pairedSenders').notNull().default(sql`'[]'`),
    status: text('status').$type<ImConnectionStatus>().notNull(),
    statusDetail: text('statusDetail'),
    lastSendError: text('lastSendError'),
    lastSendErrorReason: text('lastSendErrorReason').$type<ImSendFailureReason>(),
    pollOffset: text('pollOffset'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    index('im_connection_team_idx').on(t.teamId),
    check(
      'im_connection_platform',
      sql`${t.platform} in ('telegram', 'wechat', 'slack', 'imessage')`,
    ),
    check(
      'im_connection_status',
      sql`${t.status} in ('connecting', 'ready', 'degraded', 'expired', 'error')`,
    ),
  ],
);

export const imPairingRequest = sqliteTable(
  'im_pairing_request',
  {
    id: text('id').primaryKey(),
    connId: text('connId')
      .notNull()
      .references(() => imConnection.id),
    senderId: text('senderId').notNull(),
    senderName: text('senderName'),
    chatKey: text('chatKey').notNull(),
    status: text('status').$type<ImPairingRequestStatus>().notNull(),
    requestedAt: epochMs('requestedAt').notNull(),
    decidedAt: epochMs('decidedAt'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    index('im_pairing_request_status_idx').on(t.status, t.createdAt),
    uniqueIndex('im_pairing_request_conn_sender_unique').on(t.connId, t.senderId),
    check('im_pairing_request_status', sql`${t.status} in ('pending', 'approved', 'rejected')`),
  ],
);

export const imSeenInbound = sqliteTable(
  'im_seen_inbound',
  {
    connId: text('connId')
      .notNull()
      .references(() => imConnection.id, { onDelete: 'cascade' }),
    messageId: text('messageId').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.connId, t.messageId] }),
    index('im_seen_inbound_conn_idx').on(t.connId, t.createdAt),
  ],
);

export const imTurnOrigin = sqliteTable('im_turn_origin', {
  stepId: text('stepId').primaryKey(),
  connId: text('connId')
    .notNull()
    .references(() => imConnection.id, { onDelete: 'cascade' }),
  chatKey: text('chatKey').notNull(),
  senderId: text('senderId').notNull(),
  threadId: text('threadId').notNull(),
  createdAt: epochMs('createdAt').notNull(),
});
