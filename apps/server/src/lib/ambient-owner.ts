import { isIP } from 'node:net';
import type { Context } from 'hono';
import {
  isDirectLoopbackPeer,
  isLoopbackHostHeader,
  isLoopbackPeer,
  normalizePeerAddress,
} from './request-origin.js';
import { serveIdentityLoginOf, tailnetIdentityOf, tailnetListenerOf } from './tailnet-listener.js';

export type AmbientOwnerKind = 'tailnet' | 'loopback';

export interface AmbientOwnerOptions {
  tailnetWhois?: (address: string) => Promise<string | null>;
  loopbackOwner?: boolean;
}

const FOREIGN_PROXY_HEADERS = ['forwarded', 'x-real-ip', 'via', 'cf-connecting-ip'] as const;

function serveClientAddress(c: Context): string | null {
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded === undefined || forwarded.includes(',')) return null;
  const address = normalizePeerAddress(forwarded);
  return isIP(address) === 0 ? null : address;
}

async function tailnetServeOwner(c: Context, options: AmbientOwnerOptions): Promise<boolean> {
  if (options.tailnetWhois === undefined || !isLoopbackPeer(c)) return false;
  if (FOREIGN_PROXY_HEADERS.some((header) => c.req.header(header) !== undefined)) return false;
  const claimed = serveIdentityLoginOf(c);
  const address = serveClientAddress(c);
  if (claimed === null || address === null) return false;
  const verified = await options.tailnetWhois(address);
  return verified !== null && verified.toLowerCase() === claimed.toLowerCase();
}

export async function ambientOwnerOf(
  c: Context,
  options: AmbientOwnerOptions,
): Promise<AmbientOwnerKind | null> {
  if (tailnetListenerOf(c) !== null) return tailnetIdentityOf(c) === null ? null : 'tailnet';
  if (await tailnetServeOwner(c, options)) return 'tailnet';
  if (options.loopbackOwner === true && isDirectLoopbackPeer(c)) {
    return isLoopbackHostHeader(c.req.header('host')) ? 'loopback' : null;
  }
  return null;
}

export function ambientFetchSiteAllowed(c: Context): boolean {
  const site = c.req.header('sec-fetch-site');
  return site === undefined || site === 'same-origin' || site === 'none';
}
