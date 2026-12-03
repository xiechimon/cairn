import { ImapFlow, type ImapTransport } from 'imapflow';
import { simpleParser } from 'mailparser';

export interface MailboxConfig {
  host: string;
  port: number;
  user: string;
  password: string;
}

export interface MailboxMessage {
  uid: number;
  messageId: string | null;
  fromName: string | null;
  fromAddress: string | null;
  subject: string | null;
  text: string;
}

export interface MailboxSession {
  uidValidity: string;
  uidNext: number;
  supportsIdle: boolean;
  fetchAfter(uid: number): Promise<MailboxMessage[]>;
  waitForChange(): Promise<void>;
  close(): Promise<void>;
}

export type OpenMailbox = (config: MailboxConfig) => Promise<MailboxSession>;

export class MailAuthError extends Error {}

export class MailCommandError extends Error {}

export const MAIL_SOURCE_MAX_BYTES = 256 * 1024;
const IDLE_RESTART_MS = 5 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 30 * 1000;
const FETCH_BATCH = 100;

function clean(value: string | undefined): string | null {
  const text = value?.replaceAll('\0', '').trim();
  return text === undefined || text === '' ? null : text;
}

function imapClient(config: MailboxConfig, transport?: ImapTransport): ImapFlow {
  return new ImapFlow({
    ...(transport === undefined ? {} : { transport }),
    host: config.host,
    port: config.port,
    secure: config.port !== 143,
    doSTARTTLS: config.port === 143,
    auth: { user: config.user, pass: config.password },
    logger: false,
    maxIdleTime: IDLE_RESTART_MS,
    connectionTimeout: CONNECT_TIMEOUT_MS,
    greetingTimeout: CONNECT_TIMEOUT_MS,
    clientInfo: { name: 'cairn' },
  });
}

async function connectImap(client: ImapFlow): Promise<void> {
  try {
    await client.connect();
  } catch (error) {
    if ((error as { authenticationFailed?: boolean }).authenticationFailed === true) {
      throw new MailAuthError('login rejected');
    }
    throw error;
  }
}

export const openImapMailbox: OpenMailbox = async (config) => {
  const client = imapClient(config);
  let closed: Error | null = null;
  const waiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>();
  let pendingChange = false;
  client.on('error', (error: Error) => {
    closed = error;
    for (const waiter of waiters) waiter.reject(error);
    waiters.clear();
  });
  client.on('close', () => {
    closed ??= new Error('connection closed');
    for (const waiter of waiters) waiter.reject(closed);
    waiters.clear();
  });
  client.on('exists', (event: { count: number; prevCount: number }) => {
    if (event.count <= event.prevCount) return;
    pendingChange = true;
    for (const waiter of waiters) waiter.resolve();
    waiters.clear();
  });
  await connectImap(client);
  const mailbox = await client.mailboxOpen('INBOX', { readOnly: true });
  return {
    uidValidity: String(mailbox.uidValidity),
    uidNext: mailbox.uidNext,
    supportsIdle: client.capabilities.has('IDLE'),
    async fetchAfter(uid) {
      const found = await client.search({ uid: `${uid + 1}:*` }, { uid: true });
      const uids = (found || []).filter((value) => value > uid).slice(0, FETCH_BATCH);
      if (uids.length === 0) return [];
      const messages: MailboxMessage[] = [];
      const rows = await client.fetchAll(
        uids.join(','),
        { uid: true, envelope: true, source: { maxLength: MAIL_SOURCE_MAX_BYTES } },
        { uid: true },
      );
      for (const row of rows.sort((a, b) => a.uid - b.uid)) {
        const parsed = row.source === undefined ? null : await simpleParser(row.source);
        const from = row.envelope?.from?.[0];
        messages.push({
          uid: row.uid,
          messageId: clean(row.envelope?.messageId),
          fromName: clean(from?.name),
          fromAddress: clean(from?.address)?.toLowerCase() ?? null,
          subject: clean(row.envelope?.subject),
          text: parsed?.text ?? '',
        });
      }
      return messages;
    },
    waitForChange() {
      if (pendingChange) {
        pendingChange = false;
        return Promise.resolve();
      }
      if (closed !== null) return Promise.reject(closed);
      return new Promise<void>((resolve, reject) => {
        waiters.add({ resolve, reject });
      });
    },
    async close() {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    },
  };
};

export interface MailSearchQuery {
  text?: string;
  from?: string;
  subject?: string;
  since?: string;
  limit: number;
}

export interface MailSearchHit {
  uid: number;
  date: string | null;
  fromName: string | null;
  fromAddress: string | null;
  subject: string | null;
}

export interface MailFullMessage extends MailSearchHit {
  to: string | null;
  text: string;
}

export interface MailReader {
  search(config: MailboxConfig, query: MailSearchQuery): Promise<MailSearchHit[]>;
  read(config: MailboxConfig, uid: number): Promise<MailFullMessage | null>;
}

export function imapSearchCriteria(query: MailSearchQuery): Record<string, unknown> {
  const criteria: Record<string, unknown> = {};
  if (query.text !== undefined) criteria.text = query.text;
  if (query.from !== undefined) criteria.from = query.from;
  if (query.subject !== undefined) criteria.subject = query.subject;
  if (query.since !== undefined) criteria.since = new Date(`${query.since}T00:00:00Z`);
  if (Object.keys(criteria).length === 0) criteria.all = true;
  return criteria;
}

