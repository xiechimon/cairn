import { describe, expect, test } from 'vitest';
import {
  parseTailnetStatus,
  peerAddress,
  tailnetServerUrl,
} from '../src/services/tailnet-peers.js';
import { createTailscaleServe } from '../src/services/tailscale-serve.js';

const SELF_ID = 'self-node';
const OWNER_ID = 42;

function status(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    BackendState: 'Running',
    Self: {
      ID: SELF_ID,
      HostName: 'server',
      DNSName: 'server.tail.test.',
      OS: 'linux',
      UserID: OWNER_ID,
      TailscaleIPs: ['100.64.0.1'],
    },
    Peer: {
      linux: {
        ID: 'linux-node',
        HostName: 'linux-box',
        DNSName: 'linux-box.tail.test.',
        OS: 'linux',
        Online: true,
        LastSeen: '2026-11-30T10:00:00Z',
        UserID: OWNER_ID,
        Tags: [],
        ShareeNode: false,
        sshHostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest'],
        TailscaleIPs: ['100.64.0.2'],
        KeyExpiry: '2027-01-01T00:00:00Z',
      },
      tagged: {
        ID: 'tagged-node',
        HostName: 'ingress',
        OS: 'linux',
        Online: true,
        UserID: OWNER_ID,
        Tags: ['tag:ingress'],
        TailscaleIPs: ['100.64.0.3'],
      },
      shared: {
        ID: 'shared-node',
        HostName: 'shared-box',
        OS: 'linux',
        Online: true,
        UserID: 99,
        ShareeNode: true,
        TailscaleIPs: ['100.64.0.4'],
      },
      self: {
        ID: SELF_ID,
        HostName: 'server',
        DNSName: 'server.tail.test.',
        OS: 'linux',
        Online: true,
        UserID: OWNER_ID,
        TailscaleIPs: ['100.64.0.1'],
      },
      unknown: {
        ID: 'unknown-node',
        HostName: 'unknown-box',
        OS: 'plan9',
        Online: false,
        UserID: OWNER_ID,
        TailscaleIPs: ['100.64.0.5'],
        FutureField: { tolerated: true },
      },
    },
    ...overrides,
  };
}

