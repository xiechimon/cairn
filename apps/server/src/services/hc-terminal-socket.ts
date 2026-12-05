import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { AppContext } from '../context.js';
import { claimUpgrade } from '../lib/upgrade-claims.js';
import { HcClient, HcService, type HcTerminalStream } from './hc-client.js';
import { validateTerminalTarget } from './hc-harness.js';
import { sameOrigin } from './team-stream-socket.js';

interface UpgradeServer {
  on(
    event: 'upgrade',
    listener: (request: IncomingMessage, socket: Duplex, head: Buffer) => void,
  ): unknown;
  off(
    event: 'upgrade',
    listener: (request: IncomingMessage, socket: Duplex, head: Buffer) => void,
  ): unknown;
}

export interface HcTerminalTicket {
  teamId: string;
  target: string;
  cols: number;
  rows: number;
  expiresAt: number;
}

export interface HcTerminalSessionClosedEvent {
  teamId: string;
  target: string;
  humanIntervened: boolean;
  tailOutput: string;
}

export interface HcTerminalSocketOptions {
  onSessionClosed?: ((event: HcTerminalSessionClosedEvent) => void | Promise<void>) | undefined;
}

const HC_WS_PATH = /^\/api\/teams\/([^/]+)\/hc\/terminals\/([^/]+)\/ws$/;
const TICKET_TTL_MS = 30_000;
const MAX_TICKETS = 256;

const servicesByCtx = new WeakMap<object, HcService>();
const ticketsByCtx = new WeakMap<object, Map<string, HcTerminalTicket>>();

export function hcClientOf(ctx: AppContext): HcClient {
  if (ctx.hcClient) return ctx.hcClient;
  if (ctx.hcService) return ctx.hcService.client;
  return hcServiceOf(ctx).client;
}

export function hcServiceOf(ctx: AppContext): HcService {
  if (ctx.hcService) return ctx.hcService;
  let existing = servicesByCtx.get(ctx);
  if (!existing || (ctx.hcClient && existing.client !== ctx.hcClient)) {
    existing = new HcService({
      client: ctx.hcClient ?? new HcClient(),
      ...(ctx.dataDir !== undefined
        ? { policyFilePath: join(ctx.dataDir, 'hc-machine-policies.json') }
        : {}),
    });
    servicesByCtx.set(ctx, existing);
  }
  return existing;
}

function ticketBookOf(ctx: AppContext): Map<string, HcTerminalTicket> {
  let book = ticketsByCtx.get(ctx);
  if (!book) {
    book = new Map();
    ticketsByCtx.set(ctx, book);
  }
  return book;
}

export function mintHcTerminalTicket(
  ctx: AppContext,
  input: { teamId: string; target: string; cols?: number | undefined; rows?: number | undefined },
): { ticket: string; expiresAt: number } {
  validateTerminalTarget(input.target);
  const book = ticketBookOf(ctx);
  const now = Date.now();
  for (const [k, v] of book) {
    if (v.expiresAt < now) book.delete(k);
  }
  while (book.size >= MAX_TICKETS) {
    const oldest = book.keys().next().value;
    if (oldest === undefined) break;
    book.delete(oldest);
  }
  const ticket = randomBytes(24).toString('base64url');
  const expiresAt = now + TICKET_TTL_MS;
  book.set(ticket, {
    teamId: input.teamId,
    target: input.target,
    cols: Math.max(20, Math.min(400, Math.floor(input.cols ?? 100))),
    rows: Math.max(5, Math.min(200, Math.floor(input.rows ?? 30))),
    expiresAt,
  });
  return { ticket, expiresAt };
}

function redeemHcTerminalTicket(
  ctx: AppContext,
  ticket: string | null,
  teamId: string,
  target: string,
): HcTerminalTicket | null {
  if (!ticket) return null;
  const book = ticketBookOf(ctx);
  const entry = book.get(ticket);
  if (!entry) return null;
  book.delete(ticket);
  if (entry.expiresAt < Date.now()) return null;
  if (entry.teamId !== teamId || entry.target !== target) return null;
  return entry;
}

