import { describe, expect, test } from 'vitest';
import {
  classifyTailnetPeer,
  classifyTailnetPeers,
  createPeerReachabilityCache,
  type TailnetPeerView,
} from '../src/services/tailnet-peers.js';

const NOW = Date.parse('2026-11-30T12:00:00Z');

function peer(overrides: Partial<TailnetPeerView> = {}): TailnetPeerView {
  const result: TailnetPeerView = {
    id: 'linux-node',
    name: 'linux-box',
    os: 'linux',
    online: true,
    lastSeen: NOW - 60_000,
    sshHostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest'],
    tailscaleIPs: ['100.64.0.2'],
    dnsName: 'linux-box.tail.test',
    keyExpiry: NOW + 60_000,
    readiness: 'ready',
    reason: 'ready',
  };
  return Object.assign(result, overrides);
}

describe('peer readiness', () => {
  test('an online owned Linux peer with SSH and reachable port 22 is ready', async () => {
    const result = await classifyTailnetPeer(
      peer(),
      async (address) => {
        expect(address).toBe('100.64.0.2');
        return true;
      },
      NOW,
    );
    expect(result).toMatchObject({ readiness: 'ready', reason: 'ready' });
  });

  test('offline and expired nodes cannot be picked', async () => {
    let probes = 0;
    const probe = async () => {
      probes += 1;
      return true;
    };
    expect(await classifyTailnetPeer(peer({ online: false }), probe, NOW)).toMatchObject({
      readiness: 'offline',
      reason: 'offline',
    });
    expect(await classifyTailnetPeer(peer({ keyExpiry: NOW }), probe, NOW)).toMatchObject({
      readiness: 'offline',
      reason: 'key-expired',
    });
    expect(probes).toBe(0);
  });

  test('Linux without SSH explains the one-time command', async () => {
    const result = await classifyTailnetPeer(peer({ sshHostKeys: [] }), async () => true, NOW);
    expect(result).toMatchObject({ readiness: 'needs-ssh', reason: 'linux-no-ssh' });
  });

  test('macOS without SSH names the App Store limitation and keeps the manual path', async () => {
    const result = await classifyTailnetPeer(
      peer({ os: 'darwin', sshHostKeys: [] }),
      async () => true,
      NOW,
    );
    expect(result).toMatchObject({ readiness: 'needs-ssh', reason: 'macos-no-ssh' });
  });

  test.each([
    ['windows', 'windows'],
    ['ios', 'mobile'],
    ['android', 'mobile'],
    ['plan9', 'unsupported-os'],
  ])('%s is unsupported', async (os, reason) => {
    expect(await classifyTailnetPeer(peer({ os }), async () => true, NOW)).toMatchObject({
      readiness: 'unsupported',
      reason,
    });
  });

  test('an online peer that refuses TCP 22 is unreachable and keeps manual setup', async () => {
    expect(await classifyTailnetPeer(peer(), async () => false, NOW)).toMatchObject({
      readiness: 'unsupported',
      reason: 'unreachable',
    });
  });

  test('a peer with no usable address is unreachable without a probe', async () => {
    let probes = 0;
    const result = await classifyTailnetPeer(
      peer({ tailscaleIPs: [], dnsName: null }),
      async () => {
        probes += 1;
        return true;
      },
      NOW,
    );
    expect(result).toMatchObject({ readiness: 'unsupported', reason: 'unreachable' });
    expect(probes).toBe(0);
  });

  test('reachability is cached briefly by peer and address', async () => {
    let now = NOW;
    let probes = 0;
    const cached = createPeerReachabilityCache(
      async () => {
        probes += 1;
        return true;
      },
      { now: () => now, ttlMs: 10_000 },
    );
    expect(await cached('100.64.0.2')).toBe(true);
    expect(await cached('100.64.0.2')).toBe(true);
    now += 10_001;
    expect(await cached('100.64.0.2')).toBe(true);
    expect(probes).toBe(2);
  });

  test('dozens of peers probe with bounded concurrency and ready rows sort first', async () => {
    let active = 0;
    let maxActive = 0;
    const peers = Array.from({ length: 24 }, (_, index) =>
      peer({
        id: `node-${index}`,
        name: `node-${index}.test`,
        tailscaleIPs: [`100.64.1.${index + 2}`],
        online: index !== 23,
      }),
    );
    const classified = await classifyTailnetPeers(
      peers,
      async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active -= 1;
        return true;
      },
      { now: () => NOW, concurrency: 4 },
    );
    expect(maxActive).toBe(4);
    expect(classified).toHaveLength(24);
    expect(classified[0]?.readiness).toBe('ready');
    expect(classified.at(-1)?.readiness).toBe('offline');
  });
});