describe('local Tailscale peer parsing', () => {
  test('keeps only the signed-in owner nodes and projects the stable fields', () => {
    const parsed = parseTailnetStatus(status());
    expect(parsed?.peers.map((peer) => peer.id).sort()).toEqual(['linux-node', 'unknown-node']);
    expect(parsed?.peers.find((peer) => peer.id === 'linux-node')).toEqual({
      id: 'linux-node',
      name: 'linux-box',
      os: 'linux',
      online: true,
      lastSeen: Date.parse('2026-11-30T10:00:00Z'),
      sshHostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest'],
      tailscaleIPs: ['100.64.0.2'],
      dnsName: 'linux-box.tail.test',
      keyExpiry: Date.parse('2027-01-01T00:00:00Z'),
    });
  });

  test('excludes the server by node id, name and tailnet address', () => {
    const parsed = parseTailnetStatus(
      status({
        Peer: {
          sameAddress: {
            ID: 'another-id',
            HostName: 'server-alias',
            DNSName: 'server-alias.tail.test.',
            OS: 'linux',
            Online: true,
            UserID: OWNER_ID,
            TailscaleIPs: ['100.64.0.1'],
          },
        },
      }),
    );
    expect(parsed?.peers).toEqual([]);
  });

  test('missing owner identity, malformed JSON and missing peer fields fail closed', () => {
    expect(parseTailnetStatus(status({ Self: { ID: SELF_ID, HostName: 'server' } }))).toBeNull();
    expect(parseTailnetStatus(null)).toBeNull();
    expect(
      parseTailnetStatus({ BackendState: 'Running', Self: { UserID: OWNER_ID }, Peer: [] }),
    ).toBeNull();
  });

  test('unknown fields and absent optional fields do not discard an owned peer', () => {
    const parsed = parseTailnetStatus(
      status({
        Peer: {
          minimal: {
            ID: 'minimal-node',
            HostName: 'minimal-box',
            OS: 'linux',
            Online: true,
            UserID: OWNER_ID,
            Tags: undefined,
            ShareeNode: undefined,
            sshHostKeys: undefined,
            TailscaleIPs: undefined,
            FutureField: 'ignored',
          },
        },
      }),
    );
    expect(parsed?.peers[0]).toMatchObject({
      id: 'minimal-node',
      name: 'minimal-box',
      online: true,
      lastSeen: null,
      sshHostKeys: [],
      tailscaleIPs: [],
      dnsName: null,
      keyExpiry: null,
    });
  });

  test('normalizes the macOS label Tailscale publishes to darwin', () => {
    const parsed = parseTailnetStatus(
      status({
        Peer: {
          mac: {
            ID: 'mac-node',
            HostName: 'studio-mac',
            OS: 'macOS',
            Online: true,
            UserID: OWNER_ID,
            TailscaleIPs: ['100.64.0.6'],
          },
        },
      }),
    );
    expect(parsed?.peers[0]).toMatchObject({ os: 'darwin', name: 'studio-mac' });
  });

  test('prefers a tailnet IP when MagicDNS is unavailable', () => {
    const parsed = parseTailnetStatus(status());
    const linux = parsed?.peers.find((peer) => peer.id === 'linux-node');
    expect(linux === undefined ? null : peerAddress(linux)).toBe('100.64.0.2');
  });

  test('the runner reaches the server by tailnet IP when Tailscale Serve is off', () => {
    expect(
      tailnetServerUrl({
        accessUrl: null,
        selfAddress: '100.64.0.1',
        port: 8787,
        fallback: 'https://cairn.local',
      }),
    ).toBe('http://100.64.0.1:8787');
    expect(
      tailnetServerUrl({
        accessUrl: 'https://server.tail.test',
        selfAddress: '100.64.0.1',
        port: 8787,
        fallback: 'https://cairn.local',
      }),
    ).toBe('https://server.tail.test');
    expect(
      tailnetServerUrl({
        accessUrl: null,
        selfAddress: 'fd7a:115c:a1e0::1',
        port: 8787,
        fallback: 'https://cairn.local',
      }),
    ).toBe('http://[fd7a:115c:a1e0::1]:8787');
    expect(
      tailnetServerUrl({
        accessUrl: null,
        selfAddress: null,
        port: 8787,
        fallback: 'https://cairn.local',
      }),
    ).toBe('https://cairn.local');
  });
});

describe('peer discovery reuses the running local Tailscale client', () => {
  test('reports not-installed without invoking a CLI', async () => {
    let calls = 0;
    const serve = createTailscaleServe({
      environmentId: 'environment',
      listenPort: 8787,
      recordPath: '/unused/tailscale-serve.json',
      findCli: () => null,
      run: async () => {
        calls += 1;
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    expect(await serve.peerStatus()).toEqual({ state: 'not-installed', status: null });
    expect(calls).toBe(0);
  });

  test('reports not-connected when no client reaches a running backend', async () => {
    const serve = createTailscaleServe({
      environmentId: 'environment',
      listenPort: 8787,
      recordPath: '/unused/tailscale-serve.json',
      findCli: () => '/test/tailscale',
      findSockets: () => [],
      run: async () => ({ code: 1, stdout: '', stderr: 'not running' }),
    });
    expect(await serve.peerStatus()).toEqual({ state: 'not-connected', status: null });
  });

  test('returns the full status for peer parsing and tolerates unknown fields', async () => {
    const serve = createTailscaleServe({
      environmentId: 'environment',
      listenPort: 8787,
      recordPath: '/unused/tailscale-serve.json',
      findCli: () => '/test/tailscale',
      findSockets: () => [],
      run: async (_bin, args) => {
        expect(args).toEqual(['status', '--json']);
        return { code: 0, stdout: JSON.stringify(status()), stderr: '' };
      },
    });
    const result = await serve.peerStatus();
    expect(result.state).toBe('ready');
    expect(parseTailnetStatus(result.status)?.peers).toHaveLength(2);
  });

  test('malformed output is unavailable rather than a crash', async () => {
    const serve = createTailscaleServe({
      environmentId: 'environment',
      listenPort: 8787,
      recordPath: '/unused/tailscale-serve.json',
      findCli: () => '/test/tailscale',
      findSockets: () => [],
      run: async () => ({ code: 0, stdout: 'not-json', stderr: '' }),
    });
    expect(await serve.peerStatus()).toEqual({ state: 'unavailable', status: null });
  });
});
