import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type DesktopLocalProvider,
  type LocalProviderFiles,
  type LocalProviderImport,
  localProviderImports,
  localProviders,
} from '@cairn/shared';

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function opencodeDbCredentials(path: string): Record<string, unknown> {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const rows = db
      .prepare(
        'SELECT integration_id AS id, value FROM credential ORDER BY COALESCE(active, 0), time_updated',
      )
      .all();
    const out: Record<string, unknown> = {};
    for (const row of rows) {
      const parsed = JSON.parse(String(row.value)) as { type?: unknown; key?: unknown };
      if (parsed.type === 'key') out[String(row.id)] = { type: 'api', key: parsed.key };
      else if (parsed.type === 'oauth') out[String(row.id)] = { type: 'oauth' };
    }
    return out;
  } catch {
    return {};
  } finally {
    db?.close();
  }
}

function opencodeAuth(): unknown {
  const dir = join(homedir(), '.local', 'share', 'opencode');
  const legacy = readJson(join(dir, 'auth.json'));
  return {
    ...(legacy !== null && typeof legacy === 'object' ? legacy : {}),
    ...opencodeDbCredentials(join(dir, 'opencode.db')),
  };
}

function files(): LocalProviderFiles {
  const piDir = join(homedir(), '.pi', 'agent');
  return {
    opencode: { auth: opencodeAuth() },
    pi: {
      models: readJson(join(piDir, 'models.json')),
      auth: readJson(join(piDir, 'auth.json')),
    },
  };
}

export function scanLocalProviders(): DesktopLocalProvider[] {
  return localProviders(files()).map(({ providerId, label, state, source }) => ({
    providerId,
    label,
    state,
    source,
  }));
}

export function readLocalProviders(providerIds: unknown): LocalProviderImport[] {
  if (!Array.isArray(providerIds) || !providerIds.every((id) => typeof id === 'string')) return [];
  return localProviderImports(files(), providerIds);
}
