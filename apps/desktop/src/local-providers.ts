import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

function files(): LocalProviderFiles {
  const piDir = join(homedir(), '.pi', 'agent');
  return {
    opencode: {
      auth: readJson(join(homedir(), '.local', 'share', 'opencode', 'auth.json')),
    },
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
