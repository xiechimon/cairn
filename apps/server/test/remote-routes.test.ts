import type { NetworkInterfaceInfo } from 'node:os';
import { describe, expect, it } from 'vitest';
import { buildRemoteRoutes } from '../src/lib/remote-routes.js';

function ipv4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`,
  };
}

describe('buildRemoteRoutes', () => {
  it('excludes proxy fake-IP addresses in 198.18.0.0/15, link-local, and docker bridge', () => {
    const res = buildRemoteRoutes('env-1', {
      listenHost: '0.0.0.0',
      listenPort: 8787,
      interfaces: {
        lo0: [ipv4('127.0.0.1', true)],
        en0: [ipv4('10.140.0.3'), ipv4('192.168.1.5')],
        utun4: [ipv4('198.18.0.1'), ipv4('198.19.255.1')],
        utun5: [ipv4('169.254.12.34')],
        docker0: [ipv4('172.17.0.1')],
      },
    });
    expect(res.routes).toEqual([
      { kind: 'lan', url: 'http://10.140.0.3:8787' },
      { kind: 'lan', url: 'http://192.168.1.5:8787' },
    ]);
  });

  it('classifies Tailscale CGNAT addresses in 100.64.0.0/10 as tailnet instead of lan', () => {
    const res = buildRemoteRoutes('env-1', {
      listenHost: '0.0.0.0',
      listenPort: 8787,
      interfaces: {
        en0: [ipv4('10.140.0.3')],
        utun3: [ipv4('100.106.216.59'), ipv4('100.64.0.12'), ipv4('100.127.255.254')],
        utun9: [ipv4('100.128.0.1')],
      },
    });
    expect(res.routes).toEqual([
      { kind: 'lan', url: 'http://10.140.0.3:8787' },
      { kind: 'lan', url: 'http://100.128.0.1:8787' },
      { kind: 'tailnet', url: 'http://100.106.216.59:8787' },
      { kind: 'tailnet', url: 'http://100.127.255.254:8787' },
      { kind: 'tailnet', url: 'http://100.64.0.12:8787' },
    ]);
  });
});
