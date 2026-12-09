import { PROVIDER_PRESET_IDS } from '@cairn/shared';
import { isBuiltinProvider } from './provider-catalog.js';

export function isKeylessEndpoint(providerId: string): boolean {
  const presets: readonly string[] = PROVIDER_PRESET_IDS;
  return !presets.includes(providerId) && !isBuiltinProvider(providerId);
}
