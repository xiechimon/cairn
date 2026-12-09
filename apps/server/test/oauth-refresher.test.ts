import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import {
  type CredentialVault,
  type OAuthTokenRecord,
  SingleFlightOAuthRefresher,
} from '../src/services/oauth-refresher.js';
import { ProviderCredentialStateMachine } from '../src/services/provider-state-machine.js';

function memoryVault(
  initial: Record<string, OAuthTokenRecord>,
  rotated?: Record<string, OAuthTokenRecord>,
) {
  const store = new Map<string, OAuthTokenRecord>(Object.entries(initial));
  const cliRotated = new Map<string, OAuthTokenRecord>(Object.entries(rotated ?? {}));
  const vault: CredentialVault<OAuthTokenRecord> = {
    read: (key) => store.get(key) ?? null,
    writeCas: (key, expectedRefresh, next) => {
      const cur = store.get(key);
      if (!cur) return 'missing';
      if (cur.refresh !== expectedRefresh) return 'conflict';
      store.set(key, next);
      return 'written';
    },
    readCliRotated: (key) => cliRotated.get(key) ?? null,
  };
  return { store, cliRotated, vault };
}

describe('SingleFlightOAuthRefresher', () => {
  test('deduplicates concurrent refreshes via Node HTTP without UI focus', async () => {
    let refreshHits = 0;
    const server = createServer((_req, res) => {
      refreshHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'fresh-access-1',
          refresh_token: 'fresh-refresh-1',
          expires_in: 3600,
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const now = 1_700_000_000_000;
      const { store, vault } = memoryVault({
        'acct-1': {
          access: 'stale-access',
          refresh: 'r0',
          expires: now - 1000,
          accountId: 'acct-1',
        },
      });

      const refresher = new SingleFlightOAuthRefresher({
        vault,
        now: () => now,
        transport: {
          provider: 'openai-codex',
          refresh: async (current) => {
            const res = await fetch(`http://127.0.0.1:${port}/oauth/token`, {
              method: 'POST',
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({ refresh_token: current.refresh }).toString(),
            });
            const body = (await res.json()) as {
              access_token: string;
              refresh_token: string;
              expires_in: number;
            };
            return {
              access: body.access_token,
              refresh: body.refresh_token,
              expires: now + body.expires_in * 1000,
              accountId: current.accountId,
            };
          },
        },
      });

      const [a, b, c] = await Promise.all([
        refresher.getAccessToken('acct-1'),
        refresher.getAccessToken('acct-1'),
        refresher.getAccessToken('acct-1'),
      ]);

      expect([a, b, c]).toEqual(['fresh-access-1', 'fresh-access-1', 'fresh-access-1']);
      expect(refreshHits).toBe(1);
      expect(store.get('acct-1')?.refresh).toBe('fresh-refresh-1');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('yields refresh while CLI lease > 0 and re-reads CLI-rotated token on 1 -> 0 release', async () => {
    let now = 1_700_000_000_000;
    let refreshCalls = 0;
    const { store, cliRotated, vault } = memoryVault({
      'acct-lease': { access: 'near-exp', refresh: 'r0', expires: now + 30_000 },
    });

    const refresher = new SingleFlightOAuthRefresher({
      vault,
      now: () => now,
      refreshSkewMs: 60_000,
      transport: {
        provider: 'claude',
        refresh: async (current) => {
          refreshCalls += 1;
          return {
            access: `comp-${refreshCalls}`,
            refresh: `${current.refresh}-next`,
            expires: now + 3_600_000,
          };
        },
      },
    });

    const release1 = refresher.acquireCliLease('acct-lease');
    const release2 = refresher.acquireCliLease('acct-lease');
    expect(refresher.activeLeaseCount('acct-lease')).toBe(2);

    // Near expiry while lease > 0: yields refresh and does not rotate token.
    const duringLease = await refresher.getAccessToken('acct-lease');
    expect(duringLease).toBe('near-exp');
    expect(refreshCalls).toBe(0);

    // CLI rotated the token on disk to a fresh one.
    cliRotated.set('acct-lease', {
      access: 'cli-rotated-fresh',
      refresh: 'r-cli-1',
      expires: now + 3_600_000,
    });

    // 2 -> 1 does not trigger re-read yet.
    expect(await release1()).toBeNull();
    expect(refresher.activeLeaseCount('acct-lease')).toBe(1);
    expect(store.get('acct-lease')?.access).toBe('near-exp');

    // 1 -> 0 immediately re-reads CLI-rotated token; since it is fresh, no compensatory refresh.
    const released = await release2();
    expect(released?.access).toBe('cli-rotated-fresh');
    expect(store.get('acct-lease')?.refresh).toBe('r-cli-1');
    expect(refreshCalls).toBe(0);

    // Next lease where CLI-rotated token is near expiry triggers compensatory refresh on 1 -> 0.
    const release3 = refresher.acquireCliLease('acct-lease');
    now += 3_570_000; // 30s left < 60s skew
    cliRotated.set('acct-lease', {
      access: 'cli-rotated-expiring',
      refresh: 'r-cli-2',
      expires: now + 10_000,
    });
    const compensated = await release3();
    expect(refreshCalls).toBe(1);
    expect(compensated?.access).toBe('comp-1');
    expect(store.get('acct-lease')?.access).toBe('comp-1');
  });

  test('latches terminal failures in ProviderCredentialStateMachine and skips further refresh', async () => {
    const db = openMemoryDb();
    const stateMachine = new ProviderCredentialStateMachine(db);
    const now = 1_700_000_000_000;
    let refreshCalls = 0;
    const { vault } = memoryVault({
      'acct-term': {
        access: 'expired',
        refresh: 'revoked-r',
        expires: now - 1000,
        accountId: 'acct-term',
      },
    });

    const refresher = new SingleFlightOAuthRefresher({
      vault,
      stateMachine,
      now: () => now,
      transport: {
        provider: 'openai-codex',
        credentialFingerprint: (_k, rec) => `fp:${rec.accountId}`,
        isTerminalFailure: (err) => err instanceof Error && err.message.includes('invalid_grant'),
        refresh: async () => {
          refreshCalls += 1;
          throw new Error('oauth invalid_grant');
        },
      },
    });

    await expect(refresher.getAccessToken('acct-term')).rejects.toThrow('invalid_grant');
    expect(refreshCalls).toBe(1);
    expect(stateMachine.read('openai-codex', 'fp:acct-term').state).toBe('credential_terminal');

    // Subsequent call short-circuits without hitting transport.
    await expect(refresher.getAccessToken('acct-term')).rejects.toThrow('terminal state');
    expect(refreshCalls).toBe(1);
  });

  test("injects bearer token directly into InMemoryCredentialStore when refusedSessionOptions includes 'env'", async () => {
    const now = 1_700_000_000_000;
    const store = new InMemoryCredentialStore();
    const { vault } = memoryVault({
      'acct-pi': { access: 'pi-bearer-token', refresh: 'r1', expires: now + 3_600_000 },
    });

    const refresher = new SingleFlightOAuthRefresher({
      vault,
      credentialStore: store,
      now: () => now,
      transport: {
        provider: 'openai-codex',
        refresh: async (c) => c,
      },
    });

    const token = await refresher.getAccessToken('acct-pi', {
      refusedSessionOptions: ['env'],
    });
    expect(token).toBe('pi-bearer-token');
    expect(await store.read('openai-codex')).toEqual({
      type: 'api_key',
      key: 'pi-bearer-token',
    });
  });
});
