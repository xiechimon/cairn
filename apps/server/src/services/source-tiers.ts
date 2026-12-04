import { PROVIDER_PRESET_IDS } from '@cairn/shared';
import { isBuiltinProvider } from '../coordinator/runtime/provider.js';

export function isKeylessEndpoint(providerId: string): boolean {
  const presets: readonly string[] = PROVIDER_PRESET_IDS;
  return !presets.includes(providerId) && !isBuiltinProvider(providerId);
}