function refuse(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function attachHcTerminalSockets(
  server: UpgradeServer,
  ctx: AppContext,
  options: HcTerminalSocketOptions = {},
): () => void {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const live = new Set<WebSocket>();

  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on('error', () => socket.destroy());
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://stream.invalid');
    } catch {
      refuse(socket, '400 Bad Request');
      return;
    }
    const matched = HC_WS_PATH.exec(url.pathname);
    if (matched === null) return;
    claimUpgrade(request);
    if (request.method !== 'GET') {
      refuse(socket, '403 Forbidden');
      return;
    }
    let teamId: string;
    let target: string;
    try {
      teamId = decodeURIComponent(matched[1] ?? '');
      target = decodeURIComponent(matched[2] ?? '');
      validateTerminalTarget(target);
    } catch {
      refuse(socket, '400 Bad Request');
      return;
    }
    if (teamId !== ctx.team.id || !sameOrigin(request, ctx)) {
      refuse(socket, '403 Forbidden');
      return;
    }
    const ticket = redeemHcTerminalTicket(ctx, url.searchParams.get('ticket'), teamId, target);
    if (ticket === null) {
      refuse(socket, '401 Unauthorized');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      live.add(ws);
      void bridgeTerminal(ws, ctx, ticket, options).finally(() => {
        live.delete(ws);
      });
    });
  };

  server.on('upgrade', upgrade);
  return () => {
    server.off('upgrade', upgrade);
    for (const ws of live) ws.terminate();
    live.clear();
    sockets.close();
  };
}

async function bridgeTerminal(
  ws: WebSocket,
  ctx: AppContext,
  ticket: HcTerminalTicket,
  options: HcTerminalSocketOptions,
): Promise<void> {
  const client = hcClientOf(ctx);
  let stream: HcTerminalStream | null = null;
  let humanIntervened = false;
  let finalized = false;
  const pendingMessages: string[] = [];

  const sendJson = (msg: Record<string, unknown>) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  const applyClientMessage = (rawStr: string) => {
    if (!stream) return;
    try {
      const msg = JSON.parse(rawStr) as {
        type?: unknown;
        data?: unknown;
        cols?: unknown;
        rows?: unknown;
      };
      if (msg.type === 'input' && typeof msg.data === 'string' && msg.data.length > 0) {
        humanIntervened = true;
        stream.writeInput(msg.data);
      } else if (
        msg.type === 'resize' &&
        typeof msg.cols === 'number' &&
        typeof msg.rows === 'number'
      ) {
        stream.resize(msg.cols, msg.rows);
      } else if (msg.type === 'focus' && typeof msg.data === 'boolean') {
        stream.setFocus(msg.data);
      }
    } catch {}
  };

  const finalize = async () => {
    if (finalized) return;
    finalized = true;
    if (stream) {
      const active = stream;
      stream = null;
      await active.close().catch(() => {});
    }
    if (humanIntervened || options.onSessionClosed) {
      let tailOutput = '';
      try {
        const read = await client.readOutput(ticket.target, 60);
        tailOutput = read.text;
      } catch {}
      if (humanIntervened) {
        const updated = hcServiceOf(ctx).recordTakeoverClose(
          ticket.teamId,
          ticket.target,
          tailOutput,
        );
        if (updated) {
          ctx.hub.publish(ticket.teamId, () => ({ type: 'hc_task', binding: updated }));
        }
      }
      await options.onSessionClosed?.({
        teamId: ticket.teamId,
        target: ticket.target,
        humanIntervened,
        tailOutput,
      });
    }
  };

  ws.on('message', (raw) => {
    const rawStr = String(raw);
    if (!stream) {
      if (pendingMessages.length < 64) pendingMessages.push(rawStr);
      return;
    }
    applyClientMessage(rawStr);
  });

  ws.on('close', () => {
    void finalize();
  });

  try {
    stream = await client.openTerminalStream(
      ticket.target,
      { cols: ticket.cols, rows: ticket.rows },
      {
        onOutput: (chunk) => {
          sendJson({ type: 'output', data: chunk.toString('utf8') });
        },
        onExit: (reason) => {
          sendJson({ type: 'exit', reason });
          if (ws.readyState === WebSocket.OPEN) ws.close();
          void finalize();
        },
        onError: (err) => {
          sendJson({ type: 'error', message: err.message });
          if (ws.readyState === WebSocket.OPEN) ws.close();
          void finalize();
        },
      },
    );
    if (ws.readyState !== WebSocket.OPEN) {
      await finalize();
      return;
    }
    for (const queued of pendingMessages.splice(0)) {
      applyClientMessage(queued);
    }
  } catch (err) {
    sendJson({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    if (ws.readyState === WebSocket.OPEN) ws.close();
    await finalize();
  }
}
