import type { ClaudeSubscriptionQuotaWindow } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { antigravitySubscription, machine as machineTable } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { sha256Hex } from '../src/lib/crypto.js';
import {
  antigravitySubscriptionAllowsRunner,
  refreshAntigravityQuota,
} from '../src/services/antigravity-subscriptions.js';
import { bootServer, insertMachine, req } from './helpers.js';

const disposables: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function antigravityCapabilities(
  opts: { accountName?: string | null; authenticated?: boolean; antigravityUsage?: boolean } = {},
) {
  return {
    mcpServers: [],
    skills: [],
    ...(opts.antigravityUsage === true ? { antigravityUsage: true as const } : {}),
    antigravity: {
      installed: true,
      authenticated: opts.authenticated ?? true,
      ...(opts.accountName !== undefined && opts.accountName !== null
        ? { accountName: opts.accountName }
        : {}),
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
    },
  };
}

describe('Slice 1: Runner-scoped Antigravity identity, probing, and model-group quota exhaustion', () => {
  test('bound host subscription never borrows another Runner accountName on create, list, verify, or seed reconciliation', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());

    const macId = insertMachine(s, {
      name: 'runner-a.local',
      capabilities: antigravityCapabilities({ accountName: null }),
    });
    const peerId = insertMachine(s, {
      name: 'runner-b',
      capabilities: antigravityCapabilities({ accountName: 'runner-b@example.com' }),
    });

    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, { label: 'Mac Antigravity', runnerId: macId });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { id: string; accountName?: string | null };
    expect(createdBody.accountName ?? null).toBeNull();

    const macToken = 'tok-mac-verify';
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(macToken) })
      .where(eq(machineTable.id, macId))
      .run();
    const unsubVerify = s.machineHub.subscribeMachine(s.team.id, macId, (ev) => {
      if (ev.type !== 'antigravity.verify') return;
      void s.app.request('/api/machine/antigravity/verify', {
        method: 'POST',
        headers: { authorization: `Bearer ${macToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          checkId: ev.checkId,
          installed: true,
          authenticated: true,
          models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          durationMs: 12,
        }),
      });
    });
    disposables.push(unsubVerify);

    const verified = await req(s.app, 'POST', `${path}/${createdBody.id}/verify`);
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({ ok: true });

    const listed = (await (await req(s.app, 'GET', path)).json()) as Array<{
      id: string;
      accountName?: string | null;
      runnerLogins?: Array<{ runnerId: string; accountName?: string | null }>;
    }>;
    expect(listed[0]?.accountName ?? null).toBeNull();
    expect(listed[0]?.runnerLogins?.find((r) => r.runnerId === macId)?.accountName).toBeUndefined();
    expect(listed[0]?.runnerLogins?.find((r) => r.runnerId === peerId)?.accountName).toBe(
      'runner-b@example.com',
    );

    s.db
      .update(antigravitySubscription)
      .set({ accountName: 'runner-b@example.com' })
      .where(eq(antigravitySubscription.id, createdBody.id))
      .run();
    const maskedList = (await (await req(s.app, 'GET', path)).json()) as Array<{
      accountName?: string | null;
    }>;
    expect(maskedList[0]?.accountName ?? null).toBeNull();

    seed(s.db);
    const cleanedRow = s.db
      .select({ accountName: antigravitySubscription.accountName })
      .from(antigravitySubscription)
      .where(eq(antigravitySubscription.id, createdBody.id))
      .get();
    expect(cleanedRow?.accountName ?? null).toBeNull();

    s.db
      .insert(antigravitySubscription)
      .values({
        id: 'legacy-oauth-leak',
        teamId: s.team.id,
        label: 'Legacy OAuth Bound',
        accountName: 'runner-b@example.com',
        tokenCipher: 'oauth-personal:legacy',
        runnerId: macId,
        enabledAt: null,
        createdAt: Date.now(),
      })
      .run();
    seed(s.db);
    const cleanedOauthRow = s.db
      .select({ accountName: antigravitySubscription.accountName })
      .from(antigravitySubscription)
      .where(eq(antigravitySubscription.id, 'legacy-oauth-leak'))
      .get();
    expect(cleanedOauthRow?.accountName ?? null).toBeNull();

    const unboundRes = await req(s.app, 'POST', path, { label: 'Unbound Row' });
    expect(unboundRes.status).toBe(201);
    const { id: unboundId } = (await unboundRes.json()) as { id: string };
    s.db
      .update(antigravitySubscription)
      .set({
        accountName: 'runner-b@example.com',
        quotaWindows: [
          {
            name: 'gemini-weekly',
            utilization: 0.75,
            resetsAt: Date.now() + 86_400_000,
            observedAt: Date.now(),
          },
        ],
      })
      .where(eq(antigravitySubscription.id, unboundId))
      .run();

    const patchedBound = await req(s.app, 'PATCH', `${path}/${unboundId}`, { runnerId: macId });
    expect(patchedBound.status).toBe(200);
    expect(await patchedBound.json()).toMatchObject({
      id: unboundId,
      runnerId: macId,
      accountName: null,
    });
    const dbBound = s.db
      .select({
        accountName: antigravitySubscription.accountName,
        quotaWindows: antigravitySubscription.quotaWindows,
      })
      .from(antigravitySubscription)
      .where(eq(antigravitySubscription.id, unboundId))
      .get();
    expect(dbBound).toEqual({ accountName: null, quotaWindows: null });

    s.db
      .update(machineTable)
      .set({
        online: false,
        capabilities: antigravityCapabilities({ accountName: 'shared@example.com' }),
      })
      .where(eq(machineTable.id, macId))
      .run();
    s.db
      .update(machineTable)
      .set({
        capabilities: antigravityCapabilities({ accountName: 'shared@example.com' }),
      })
      .where(eq(machineTable.id, peerId))
      .run();
    s.db
      .update(antigravitySubscription)
      .set({ accountName: 'shared@example.com' })
      .where(eq(antigravitySubscription.id, unboundId))
      .run();
    const afterOffline = (await (await req(s.app, 'GET', path)).json()) as Array<{
      id: string;
      accountName?: string | null;
    }>;
    expect(afterOffline.find((entry) => entry.id === unboundId)?.accountName).toBe(
      'shared@example.com',
    );
  });

  test('bound host subscription isolates login status, verify, quota probe, and execution when bound Runner goes offline', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());

    const macId = insertMachine(s, {
      name: 'mac-bound',
      capabilities: antigravityCapabilities({ accountName: null, antigravityUsage: true }),
    });
    const twDevId = insertMachine(s, {
      name: 'runner-b-other',
      capabilities: antigravityCapabilities({
        accountName: 'runner-b@example.com',
        antigravityUsage: true,
      }),
    });

    const macToken = 'tok-mac-iso';
    const twToken = 'tok-tw-iso';
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(macToken) })
      .where(eq(machineTable.id, macId))
      .run();
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(twToken) })
      .where(eq(machineTable.id, twDevId))
      .run();

    const path = `/api/teams/${s.team.id}/antigravity-subscriptions`;
    const created = await req(s.app, 'POST', path, { label: 'Mac Bound', runnerId: macId });
    expect(created.status).toBe(201);
    const { id: subId } = (await created.json()) as { id: string };

    expect(antigravitySubscriptionAllowsRunner(s.db, s.team.id, macId)).toBe(true);
    expect(antigravitySubscriptionAllowsRunner(s.db, s.team.id, twDevId)).toBe(false);
    expect(
      antigravitySubscriptionAllowsRunner(
        s.db,
        s.team.id,
        twDevId,
        antigravityCapabilities({ accountName: 'runner-b@example.com' }),
      ),
    ).toBe(false);

    const priorMacWindows: ClaudeSubscriptionQuotaWindow[] = [
      {
        name: 'gemini-weekly',
        utilization: 0.25,
        resetsAt: Date.now() + 86_400_000,
        observedAt: Date.now() - 10 * 60_000,
      },
    ];
    s.db
      .update(antigravitySubscription)
      .set({ quotaWindows: priorMacWindows })
      .where(eq(antigravitySubscription.id, subId))
      .run();

    const twEvents: string[] = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, twDevId, (ev) => {
        if (ev.type === 'antigravity.usage' || ev.type === 'antigravity.verify') {
          twEvents.push(ev.type);
        }
      }),
    );

    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, macId)).run();

    const offlineListed = (await (await req(s.app, 'GET', path)).json()) as Array<{
      id: string;
      runnerId: string | null;
      runnerLogin: string;
      runnerOffline?: boolean;
      accountName?: string | null;
    }>;
    expect(offlineListed[0]).toMatchObject({
      id: subId,
      runnerId: macId,
      runnerLogin: 'unavailable',
      runnerOffline: true,
    });
    expect(offlineListed[0]?.accountName ?? null).toBeNull();

    const refreshed = await refreshAntigravityQuota(
      { db: s.db, box: s.secretBox, machineHub: s.machineHub },
      s.team.id,
      { force: true },
    );
    expect(twEvents).toEqual([]);
    expect(refreshed[0]?.windows).toEqual(priorMacWindows);

    const verifyOffline = await req(s.app, 'POST', `${path}/${subId}/verify`);
    expect(verifyOffline.status).toBe(200);
    expect(await verifyOffline.json()).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(twEvents).toEqual([]);
  });
});
