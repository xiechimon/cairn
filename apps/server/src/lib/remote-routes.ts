import type { NetworkInterfaceInfo } from 'node:os';
import type { RemoteRoute, RemoteRoutesResponse } from '@cairn/shared';
import { isLoopbackHost } from '../config.js';

const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '[::]', '*', '']);
const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/;
const LINK_LOCAL_PREFIX = '169.254.';
const DOCKER_DEFAULT_BRIDGE_PREFIX = '172.17.';

export type InterfaceTable = NodeJS.Dict<NetworkInterfaceInfo[]>;

export interface RouteInputs {
  listenHost: string;
  listenPort: number;
  interfaces: InterfaceTable;
}

function lanAddresses(host: string, interfaces: InterfaceTable): string[] {
  if (isLoopbackHost(host)) return [];
  if (!WILDCARD_HOSTS.has(host)) return IPV4_PATTERN.test(host) ? [host] : [];
  const found = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith(LINK_LOCAL_PREFIX)) continue;
      if (entry.address.startsWith(DOCKER_DEFAULT_BRIDGE_PREFIX)) continue;
      found.add(entry.address);
    }
  }
  return [...found].sort();
}

export function buildRemoteRoutes(
  environmentId: string,
  inputs: RouteInputs,
): RemoteRoutesResponse {
  const routes: RemoteRoute[] = lanAddresses(inputs.listenHost, inputs.interfaces).map(
    (address) => ({ kind: 'lan', url: `http://${address}:${inputs.listenPort}` }),
  );
  return {
    environmentId,
    routes,
  };
}
