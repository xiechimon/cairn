import { DEMO_MODE } from '../demo/demo-gate.js';
import { fetchWithSession } from './auth.js';
import {
  SSE_SILENCE_WATCHDOG_MS,
  type StreamTarget,
  webSocketTransport,
} from './sse-connection.js';

export interface StreamTicketReply {
  ticket?: string;
  transport?: string;
}

export async function requestStreamTicket(): Promise<StreamTicketReply | null> {
  if (DEMO_MODE) return null;
  const res = await fetchWithSession('/api/auth/stream-ticket', {
    method: 'POST',
    signal: AbortSignal.timeout(SSE_SILENCE_WATCHDOG_MS),
  });
  if (res.status === 404 || res.status === 405) return null;
  if (!res.ok) throw new Error(`Stream ticket request failed: ${res.status}`);
  return (await res.json()) as StreamTicketReply;
}

export function streamTargetOf(
  path: string,
  reply: StreamTicketReply | null,
  options: { allowWebSocket?: boolean } = {},
): string | StreamTarget {
  if (reply === null) return path;
  const ticket = reply.ticket;
  if (ticket === undefined || ticket === '') return path;
  const url = `${path}${path.includes('?') ? '&' : '?'}ticket=${encodeURIComponent(ticket)}`;
  if (reply.transport !== 'websocket' || options.allowWebSocket === false) return url;
  return { url, transport: webSocketTransport };
}
