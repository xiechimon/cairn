import { join } from 'node:path';
import type { McpEndpoint } from '@cairn/shared';

export function userToolEnv(realHome: string): Record<string, string> {
  return {
    HOME: realHome,
    XDG_CONFIG_HOME: join(realHome, '.config'),
    XDG_DATA_HOME: join(realHome, '.local', 'share'),
    XDG_STATE_HOME: join(realHome, '.local', 'state'),
    XDG_CACHE_HOME: join(realHome, '.cache'),
  };
}

export function withUserToolEnv(endpoint: McpEndpoint, realHome: string): McpEndpoint {
  if (endpoint.transport !== 'stdio') return endpoint;
  if (endpoint.env?.HOME !== undefined) return endpoint;
  return { ...endpoint, env: { ...userToolEnv(realHome), ...endpoint.env } };
}
