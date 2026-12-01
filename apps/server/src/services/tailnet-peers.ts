import { createConnection } from 'node:net';
import type { TailnetPeer, TailnetPeerReason, TailnetReadiness } from '@cairn/shared';
import { isUntaggedUnsharedNode } from '../lib/tailnet-owner-node.js';

export type TailnetPeerRecord = Omit<TailnetPeer, 'readiness' | 'reason' | 'enrolledMachineId'> & {
  tailscaleIPs: string[];
  dnsName: string | null;
  keyExpiry: number | null;
};

export interface TailnetPeerView extends TailnetPeerRecord {
  readiness: TailnetPeer['readiness'];
  reason: TailnetPeer['reason'];
}

export interface ParsedTailnetStatus {
  self: { id: string; name: string; userId: number; tailscaleIPs: string[] };
  peers: TailnetPeerRecord[];
}

export type PeerProbe = (address: string) => Promise<boolean>;

export function probeTcpPort(address: string, port = 22, timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: address, port });
    const finish = (reachable: boolean) => {
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item !== '')
    : [];
}

function timestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizedName(value: string | null): string | null {
  return value?.replace(/\.$/, '').toLowerCase() ?? null;
}

function cleanName(value: string): string {
  return value.replace(/\p{C}/gu, '').trim().slice(0, 253) || 'unnamed-computer';
}

function normalizedOs(value: unknown): string {
  const os = text(value)?.toLowerCase() ?? 'unknown';
  return os === 'macos' || os === 'mac os x' ? 'darwin' : os;
}

export function parseTailnetStatus(input: unknown): ParsedTailnetStatus | null {
  const root = record(input);
  const self = record(root?.Self);
  const selfId = text(self?.ID) ?? text(self?.HostName);
  const userId = self?.UserID;
  if (selfId === null || typeof userId !== 'number' || !Number.isFinite(userId)) return null;
  const selfName = cleanName(text(self?.HostName) ?? text(self?.DNSName) ?? selfId);
  const selfDns = normalizedName(text(self?.DNSName));
  const selfIps = new Set(strings(self?.TailscaleIPs));
  const rawPeers = root?.Peer;
  if (rawPeers !== undefined && !Array.isArray(rawPeers) && record(rawPeers) === null) return null;
  const peerMap = record(rawPeers) ?? {};
  const peers: TailnetPeerRecord[] = [];
  for (const [key, raw] of Object.entries(peerMap)) {
    const item = record(raw);
    if (item === null || item.UserID !== userId) continue;
    if (!isUntaggedUnsharedNode({ tags: item.Tags, sharedIn: item.ShareeNode })) continue;
    const id = text(item.ID) ?? key;
    const hostName = normalizedName(text(item.HostName));
    const dnsName = normalizedName(text(item.DNSName));
    const tailscaleIPs = strings(item.TailscaleIPs);
    if (
      id === selfId ||
      (hostName !== null && hostName === normalizedName(selfName)) ||
      (dnsName !== null && dnsName === selfDns) ||
      tailscaleIPs.some((ip) => selfIps.has(ip))
    ) {
      continue;
    }
    const lastSeen = timestamp(item.LastSeen);
    const keyExpiry = timestamp(item.KeyExpiry);
    peers.push({
      id,
      name: cleanName(text(item.HostName) ?? text(item.DNSName) ?? id),
      os: normalizedOs(item.OS),
      online: item.Online === true,
      lastSeen,
      sshHostKeys: strings(item.sshHostKeys).slice(0, 8),
      tailscaleIPs,
      dnsName,
      keyExpiry,
    });
  }
  return { self: { id: selfId, name: selfName, userId, tailscaleIPs: [...selfIps] }, peers };
}

export function peerAddress(peer: TailnetPeerRecord): string | null {
  return peer.tailscaleIPs[0] ?? peer.dnsName;
}

export function tailnetServerUrl(input: {
  accessUrl: string | null;
  selfAddress: string | null;
  port: number;
  fallback: string;
}): string {
  if (input.accessUrl !== null) return input.accessUrl;
  if (input.selfAddress !== null && input.port > 0) {
    const host = input.selfAddress.includes(':') ? `[${input.selfAddress}]` : input.selfAddress;
    return `http://${host}:${input.port}`;
  }
  return input.fallback;
}

export async function classifyTailnetPeer(
  peer: TailnetPeerRecord,
  probe: PeerProbe,
  now: number = Date.now(),
): Promise<TailnetPeerView> {
  let readiness: TailnetReadiness;
  let reason: TailnetPeerReason;
  if (!peer.online) {
    readiness = 'offline';
    reason = 'offline';
  } else if (peer.keyExpiry !== null && peer.keyExpiry <= now) {
    readiness = 'offline';
    reason = 'key-expired';
  } else if (peer.os === 'windows') {
    readiness = 'unsupported';
    reason = 'windows';
  } else if (peer.os === 'ios' || peer.os === 'android') {
    readiness = 'unsupported';
    reason = 'mobile';
  } else if (peer.os !== 'linux' && peer.os !== 'darwin') {
    readiness = 'unsupported';
    reason = 'unsupported-os';
  } else if (peer.sshHostKeys.length === 0) {
    readiness = 'needs-ssh';
    reason = peer.os === 'darwin' ? 'macos-no-ssh' : 'linux-no-ssh';
  } else {
    const address = peerAddress(peer);
    const reachable = address === null ? false : await probe(address).catch(() => false);
    readiness = reachable ? 'ready' : 'unsupported';
    reason = reachable ? 'ready' : 'unreachable';
  }
  return { ...peer, readiness, reason };
}

const READINESS_ORDER: Record<TailnetReadiness, number> = {
  ready: 0,
  'needs-ssh': 1,
  offline: 2,
  unsupported: 3,
};

export async function classifyTailnetPeers(
  peers: readonly TailnetPeerRecord[],
  probe: PeerProbe,
  options: { now?: () => number; concurrency?: number } = {},
): Promise<TailnetPeerView[]> {
  const now = options.now ?? Date.now;
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 4));
  const classified = new Array<TailnetPeerView>(peers.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, peers.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= peers.length) return;
      const peer = peers[index];
      if (peer === undefined) return;
      classified[index] = await classifyTailnetPeer(peer, probe, now());
    }
  });
  await Promise.all(workers);
  return classified.sort(
    (left, right) =>
      READINESS_ORDER[left.readiness] - READINESS_ORDER[right.readiness] ||
      Number(right.online) - Number(left.online) ||
      left.name.localeCompare(right.name),
  );
}

export function createPeerReachabilityCache(
  probe: PeerProbe,
  options: { now?: () => number; ttlMs?: number } = {},
): PeerProbe {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? 10_000;
  const entries = new Map<string, { at: number; reachable: boolean }>();
  return async (address) => {
    const key = address;
    const cached = entries.get(key);
    if (cached !== undefined && now() - cached.at < ttlMs) return cached.reachable;
    const reachable = await probe(address).catch(() => false);
    if (entries.size >= 500) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    entries.set(key, { at: now(), reachable });
    return reachable;
  };
}
