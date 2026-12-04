import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import type { createImapMailReader } from '../../../apps/server/src/services/mail-imap.js';

type ImapTransport = NonNullable<Parameters<typeof createImapMailReader>[0]>;

export interface SeedMessage {
  uid: number;
  fromName: string;
  fromAddress: string;
  to: string;
  subject: string;
  body: string;
  /** ISO date; the message's Date header and INTERNALDATE. */
  date: string;
}

export interface ImapCommand {
  verb: 'SEARCH' | 'FETCH' | 'OTHER';
  /** The command line with credentials removed. */
  line: string;
  /** For FETCH: the uids requested; for SEARCH: the uids returned. */
  uids: number[];
  /** For FETCH: the body of the message was requested, not just its envelope. */
  body: boolean;
}

export interface ImapServer {
  port: number;
  /** An imapflow transport that connects to this server over plain TCP on loopback. */
  transport: ImapTransport;
  commands: () => readonly ImapCommand[];
  searches: () => ImapCommand[];
  bodyFetches: () => ImapCommand[];
  close: () => Promise<void>;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function rfc2822(iso: string): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} +0000`;
}

function internalDate(iso: string): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} +0000`;
}

function encodedWord(text: string): string {
  return /^[\x20-\x7e]*$/.test(text)
    ? text
    : `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

function quoted(text: string): string {
  return `"${text.replace(/[\\"]/g, '\\$&')}"`;
}

function envelopeOf(message: SeedMessage): string {
  const [mailbox = '', host = ''] = message.fromAddress.split('@');
  const [toMailbox = '', toHost = ''] = message.to.split('@');
  const from = `((${quoted(encodedWord(message.fromName))} NIL ${quoted(mailbox)} ${quoted(host)}))`;
  const to = `((NIL NIL ${quoted(toMailbox)} ${quoted(toHost)}))`;
  return `(${quoted(rfc2822(message.date))} ${quoted(encodedWord(message.subject))} ${from} ${from} ${from} ${to} NIL NIL NIL ${quoted(`<seed-${message.uid}@mailbox.example>`)})`;
}

