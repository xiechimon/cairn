import { useQuery } from '@tanstack/react-query';
import { useAuth } from './auth.js';
import { api } from './client.js';

/**
 * Wire shapes mirror the daemon's redacted summaries in
 * `apps/daemon/src/runtime/oar/sessionless.ts`. The server validates the outer
 * discriminated union but stores `value` as JSON, so every nested field stays
 * optional here: an older daemon must not crash the owner UI.
 */
export type AgyFacet<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | {
      readonly kind: 'unsupported' | 'unavailable';
      readonly operation?: string;
      readonly reason?: string;
      readonly code?: string;
    };

export interface AgyInstallation {
  readonly kind?: 'available' | 'unsupported' | 'not_found';
  readonly version?: string;
  readonly installedVersion?: string;
  readonly requiredVersion?: string;
  readonly via?: string;
}

export interface AgyAccount {
  readonly email?: string;
  readonly displayName?: string;
  readonly plan?: string;
  readonly method?: string;
}

export type AgyAuthStatus =
  | { readonly kind: 'logged_in'; readonly account?: AgyAccount; readonly source?: string }
  | {
      readonly kind: 'logged_out' | 'unknown';
      readonly source?: string;
      readonly detail?: string;
      readonly lastAccount?: AgyAccount;
      readonly code?: string;
    };

export interface AgyUsageWindow {
  readonly label?: string;
  readonly usedRatio?: number;
  readonly resetsAt?: string;
}

export type AgyAccountUsage =
  | {
      readonly kind: 'available';
      readonly plan?: string;
      readonly rateLimited?: boolean;
      readonly windows?: readonly AgyUsageWindow[];
      readonly credits?: { readonly available?: boolean; readonly balance?: string };
    }
  | { readonly kind: 'unavailable' | 'reauth_required'; readonly reason?: string };

export type AgyUpdateCheck =
  | {
      readonly kind: 'ok';
      readonly installed?: string;
      readonly latest?: string;
      readonly updateAvailable?: boolean;
      readonly channel?: string;
    }
  | { readonly kind: 'unavailable'; readonly reason?: string; readonly detail?: string };

export interface AgyRuntimeInventory {
  readonly installation: AgyFacet<AgyInstallation>;
  readonly capabilities: AgyFacet<unknown>;
  readonly models: AgyFacet<unknown>;
  readonly auth: AgyFacet<AgyAuthStatus>;
  readonly quota: AgyFacet<AgyAccountUsage>;
  readonly update: AgyFacet<AgyUpdateCheck>;
}

export const OAR_ANTIGRAVITY_RUNTIME_PATH = '/api/oar/runtimes/antigravity';

/** Owner-only, no-store route. It returns the latest report the server has,
 *  not a live probe of a named machine — callers must say so in the UI. */
export function useAgyRuntimeInventory(enabled: boolean) {
  const auth = useAuth();
  return useQuery({
    queryKey: ['oar', 'runtimes', 'antigravity', auth.generation] as const,
    queryFn: () => api.get<AgyRuntimeInventory>(OAR_ANTIGRAVITY_RUNTIME_PATH),
    enabled: enabled && !auth.gateOpen,
    staleTime: 30_000,
  });
}
