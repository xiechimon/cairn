import { and, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { providerCredentialState } from '../src/db/schema.js';
import { ProviderCredentialStateMachine } from '../src/services/provider-state-machine.js';

function rowOf(db: ReturnType<typeof openMemoryDb>, provider: string, fingerprint: string) {
  return db
    .select()
    .from(providerCredentialState)
    .where(
      and(
        eq(providerCredentialState.provider, provider),
        eq(providerCredentialState.credentialFingerprint, fingerprint),
      ),
    )
    .get();
}

describe('provider credential state machine', () => {
  test('latches a terminal credential across secondary model_not_found failures and restart reads', () => {
    const db = openMemoryDb();
    let now = 1_800_000_000_000;
    const machine = new ProviderCredentialStateMachine(db, () => now);

    machine.recordFailure({
      provider: 'antigravity',
      credentialFingerprint: 'fp-terminal',
      failure: 'auth',
      credential: 'rejected',
      status: 403,
      reason: '403 TOS_VIOLATION: credential disabled',
      appealUrl: 'https://provider.example/appeal',
    });

    expect(rowOf(db, 'antigravity', 'fp-terminal')).toMatchObject({
      provider: 'antigravity',
      credentialFingerprint: 'fp-terminal',
      state: 'credential_terminal',
      appealUrl: 'https://provider.example/appeal',
      verificationUrl: null,
      updatedAt: now,
    });

    now += 1_000;
    machine.recordFailure({
      provider: 'antigravity',
      credentialFingerprint: 'fp-terminal',
      failure: 'model_unavailable',
      status: 400,
      reason: '400 model_not_found: secondary catalog failure',
    });

    const latched = rowOf(db, 'antigravity', 'fp-terminal');
    expect(latched).toMatchObject({
      state: 'credential_terminal',
      appealUrl: 'https://provider.example/appeal',
      updatedAt: now,
    });
    expect(latched?.detail).toMatchObject({
      failure: 'auth',
      credential: 'rejected',
      status: 403,
      reason: '403 TOS_VIOLATION: credential disabled',
      lastError: {
        failure: 'model_unavailable',
        status: 400,
        reason: '400 model_not_found: secondary catalog failure',
      },
    });

    const restartedReader = new ProviderCredentialStateMachine(db, () => now);
    expect(restartedReader.read('antigravity', 'fp-terminal')).toMatchObject({
      state: 'credential_terminal',
      appealUrl: 'https://provider.example/appeal',
    });

    now += 1_000;
    machine.recordAccountUsage({
      provider: 'antigravity',
      credentialFingerprint: 'fp-terminal',
      snapshot: { kind: 'available', rateLimited: false, windows: [] },
    });
    expect(rowOf(db, 'antigravity', 'fp-terminal')?.state).toBe('credential_terminal');

    now += 1_000;
    machine.recordAccountUsage({
      provider: 'antigravity',
      credentialFingerprint: 'fp-terminal',
      snapshot: { kind: 'reauth_required', reason: 'scope_missing' },
    });
    expect(rowOf(db, 'antigravity', 'fp-terminal')?.state).toBe('credential_terminal');

    now += 1_000;
    machine.resetCredential('antigravity', 'fp-terminal');
    expect(rowOf(db, 'antigravity', 'fp-terminal')).toMatchObject({
      state: 'healthy',
      resetAt: null,
      appealUrl: null,
      verificationUrl: null,
      detail: null,
      updatedAt: now,
    });
  });

  test('stores usage limit reset evidence without inferring provider health', () => {
    const db = openMemoryDb();
    const now = 1_800_000_100_000;
    const machine = new ProviderCredentialStateMachine(db, () => now);
    const resetsAt = '2027-01-15T00:00:00.000Z';

    machine.recordFailure({
      provider: 'claude',
      credentialFingerprint: 'fp-quota',
      failure: 'quota',
      status: 429,
      reason: 'usage limit reached',
      resetsAt,
      rateLimitType: 'five_hour',
    });

    expect(rowOf(db, 'claude', 'fp-quota')).toMatchObject({
      state: 'usage_limit',
      resetAt: Date.parse(resetsAt),
      updatedAt: now,
    });
    expect(rowOf(db, 'claude', 'fp-quota')?.detail).toMatchObject({
      failure: 'quota',
      status: 429,
      reason: 'usage limit reached',
      rateLimitType: 'five_hour',
    });
  });

  test('keeps permission evidence distinct from a terminal credential', () => {
    const db = openMemoryDb();
    const machine = new ProviderCredentialStateMachine(db, () => 1_800_000_200_000);

    machine.recordFailure({
      provider: 'acp',
      credentialFingerprint: 'fp-permission',
      failure: 'provider',
      status: 403,
      reason: 'PERMISSION_DENIED: workspace verification required',
      verificationUrl: 'https://provider.example/verify',
    });

    expect(rowOf(db, 'acp', 'fp-permission')).toMatchObject({
      state: 'permission_error',
      verificationUrl: 'https://provider.example/verify',
      appealUrl: null,
    });
  });

  test('uses accountUsage snapshots as evidence and never probes for health', () => {
    const db = openMemoryDb();
    let now = 1_800_000_300_000;
    const machine = new ProviderCredentialStateMachine(db, () => now);

    machine.recordAccountUsage({
      provider: 'codex',
      credentialFingerprint: 'fp-usage',
      snapshot: {
        kind: 'available',
        rateLimited: true,
        windows: [
          { label: 'weekly', usedRatio: 1, resetsAt: '2027-01-16T00:00:00.000Z' },
          { label: 'daily', usedRatio: 0.5, resetsAt: '2027-01-15T00:00:00.000Z' },
        ],
      },
    });
    expect(rowOf(db, 'codex', 'fp-usage')).toMatchObject({
      state: 'usage_limit',
      resetAt: Date.parse('2027-01-16T00:00:00.000Z'),
    });

    now += 1_000;
    machine.recordAccountUsage({
      provider: 'codex',
      credentialFingerprint: 'fp-usage',
      snapshot: { kind: 'available', rateLimited: false, windows: [] },
    });
    expect(rowOf(db, 'codex', 'fp-usage')?.state).toBe('healthy');
  });
});