function sourceOf(message: SeedMessage): string {
  const body = Buffer.from(message.body, 'utf8')
    .toString('base64')
    .replace(/(.{76})/g, '$1\r\n');
  return [
    `From: ${encodedWord(message.fromName)} <${message.fromAddress}>`,
    `To: ${message.to}`,
    `Subject: ${encodedWord(message.subject)}`,
    `Date: ${rfc2822(message.date)}`,
    `Message-ID: <seed-${message.uid}@mailbox.example>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
    '',
  ].join('\r\n');
}

function uidSet(spec: string, all: readonly number[]): number[] {
  const max = Math.max(0, ...all);
  const wanted = new Set<number>();
  for (const part of spec.split(',')) {
    const [a = '', b] = part.split(':');
    const low = a === '*' ? max : Number(a);
    const high = b === undefined ? low : b === '*' ? max : Number(b);
    for (const uid of all)
      if (uid >= Math.min(low, high) && uid <= Math.max(low, high)) wanted.add(uid);
  }
  return [...wanted].sort((x, y) => x - y);
}

function tokenize(line: string): string[] {
  return [...line.matchAll(/"(?:[^"\\]|\\.)*"|\(|\)|[^\s()"]+/g)].map((m) => m[0]);
}

function unquote(token: string): string {
  return token.startsWith('"') ? token.slice(1, -1).replace(/\\(.)/g, '$1') : token;
}

class Unsupported extends Error {}

function parseSince(value: string): number {
  const [day = '', month = '', year = ''] = value.split('-');
  return Date.UTC(Number(year), MONTHS.indexOf(month), Number(day));
}

function matchesSearch(tokens: readonly string[], messages: readonly SeedMessage[]): SeedMessage[] {
  const checks: ((m: SeedMessage) => boolean)[] = [];
  const lower = (text: string) => text.toLowerCase();
  for (let i = 0; i < tokens.length; i += 1) {
    const key = (tokens[i] ?? '').toUpperCase();
    const value = unquote(tokens[i + 1] ?? '');
    if (key === 'CHARSET') {
      i += 1;
    } else if (key === 'TEXT' || key === 'BODY') {
      i += 1;
      checks.push((m) =>
        lower(`${m.subject}\n${m.fromName} ${m.fromAddress}\n${m.to}\n${m.body}`).includes(
          lower(value),
        ),
      );
    } else if (key === 'FROM') {
      i += 1;
      checks.push((m) => lower(`${m.fromName} ${m.fromAddress}`).includes(lower(value)));
    } else if (key === 'SUBJECT') {
      i += 1;
      checks.push((m) => lower(m.subject).includes(lower(value)));
    } else if (key === 'SINCE') {
      i += 1;
      checks.push((m) => Date.parse(m.date) >= parseSince(value));
    } else if (key === 'UID') {
      i += 1;
      const set = new Set(
        uidSet(
          value,
          messages.map((m) => m.uid),
        ),
      );
      checks.push((m) => set.has(m.uid));
    } else if (key !== 'ALL') {
      throw new Unsupported(key);
    }
  }
  return messages.filter((m) => checks.every((check) => check(m)));
}

/**
 * A small IMAP server over plain TCP on loopback that serves one seeded INBOX, so the
 * product's real imapflow client and its mail tools run unchanged. Read-only: it has
 * no STORE, APPEND or COPY, and a mutating command is answered with BAD and logged.
 */
export async function startImapServer(seed: readonly SeedMessage[]): Promise<ImapServer> {
  const messages = [...seed].sort((a, b) => a.uid - b.uid);
  const log: ImapCommand[] = [];
  const sockets = new Set<Socket>();

  const answer = (socket: Socket, rawLine: string) => {
    const tokens = tokenize(rawLine);
    const tag = tokens[0] ?? '*';
    const verb = (tokens[1] ?? '').toUpperCase();
    const isUid = verb === 'UID';
    const sub = (isUid ? (tokens[2] ?? '') : verb).toUpperCase();
    const rest = tokens.slice(isUid ? 3 : 2);
    const secret = verb === 'LOGIN' || verb === 'AUTHENTICATE';
    const line = secret ? `${tag} ${verb} [credentials hidden]` : rawLine;
    if (verb === 'CAPABILITY') {
      log.push({ verb: 'OTHER', line, uids: [], body: false });
      socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK CAPABILITY completed\r\n`);
    } else if (verb === 'LOGIN' || verb === 'AUTHENTICATE') {
      log.push({ verb: 'OTHER', line, uids: [], body: false });
      socket.write(`${tag} OK [CAPABILITY IMAP4rev1] authenticated\r\n`);
    } else if (verb === 'SELECT' || verb === 'EXAMINE') {
      log.push({ verb: 'OTHER', line, uids: [], body: false });
      const next = Math.max(0, ...messages.map((m) => m.uid)) + 1;
      socket.write(
        `* FLAGS (\\Seen)\r\n* ${messages.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 1] valid\r\n* OK [UIDNEXT ${next}] next\r\n${tag} OK [READ-ONLY] ${verb} completed\r\n`,
      );
    } else if (isUid && sub === 'SEARCH') {
      try {
        const hits = matchesSearch(rest, messages);
        log.push({ verb: 'SEARCH', line, uids: hits.map((m) => m.uid), body: false });
        socket.write(
          `* SEARCH${hits.map((m) => ` ${m.uid}`).join('')}\r\n${tag} OK SEARCH completed\r\n`,
        );
      } catch (error) {
        log.push({ verb: 'OTHER', line, uids: [], body: false });
        socket.write(
          `${tag} BAD unsupported search key ${error instanceof Unsupported ? error.message : ''}\r\n`,
        );
      }
    } else if (isUid && sub === 'FETCH') {
      const wanted = uidSet(
        unquote(rest[0] ?? ''),
        messages.map((m) => m.uid),
      );
      const items = rest.slice(1).join(' ').toUpperCase();
      const wantsBody = /BODY(\.PEEK)?\[\]|RFC822(?!\.)/.test(items);
      log.push({ verb: 'FETCH', line, uids: wanted, body: wantsBody });
      const chunks: Buffer[] = [];
      for (const uid of wanted) {
        const message = messages.find((m) => m.uid === uid);
        if (message === undefined) continue;
        const seq = messages.indexOf(message) + 1;
        const parts = [`UID ${uid}`];
        if (items.includes('ENVELOPE')) parts.push(`ENVELOPE ${envelopeOf(message)}`);
        if (items.includes('INTERNALDATE'))
          parts.push(`INTERNALDATE "${internalDate(message.date)}"`);
        if (items.includes('FLAGS')) parts.push('FLAGS (\\Seen)');
        let head = `* ${seq} FETCH (${parts.join(' ')}`;
        if (wantsBody) {
          const source = Buffer.from(sourceOf(message), 'utf8');
          const partial = /BODY(\.PEEK)?\[\]</.test(items);
          head += ` BODY[]${partial ? '<0>' : ''} {${source.length}}\r\n`;
          chunks.push(Buffer.from(head, 'utf8'), source, Buffer.from(')\r\n', 'utf8'));
        } else {
          chunks.push(Buffer.from(`${head})\r\n`, 'utf8'));
        }
      }
      chunks.push(Buffer.from(`${tag} OK FETCH completed\r\n`, 'utf8'));
      socket.write(Buffer.concat(chunks));
    } else if (verb === 'LOGOUT') {
      log.push({ verb: 'OTHER', line, uids: [], body: false });
      socket.write(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
      socket.end();
    } else if (['STORE', 'APPEND', 'COPY', 'MOVE', 'DELETE', 'EXPUNGE', 'CREATE'].includes(sub)) {
      log.push({ verb: 'OTHER', line, uids: [], body: false });
      socket.write(`${tag} BAD this mailbox is read-only\r\n`);
    } else {
      log.push({ verb: 'OTHER', line, uids: [], body: false });
      socket.write(`${tag} OK ${verb} completed\r\n`);
    }
  };

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.write('* OK IMAP ready\r\n');
    let buffer = Buffer.alloc(0);
    let line = '';
    let literal: number | null = null;
    const pump = () => {
      for (;;) {
        if (literal !== null) {
          if (buffer.length < literal) return;
          line += quoted(buffer.subarray(0, literal).toString('utf8'));
          buffer = buffer.subarray(literal);
          literal = null;
          continue;
        }
        const end = buffer.indexOf('\r\n');
        if (end < 0) return;
        const piece = buffer.subarray(0, end).toString('utf8');
        buffer = buffer.subarray(end + 2);
        const marker = /\{(\d+)\+?\}$/.exec(piece);
        if (marker?.[1] !== undefined) {
          line += piece.slice(0, marker.index);
          literal = Number(marker[1]);
          socket.write('+ go ahead\r\n');
          continue;
        }
        line += piece;
        const complete = line;
        line = '';
        answer(socket, complete);
      }
    };
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      pump();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('the mail fixture server did not bind a port');
  const port = address.port;
  return {
    port,
    transport: {
      connect: (_options, onConnect) => {
        const socket = netConnect(port, '127.0.0.1');
        socket.once('connect', onConnect);
        return socket as unknown as ReturnType<ImapTransport['connect']>;
      },
    },
    commands: () => log,
    searches: () => log.filter((c) => c.verb === 'SEARCH'),
    bodyFetches: () => log.filter((c) => c.verb === 'FETCH' && c.body),
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
