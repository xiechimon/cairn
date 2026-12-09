import { createHash } from 'node:crypto';
import type { SecretBox } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { provider } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { nextProviderVersion } from './provider-configuration.js';
import type { ProviderCredentialStateMachine } from './provider-state-machine.js';

export interface OAuthTokenRecord {
  access: string;
  refresh: string;
  expires: number;
  accountId?: string;
}

export interface CredentialVault<TRecord extends OAuthTokenRecord = OAuthTokenRecord> {
  read(key: string): Promise<TRecord | null> | TRecord | null;
  writeCas(
    key: string,
    expectedRefresh: string,
    next: TRecord,
  ): Promise<'written' | 'conflict' | 'missing'> | 'written' | 'conflict' | 'missing';
  readCliRotated?(key: string): Promise<TRecord | null> | TRecord | null;
}

export interface OAuthRefreshTransport<TRecord extends OAuthTokenRecord = OAuthTokenRecord> {
  readonly provider: string;
  refresh(current: TRecord, key: string): Promise<TRecord>;
  credentialFingerprint?(key: string, record: TRecord): string;
  isTerminalFailure?(error: unknown): boolean;
}

export interface CredentialStoreLike {
  modify(
    providerId: string,
    fn: () => Promise<{ type: 'api_key'; key: string } | undefined>,
  ): Promise<unknown>;
}

export type RefusedSessionOptions = readonly string[] | { readonly env?: boolean };

export interface AccessTokenOptions {
  refusedSessionOptions?: RefusedSessionOptions;
  credentialStore?: CredentialStoreLike;
  storeProviderId?: string;
}

export interface SingleFlightOAuthRefresherOptions<
  TRecord extends OAuthTokenRecord = OAuthTokenRecord,
> {
  vault: CredentialVault<TRecord>;
  transport: OAuthRefreshTransport<TRecord>;
  stateMachine?: ProviderCredentialStateMachine;
  credentialStore?: CredentialStoreLike;
  now?: () => number;
  refreshSkewMs?: number;
}

export function hasRefusedEnvOption(options?: RefusedSessionOptions): boolean {
  if (options === undefined) return false;
  return Array.isArray(options)
    ? options.includes('env')
    : Boolean((options as { readonly env?: boolean }).env);
}

