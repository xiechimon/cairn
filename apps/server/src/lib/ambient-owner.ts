import type { Context } from 'hono';
import { isDirectLoopbackPeer, isLoopbackHostHeader } from './request-origin.js';

export type AmbientOwnerKind = 'loopback';

export interface AmbientOwnerOptions {
  loopbackOwner?: boolean;
}

export async function ambientOwnerOf(
  c: Context,
  options: AmbientOwnerOptions,
): Promise<AmbientOwnerKind | null> {
  if (options.loopbackOwner === true && isDirectLoopbackPeer(c)) {
    return isLoopbackHostHeader(c.req.header('host')) ? 'loopback' : null;
  }
  return null;
}

export function ambientFetchSiteAllowed(c: Context): boolean {
  const site = c.req.header('sec-fetch-site');
  return site === undefined || site === 'same-origin' || site === 'none';
}
