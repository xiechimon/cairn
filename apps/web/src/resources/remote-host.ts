import {
  BROWSER_AUTH_HEADER,
  isWebSocketSignalUrl,
  type PairResponse,
  parsePairFragment,
  type WebRtcConfigResponse,
} from '@cairn/shared';
import type { DesktopHostBridge, DesktopHostStatus } from '../desktop-shell.js';
import type { WebRtcConnectionStatus } from '../lib/webrtc-recovery.js';
import { startWebRtcSignalSession } from '../lib/webrtc-session.js';

export interface ParsedRemoteHost {
  origin: string;
  defaultName: string;
  pairing?: { code: string; environmentId: string } | null;
}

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
): Promise<DesktopHostStatus | null> {
  const parsed = parseRemoteHostOrigin(input.url);
  if (parsed === null) throw new Error('Invalid remote host URL');
  const trimmedName = input.name?.trim() ?? '';
  const deviceName = trimmedName === '' ? parsed.defaultName : trimmedName;
  if (!parsed.pairing) {
    return addAndSwitchRemoteHost(bridge, { url: parsed.origin, name: deviceName });
  }
  input.onStatusChange?.('connecting');
  const pairRes = await fetch(`${parsed.origin}/api/remote/pair`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [BROWSER_AUTH_HEADER]: '1',
    },
    body: JSON.stringify({
      code: parsed.pairing.code,
      name: deviceName,
      environmentId: parsed.pairing.environmentId,
    }),
  });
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
  return addAndSwitchRemoteHost(bridge, { url: parsed.origin, name: deviceName });
}