const QQ_IMAP_HOST = /(^|\.)qq\.com$/i;
const IMAP_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

type SearchToken = { type: 'ATOM' | 'STRING'; value: string };

export function quotedUtf8SearchCommand(
  host: string,
  query: MailSearchQuery,
): SearchToken[] | null {
  const strings: Array<[string, string | undefined]> = [
    ['TEXT', query.text],
    ['FROM', query.from],
    ['SUBJECT', query.subject],
  ];
  if (
    !QQ_IMAP_HOST.test(host) ||
    !strings.some(([, value]) => value !== undefined && /\P{ASCII}/u.test(value))
  )
    return null;
  const tokens: SearchToken[] = [
    { type: 'ATOM', value: 'CHARSET' },
    { type: 'ATOM', value: 'UTF-8' },
  ];
  for (const [key, value] of strings) {
    if (value === undefined) continue;
    tokens.push({ type: 'ATOM', value: key }, { type: 'STRING', value });
  }
  if (query.since !== undefined) {
    const [year, month, day] = query.since.split('-').map(Number);
    tokens.push(
      { type: 'ATOM', value: 'SINCE' },
      { type: 'ATOM', value: `${day}-${IMAP_MONTHS[(month ?? 1) - 1]}-${year}` },
    );
  }
  return tokens;
}

interface RawImapExec {
  exec(
    command: string,
    attributes: SearchToken[],
    options: {
      untagged: Record<
        string,
        (untagged?: {
          numbers?: number[];
          attributes?: Array<{ value?: unknown }>;
        }) => Promise<void>
      >;
    },
  ): Promise<{ next(): void }>;
}

async function quotedUtf8Search(client: ImapFlow, tokens: SearchToken[]): Promise<number[]> {
  const uids: number[] = [];
  const response = await (client as unknown as RawImapExec).exec('UID SEARCH', tokens, {
    untagged: {
      SEARCH: async (untagged) => {
        const values =
          untagged?.numbers ?? (untagged?.attributes ?? []).map((item) => Number(item.value));
        for (const value of values) if (Number.isInteger(value) && value > 0) uids.push(value);
      },
    },
  });
  response.next();
  return uids;
}

function isoDate(value: Date | string | undefined): string | null {
  if (value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function withInbox<T>(
  config: MailboxConfig,
  transport: ImapTransport | undefined,
  run: (client: ImapFlow) => Promise<T>,
) {
  const client = imapClient(config, transport);
  client.on('error', () => {});
  await connectImap(client);
  try {
    await client.mailboxOpen('INBOX', { readOnly: true });
    return await run(client);
  } catch (error) {
    const reply = error as { responseStatus?: string; responseText?: string };
    if (reply.responseStatus === 'NO' || reply.responseStatus === 'BAD')
      throw new MailCommandError(
        `${reply.responseStatus} ${clean(reply.responseText) ?? ''}`.trim().slice(0, 200),
      );
    throw error;
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

export function createImapMailReader(transport?: ImapTransport): MailReader {
  return {
    search: (config, query) =>
      withInbox(config, transport, async (client) => {
        const quoted = quotedUtf8SearchCommand(config.host, query);
        const found =
          quoted === null
            ? await client.search(imapSearchCriteria(query), { uid: true })
            : await quotedUtf8Search(client, quoted);
        if (found === false || found === undefined)
          throw new MailCommandError('the server refused the search');
        const uids = found.sort((a, b) => b - a).slice(0, query.limit);
        if (uids.length === 0) return [];
        const rows = await client.fetchAll(
          uids.join(','),
          { uid: true, envelope: true, internalDate: true },
          { uid: true },
        );
        return rows
          .sort((a, b) => b.uid - a.uid)
          .map((row) => {
            const from = row.envelope?.from?.[0];
            return {
              uid: row.uid,
              date: isoDate(row.envelope?.date ?? row.internalDate),
              fromName: clean(from?.name),
              fromAddress: clean(from?.address)?.toLowerCase() ?? null,
              subject: clean(row.envelope?.subject),
            };
          });
      }),
    read: (config, uid) =>
      withInbox(config, transport, async (client) => {
        const row = await client.fetchOne(
          String(uid),
          {
            uid: true,
            envelope: true,
            internalDate: true,
            source: { maxLength: MAIL_SOURCE_MAX_BYTES },
          },
          { uid: true },
        );
        if (row === false) return null;
        const parsed = row.source === undefined ? null : await simpleParser(row.source);
        const from = row.envelope?.from?.[0];
        const to = (row.envelope?.to ?? [])
          .map((item) => clean(item.address))
          .filter((item): item is string => item !== null);
        return {
          uid: row.uid,
          date: isoDate(row.envelope?.date ?? row.internalDate),
          fromName: clean(from?.name),
          fromAddress: clean(from?.address)?.toLowerCase() ?? null,
          subject: clean(row.envelope?.subject),
          to: to.length === 0 ? null : to.join(', '),
          text: parsed?.text ?? '',
        };
      }),
  };
}

export const imapMailReader: MailReader = createImapMailReader();
