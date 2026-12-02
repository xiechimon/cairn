import type { NetworkInterfaceInfo } from 'node:os';
import type { RemoteRoute, RemoteRoutesResponse } from '@cairn/shared';
import { isLoopbackHost } from '../config.js';

const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '[::]', '*', '']);
const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/;
const LINK_LOCAL_PREFIX = '169.254.';
const DOCKER_DEFAULT_BRIDGE_PREFIX = '172.17.';
const FAKE_IP_PREFIXES = ['198.18.', '198.19.'];
const TAILSCALE_CGNAT_MIN = 64;
const TAILSCALE_CGNAT_MAX = 127;

export type InterfaceTable = NodeJS.Dict<NetworkInterfaceInfo[]>;

export interface RouteInputs {
  listenHost: string;
  listenPort: number;
  interfaces: InterfaceTable;
}

function isFakeIp(address: string): boolean {
  return FAKE_IP_PREFIXES.some((prefix) => address.startsWith(prefix));
}

function isTailscaleCgnat(address: string): boolean {
  const parts = address.split('.');
  if (parts.length !== 4 || parts[0] !== '100') return false;
  const second = Number(parts[1]);
  return Number.isInteger(second) && second >= TAILSCALE_CGNAT_MIN && second <= TAILSCALE_CGNAT_MAX;
}

function candidateAddresses(host: string, interfaces: InterfaceTable): string[] {
  if (isLoopbackHost(host)) return [];
  if (!WILDCARD_HOSTS.has(host)) return IPV4_PATTERN.test(host) ? [host] : [];
  const found = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith(LINK_LOCAL_PREFIX)) continue;
      if (entry.address.startsWith(DOCKER_DEFAULT_BRIDGE_PREFIX)) continue;
      if (isFakeIp(entry.address)) continue;
      found.add(entry.address);
    }
  }
  return [...found].sort();
}

export function buildRemoteRoutes(
  environmentId: string,
  inputs: RouteInputs,
): RemoteRoutesResponse {
  const lan: RemoteRoute[] = [];
  const tailnet: RemoteRoute[] = [];
  for (const address of candidateAddresses(inputs.listenHost, inputs.interfaces)) {
    const route: RemoteRoute = {
      kind: isTailscaleCgnat(address) ? 'tailnet' : 'lan',
      url: `http://${address}:${inputs.listenPort}`,
    };
    if (route.kind === 'tailnet') tailnet.push(route);
    else lan.push(route);
  }
  return {
    environmentId,
    routes: [...lan, ...tailnet],
  };
}