function defaultFingerprint(key: string, record: OAuthTokenRecord): string {
  return createHash('sha256')
    .update(`${key}:${record.accountId ?? record.refresh}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Unified single-flight OAuth refresher cooperating with `CredentialVault` and
 * `ProviderCredentialStateMachine`.
 *
 * - Runs Node-native HTTP refresh independent of UI focus.
 * - Yields background refresh while an active CLI lease (`> 0`) holds the
 *   refresh token, and on `1 -> 0` lease release immediately re-reads any
 *   CLI-rotated token (triggering compensatory refresh if near expiry).
 * - Injects bearer tokens directly into an in-memory `CredentialStore` when
 *   `refusedSessionOptions` includes `'env'` (in-process `pi-durable`).
 */
export class SingleFlightOAuthRefresher<TRecord extends OAuthTokenRecord = OAuthTokenRecord> {
  private readonly inflight = new Map<string, Promise<TRecord>>();
  private readonly cliLeases = new Map<string, number>();
  private readonly deferred = new Set<string>();
  private readonly now: () => number;
  private readonly refreshSkewMs: number;

  constructor(private readonly opts: SingleFlightOAuthRefresherOptions<TRecord>) {
    this.now = opts.now ?? Date.now;
    this.refreshSkewMs = opts.refreshSkewMs ?? 0;
  }

  activeLeaseCount(key: string): number {
    return this.cliLeases.get(key) ?? 0;
  }

  acquireCliLease(key: string): () => Promise<TRecord | null> {
    this.cliLeases.set(key, this.activeLeaseCount(key) + 1);
    let released = false;
    return async () => {
      if (released) return null;
      released = true;
      const prev = this.activeLeaseCount(key);
      const next = Math.max(0, prev - 1);
      if (next === 0) this.cliLeases.delete(key);
      else this.cliLeases.set(key, next);
      if (prev === 1 && next === 0) {
        return this.onLastLeaseReleased(key);
      }
      return null;
    };
  }

  private async onLastLeaseReleased(key: string): Promise<TRecord | null> {
    this.deferred.delete(key);
    const current = await this.opts.vault.read(key);
    const rotated = this.opts.vault.readCliRotated
      ? await this.opts.vault.readCliRotated(key)
      : null;

    let latest = current;
    if (
      rotated !== null &&
      (current === null || rotated.refresh !== current.refresh || rotated.access !== current.access)
    ) {
      if (current !== null) {
        await this.opts.vault.writeCas(key, current.refresh, rotated);
      }
      latest = rotated;
    }

    if (latest === null) return null;
    if (this.isNearExpiry(latest)) {
      return this.refreshSingleFlight(key, latest);
    }
    return latest;
  }

  private isNearExpiry(record: TRecord): boolean {
    return this.now() >= record.expires - this.refreshSkewMs;
  }

  private fingerprint(key: string, record: TRecord): string {
    return this.opts.transport.credentialFingerprint
      ? this.opts.transport.credentialFingerprint(key, record)
      : defaultFingerprint(key, record);
  }

  private async injectCredentialStore(access: string, opts?: AccessTokenOptions): Promise<void> {
    if (!hasRefusedEnvOption(opts?.refusedSessionOptions)) return;
    const store = opts?.credentialStore ?? this.opts.credentialStore;
    if (!store) return;
    const providerId = opts?.storeProviderId ?? this.opts.transport.provider;
    await store.modify(providerId, async () => ({ type: 'api_key', key: access }));
  }

  async getAccessToken(key: string, opts?: AccessTokenOptions): Promise<string> {
    const record = await this.getRecord(key);
    await this.injectCredentialStore(record.access, opts);
    return record.access;
  }

  async getRecord(key: string): Promise<TRecord> {
    const current = await this.opts.vault.read(key);
    if (current === null) {
      throw new HttpError(502, `${this.opts.transport.provider} credential missing`);
    }

    if (this.opts.stateMachine) {
      const state = this.opts.stateMachine.read(
        this.opts.transport.provider,
        this.fingerprint(key, current),
      );
      if (state.state === 'credential_terminal') {
        throw new HttpError(401, `${this.opts.transport.provider} credential is in terminal state`);
      }
    }

    if (!this.isNearExpiry(current)) {
      return current;
    }

    if (this.activeLeaseCount(key) > 0) {
      this.deferred.add(key);
      return current;
    }

    return this.refreshSingleFlight(key, current);
  }

  private refreshSingleFlight(key: string, baseline: TRecord): Promise<TRecord> {
    const running = this.inflight.get(key);
    if (running !== undefined) return running;
    const run = this.executeRefresh(key, baseline).finally(() => {
      if (this.inflight.get(key) === run) {
        this.inflight.delete(key);
      }
    });
    this.inflight.set(key, run);
    return run;
  }

  private async executeRefresh(key: string, current: TRecord): Promise<TRecord> {
    try {
      const refreshed = await this.opts.transport.refresh(current, key);
      const latestBeforeWrite = await this.opts.vault.read(key);
      if (latestBeforeWrite === null) {
        throw new HttpError(502, `${this.opts.transport.provider} credential missing`);
      }
      if (latestBeforeWrite.refresh !== current.refresh) {
        if (!this.isNearExpiry(latestBeforeWrite)) return latestBeforeWrite;
        return this.executeRefresh(key, latestBeforeWrite);
      }

      const outcome = await this.opts.vault.writeCas(key, current.refresh, refreshed);
      if (outcome === 'written') return refreshed;
      if (outcome === 'missing') {
        throw new HttpError(502, `${this.opts.transport.provider} credential missing`);
      }

      const again = await this.opts.vault.read(key);
      if (again === null) {
        throw new HttpError(502, `${this.opts.transport.provider} credential missing`);
      }
      if (!this.isNearExpiry(again)) return again;
      return this.executeRefresh(key, again);
    } catch (error) {
      if (this.opts.stateMachine) {
        const terminal = this.opts.transport.isTerminalFailure?.(error) ?? false;
        this.opts.stateMachine.recordFailure({
          provider: this.opts.transport.provider,
          credentialFingerprint: this.fingerprint(key, current),
          failure: terminal ? 'auth' : 'provider_error',
          ...(terminal ? { credential: 'rejected' as const } : {}),
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }
}

export interface ProviderOAuthMaterializeOptions<TRecord extends OAuthTokenRecord> {
  db: Db;
  box: SecretBox;
  teamId: string;
  providerId: string;
  parseSecret: (raw: string) => TRecord | null;
  sealRecord: (record: TRecord) => { sealed: string; accountName?: string | null };
  refreshRecord: (current: TRecord) => Promise<TRecord>;
  errorLabel: string;
  accessOptions?: AccessTokenOptions;
}

const providerRefreshers = new WeakMap<
  Db,
  Map<
    string,
    {
      refresher: SingleFlightOAuthRefresher<OAuthTokenRecord>;
      optsByKey: Map<string, ProviderOAuthMaterializeOptions<OAuthTokenRecord>>;
      rowSnapshots: Map<string, { id: string; cipher: string; accountName: string | null }>;
      plainFallback: Map<string, string>;
    }
  >
>();

/**
 * Shared `provider`-table OAuth token materializer backed by `SingleFlightOAuthRefresher`.
 */
export async function materializeProviderOAuthToken<TRecord extends OAuthTokenRecord>(
  opts: ProviderOAuthMaterializeOptions<TRecord>,
): Promise<string> {
  const row = opts.db
    .select({
      id: provider.id,
      apiKeyCipher: provider.apiKeyCipher,
    })
    .from(provider)
    .where(and(eq(provider.teamId, opts.teamId), eq(provider.providerId, opts.providerId)))
    .get();
  if (row?.apiKeyCipher == null) {
    throw new HttpError(409, 'provider credential is no longer stored');
  }
  const initialRaw = opts.box.open(row.apiKeyCipher);
  if (opts.parseSecret(initialRaw) === null) return initialRaw;

  const key = `${opts.teamId}/${opts.providerId}`;
  let dbMap = providerRefreshers.get(opts.db);
  if (dbMap === undefined) {
    dbMap = new Map();
    providerRefreshers.set(opts.db, dbMap);
  }
  let entry = dbMap.get(opts.providerId);
  if (entry === undefined) {
    const optsByKey = new Map<string, ProviderOAuthMaterializeOptions<OAuthTokenRecord>>();
    const rowSnapshots = new Map<
      string,
      { id: string; cipher: string; accountName: string | null }
    >();
    const plainFallback = new Map<string, string>();
    const vault: CredentialVault<OAuthTokenRecord> = {
      read: (readKey) => {
        const currentOpts = optsByKey.get(readKey);
        if (!currentOpts) return null;
        const latest = currentOpts.db
          .select({
            id: provider.id,
            apiKeyCipher: provider.apiKeyCipher,
            accountName: provider.accountName,
          })
          .from(provider)
          .where(
            and(
              eq(provider.teamId, currentOpts.teamId),
              eq(provider.providerId, currentOpts.providerId),
            ),
          )
          .get();
        if (!latest?.apiKeyCipher) {
          rowSnapshots.delete(readKey);
          return null;
        }
        rowSnapshots.set(readKey, {
          id: latest.id,
          cipher: latest.apiKeyCipher,
          accountName: latest.accountName,
        });
        const raw = currentOpts.box.open(latest.apiKeyCipher);
        const parsed = currentOpts.parseSecret(raw);
        if (parsed === null) {
          plainFallback.set(readKey, raw);
          return null;
        }
        plainFallback.delete(readKey);
        return parsed;
      },
      writeCas: (writeKey, _expectedRefresh, next) => {
        const currentOpts = optsByKey.get(writeKey);
        const snap = rowSnapshots.get(writeKey);
        if (!currentOpts || !snap) return 'missing';
        const { sealed, accountName } = currentOpts.sealRecord(next);
        const written = currentOpts.db
          .update(provider)
          .set({
            apiKeyCipher: currentOpts.box.seal(sealed),
            ...(snap.accountName === null && accountName != null ? { accountName } : {}),
            updatedAt: nextProviderVersion(),
          })
          .where(and(eq(provider.id, snap.id), eq(provider.apiKeyCipher, snap.cipher)))
          .run();
        return written.changes > 0 ? 'written' : 'conflict';
      },
    };
    const refresher = new SingleFlightOAuthRefresher<OAuthTokenRecord>({
      vault,
      transport: {
        provider: opts.providerId,
        refresh: (current, refreshKey) => {
          const active = optsByKey.get(refreshKey);
          if (!active) throw new HttpError(502, opts.errorLabel);
          return active.refreshRecord(current);
        },
      },
    });
    entry = { refresher, optsByKey, rowSnapshots, plainFallback };
    dbMap.set(opts.providerId, entry);
  }

  entry.optsByKey.set(key, opts as unknown as ProviderOAuthMaterializeOptions<OAuthTokenRecord>);
  try {
    return await entry.refresher.getAccessToken(key, opts.accessOptions);
  } catch (error) {
    const plain = entry.plainFallback.get(key);
    if (plain !== undefined) return plain;
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, opts.errorLabel);
  }
}
