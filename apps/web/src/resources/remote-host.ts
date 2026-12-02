import {
  BROWSER_AUTH_HEADER,
  isWebSocketSignalUrl,
  type PairResponse,
  type ParsedPairFragment,
  parsePairFragment,
  type WebRtcConfigResponse,
} from '@cairn/shared';
import type { DesktopHostBridge, DesktopHostStatus } from '../desktop-shell.js';
import { isLoopbackOrigin } from '../lib/pairing-origin.js';
import type { WebRtcConnectionStatus } from '../lib/webrtc-recovery.js';
import { pairViaWebRtc } from '../lib/webrtc-remote-bridge.js';
import { startWebRtcSignalSession } from '../lib/webrtc-session.js';

export interface ParsedRemoteHost {
  origin: string;
  defaultName: string;
  pairing?: ParsedPairFragment | null;
}

export type ConnectRemoteHostResult =
  | { mode: 'http'; status: DesktopHostStatus | null }
  | { mode: 'webrtc'; status: null };

const DIRECT_PAIR_TIMEOUT_MS = 2_000;

const IPV4_HOST = /^\d+(?:\.\d+){3}$/;

export function parseRemoteHostOrigin(raw: string): ParsedRemoteHost | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname;
  if (host === '') return null;
  const defaultName =
    IPV4_HOST.test(host) || host.includes(':') ? host : host.split('.')[0] || host;
  const pairing = parsePairFragment(parsed.hash);
  return {
    origin: parsed.origin,
    defaultName,
    ...(pairing !== null ? { pairing } : {}),
  };
}

export async function addAndSwitchRemoteHost(
  bridge: DesktopHostBridge,
  input: { url: string; name?: string },
): Promise<DesktopHostStatus | null> {
  const parsed = parseRemoteHostOrigin(input.url);
  if (parsed === null) throw new Error('Invalid remote host URL');
  const trimmedName = input.name?.trim() ?? '';
  const name = trimmedName === '' ? parsed.defaultName : trimmedName;
  const status = await bridge.addRemote({ name, url: parsed.origin });
  const target = status?.connections.find(
    (conn) => conn.kind === 'remote' && conn.url === parsed.origin,
  );
  if (target === undefined) return status;
  return bridge.switch(target.id);
}

export async function connectRemoteHostWithPairing(
  bridge: DesktopHostBridge,
  input: {
    url: string;
    name?: string;
    onStatusChange?: (status: WebRtcConnectionStatus) => void;
  },
): Promise<ConnectRemoteHostResult> {
  const parsed = parseRemoteHostOrigin(input.url);
  if (parsed === null) throw new Error('Invalid remote host URL');
  const trimmedName = input.name?.trim() ?? '';
  const deviceName = trimmedName === '' ? parsed.defaultName : trimmedName;
  if (!parsed.pairing) {
    const status = await addAndSwitchRemoteHost(bridge, { url: parsed.origin, name: deviceName });
    return { mode: 'http', status };
  }
  const pairing = parsed.pairing;
  const hasWsSignal = isWebSocketSignalUrl(pairing.signal);
  const samePageOrigin = typeof window !== 'undefined' && window.location?.origin === parsed.origin;
  const skipDirectHttp = hasWsSignal && isLoopbackOrigin(parsed.origin) && !samePageOrigin;

  input.onStatusChange?.('connecting');

  let pairRes: Response | null = null;
  if (!skipDirectHttp) {
    try {
      pairRes = await fetch(`${parsed.origin}/api/remote/pair`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [BROWSER_AUTH_HEADER]: '1',
        },
        body: JSON.stringify({
          code: pairing.code,
          name: deviceName,
          environmentId: pairing.environmentId,
        }),
        ...(hasWsSignal ? { signal: AbortSignal.timeout(DIRECT_PAIR_TIMEOUT_MS) } : {}),
      });
    } catch (error) {
      if (!hasWsSignal) {
        input.onStatusChange?.('error');
        throw error;
      }
      pairRes = null;
    }
  }

  if (pairRes === null) {
    if (!hasWsSignal || pairing.signal === undefined) {
      input.onStatusChange?.('error');
      throw new Error('pairing failed: unreachable');
    }
    await pairViaWebRtc({
      signalUrl: pairing.signal,
      signalToken: pairing.signalToken,
      environmentId: pairing.environmentId,
      code: pairing.code,
      deviceName,
      onStatusChange: (status) => {
        input.onStatusChange?.(status);
      },
    });
    return { mode: 'webrtc', status: null };
  }

  if (!pairRes.ok) {
    input.onStatusChange?.('error');
    throw new Error(`pairing failed: ${pairRes.status}`);
  }
  const paired = (await pairRes.json()) as PairResponse;
  const configRes = await fetch(`${parsed.origin}/api/remote/webrtc`, {
    headers: { authorization: `Bearer ${paired.token}` },
  });
  if (configRes.ok) {
    const config = (await configRes.json()) as WebRtcConfigResponse;
    if (config.hostOnline || isWebSocketSignalUrl(config.signalUrl)) {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          session.close();
          resolve();
        }, 4_000);
        const session = startWebRtcSignalSession({
          role: 'client',
          origin: parsed.origin,
          environmentId: config.environmentId,
          signalUrl: config.signalUrl,
          signalToken: config.signalToken,
          authToken: paired.token,
          routeMode: config.routeMode,
          iceServers: config.iceServers,
          onStatusChange: (status, detail) => {
            input.onStatusChange?.(status);
            if (status === 'online') {
              clearTimeout(timeout);
              session.close();
              resolve();
            } else if (status === 'error') {
              clearTimeout(timeout);
              session.close();
              reject(new Error(detail?.message ?? 'update required'));
            }
          },
        });
      });
    }
  }
  const status = await addAndSwitchRemoteHost(bridge, { url: parsed.origin, name: deviceName });
  return { mode: 'http', status };
}
