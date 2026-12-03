import type { ClaimedStep, MachineHardware, TeamRoutingSettings } from '@cairn/shared';
import { claimedStepSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  routingRule as routingRuleTable,
  step as stepTable,
  team as teamTable,
} from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { setCoordinatorInServer } from '../src/services/coordinator-context.js';
import { createProvider } from '../src/services/providers.js';
import {
  bootServer,
  insertClaudeSubscription,
  issueApiKey,
  postProject,
  req,
  seedRoute,
  seedSessionRoute,
  subscriptionClaudeReport,
  type TestServer,
} from './helpers.js';

function call(
  app: TestServer['app'],
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
  );
}

async function enroll(
  s: TestServer,
  name: string,
  opts: { claudeCode?: typeof subscriptionClaudeReport } = {},
): Promise<{ id: string; token: string }> {
  const key = await issueApiKey(s);
  const res = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: key,
    body: readyMachine({
      teamId: s.team.id,
      name,
      cliVersion: '0.2.5',
      capabilities: { hostname: `${name}.local` },
      ...(opts.claudeCode !== undefined ? { claudeCode: opts.claudeCode } : {}),
    }),
  });
  expect(res.status).toBe(200);
  const { machineId, token } = (await res.json()) as { machineId: string; token: string };
  return { id: machineId, token };
}

async function claim(app: TestServer['app'], token: string): Promise<ClaimedStep | null> {
  const res = await call(app, 'POST', '/api/machine/tasks/claim', { cred: token, body: {} });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { step: ClaimedStep | null };
  return body.step === null ? null : claimedStepSchema.parse(body.step);
}

function setHardware(s: TestServer, machineId: string, hardware: MachineHardware): void {
  const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get()!;
  s.db
    .update(machineTable)
    .set({ capabilities: { ...row.capabilities!, hardware } })
    .where(eq(machineTable.id, machineId))
    .run();
}

const HARDWARE_BASE: MachineHardware = {
  cpuCores: 8,
  memoryTotalMb: 16_384,
  memoryAvailableMb: 8_000,
  loadAvg1: 1.0,
  cpuUtilization: 0.25,
  memoryPressure: 0.4,
  diskFreeMb: 100_000,
};

async function createAndStartTodo(s: TestServer, projectId: string, spec = 'test task') {
  const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: '',
    spec,
  });
  expect(created.status).toBe(201);
  const todoId = ((await created.json()) as { id: string }).id;
  const started = await req(s.app, 'POST', `/api/projects/${projectId}/builds`, {
    todoIds: [todoId],
  });
  expect(started.status).toBe(201);
  const buildId = ((await started.json()) as { builds: { id: string }[] }).builds[0]!.id;
  const stepRow = s.db.select().from(stepTable).where(eq(stepTable.buildId, buildId)).get()!;
  return { todoId, buildId, stepId: stepRow.id };
}

function seedChiefTurn(
  s: TestServer,
  suffix: string,
  priorMachineId: string | null = null,
): { threadId: string; stepId: string } {
  const now = Date.now();
  const chiefRow = s.db
    .insert(chiefTable)
    .values({
      id: `chief-${suffix}`,
      teamId: s.team.id,
      userId: s.user.id,
      createdAt: now - 10_000,
    })
    .returning()
    .get();
  const threadRow = s.db
    .insert(chiefThreadTable)
    .values({
      id: `thread-${suffix}`,
      teamId: s.team.id,
      userId: s.user.id,
      chiefId: chiefRow.id,
      title: 'Coordinator',
      sessionId: priorMachineId ? `sess-${suffix}` : '',
      sessionOpenedAt: now - 10_000,
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
    })
    .returning()
    .get();
  if (priorMachineId !== null) {
    s.db
      .insert(stepTable)
      .values({
        id: `prior-chief-${suffix}`,
        buildId: threadRow.id,
        kind: 'chief',
        machineId: priorMachineId,
        status: 'done',
        sessionId: `sess-${suffix}`,
        claimedAt: now - 5_000,
        finishedAt: now - 4_000,
        createdAt: now - 6_000,
      })
      .run();
  }
  const stepId = `chief-step-${suffix}`;
  s.db
    .insert(stepTable)
    .values({
      id: stepId,
      buildId: threadRow.id,
      kind: 'chief',
      status: 'pending',
      prompt: 'run on default',
      createdAt: now,
    })
    .run();
  return { threadId: threadRow.id, stepId };
}

describe('stale and offline rule machineId vs team defaultMachineId', () => {
  test('when pinned or sticky runner is offline, failover selects calm defaultMachineId ahead of lower-CPU backup laptop', async () => {
    const s = bootServer({ claimHoldMs: 50 });
    try {
      insertClaudeSubscription(s);
      const macMini = await enroll(s, 'mac-mini');
      const twDev = await enroll(s, 'tw-dev');
      const macBook = await enroll(s, 'macbook-lower-cpu');
      const now = Date.now();
      s.db
        .update(machineTable)
        .set({ online: true, lastSeenAt: now })
        .where(eq(machineTable.teamId, s.team.id))
        .run();
      s.db
        .update(machineTable)
        .set({ online: false, lastSeenAt: now - 60_000 })
        .where(eq(machineTable.id, macMini.id))
        .run();
      s.db
        .update(teamTable)
        .set({ defaultMachineId: twDev.id })
        .where(eq(teamTable.id, s.team.id))
        .run();
      setHardware(s, twDev.id, { ...HARDWARE_BASE, cpuUtilization: 0.25 });
      setHardware(s, macBook.id, { ...HARDWARE_BASE, cpuUtilization: 0.01 });

      seedSessionRoute(s, { provider: 'stub-gw', modelId: 'stub-model', machineId: macMini.id });
      seedRoute(s, 'coordinator', {
        provider: 'stub-gw',
        modelId: 'stub-model',
        machineId: macMini.id,
      });

      const projectId = await postProject(s.app, 'default-failover-proj');
      const { stepId } = await createAndStartTodo(s, projectId);
      expect(await claim(s.app, macBook.token)).toBeNull();
      const workerClaim = await claim(s.app, twDev.token);
      expect(workerClaim?.step.id).toBe(stepId);
      expect(workerClaim?.step.machineId).toBe(twDev.id);

      const chiefTurn = seedChiefTurn(s, 'offline-rule');
      expect(await claim(s.app, macBook.token)).toBeNull();
      const chiefClaim = await claim(s.app, twDev.token);
      expect(chiefClaim?.step.id).toBe(chiefTurn.stepId);
      expect(chiefClaim?.step.machineId).toBe(twDev.id);

      const stickyOfflineChief = seedChiefTurn(s, 'sticky-offline', macMini.id);
      expect(await claim(s.app, macBook.token)).toBeNull();
      const stickyClaim = await claim(s.app, twDev.token);
      expect(stickyClaim?.step.id).toBe(stickyOfflineChief.stepId);
    } finally {
      s.dispose();
    }
  });

  test('when sticky runner is under load, overflow prefers calm defaultMachineId ahead of lower-CPU backup', async () => {
    const s = bootServer({ claimHoldMs: 50 });
    try {
      insertClaudeSubscription(s);
      const macMini = await enroll(s, 'sticky-hot');
      const twDev = await enroll(s, 'default-tw');
      const macBook = await enroll(s, 'backup-mac');
      s.db
        .update(machineTable)
        .set({ online: true, lastSeenAt: Date.now() })
        .where(eq(machineTable.teamId, s.team.id))
        .run();
      s.db
        .update(teamTable)
        .set({ defaultMachineId: twDev.id })
        .where(eq(teamTable.id, s.team.id))
        .run();
      setHardware(s, macMini.id, { ...HARDWARE_BASE, cpuUtilization: 0.96 });
      setHardware(s, twDev.id, { ...HARDWARE_BASE, cpuUtilization: 0.25 });
      setHardware(s, macBook.id, { ...HARDWARE_BASE, cpuUtilization: 0.01 });

      seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model', machineId: null });
      const chiefTurn = seedChiefTurn(s, 'busy-overflow', macMini.id);
      expect(await claim(s.app, macBook.token)).toBeNull();
      const claimed = await claim(s.app, twDev.token);
      expect(claimed?.step.id).toBe(chiefTurn.stepId);
      expect(claimed?.step.machineId).toBe(twDev.id);
    } finally {
      s.dispose();
    }
  });

  test('PATCH /api/machines/:id { isDefault: true } clears stale routing_rule.machineId across coordinator and session', async () => {
    const s = bootServer({ claimHoldMs: 50 });
    try {
      const macMini = await enroll(s, 'old-default');
      const twDev = await enroll(s, 'new-default');
      s.db
        .update(machineTable)
        .set({ online: true, lastSeenAt: Date.now() })
        .where(eq(machineTable.teamId, s.team.id))
        .run();
      seedSessionRoute(s, { provider: 'stub-gw', modelId: 'stub-model', machineId: macMini.id });
      seedRoute(s, 'coordinator', {
        provider: 'stub-gw',
        modelId: 'stub-model',
        machineId: macMini.id,
      });

      const patchRes = await req(s.app, 'PATCH', `/api/machines/${twDev.id}`, { isDefault: true });
      expect(patchRes.status).toBe(200);

      const rules = s.db.select().from(routingRuleTable).all();
      expect(rules.find((r) => r.use === 'coordinator')?.machineId).toBeNull();
      expect(rules.find((r) => r.use === 'session')?.machineId).toBeNull();

      const projectId = await postProject(s.app, 'switch-default-proj');
      const { stepId } = await createAndStartTodo(s, projectId);
      expect(await claim(s.app, macMini.token)).toBeNull();
      const claimed = await claim(s.app, twDev.token);
      expect(claimed?.step.id).toBe(stepId);
    } finally {
      s.dispose();
    }
  });

  test('seedClaudeCodeRules leaves coordinator machineId null when team defaultMachineId already supports Claude Code', async () => {
    const s = bootServer();
    try {
      const twDev = await enroll(s, 'zzz-tw-dev', { claudeCode: subscriptionClaudeReport });
      await enroll(s, 'aaa-laptop', { claudeCode: subscriptionClaudeReport });
      s.db
        .update(machineTable)
        .set({ online: true, lastSeenAt: Date.now() })
        .where(eq(machineTable.teamId, s.team.id))
        .run();
      s.db
        .update(teamTable)
        .set({ defaultMachineId: twDev.id })
        .where(eq(teamTable.id, s.team.id))
        .run();

      const subRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/claude-subscriptions`, {
        label: 'claude',
        token: `sk-ant-oat01-${'x'.repeat(64)}`,
      });
      expect(subRes.status).toBe(201);

      const coordRule = s.db
        .select()
        .from(routingRuleTable)
        .where(eq(routingRuleTable.use, 'coordinator'))
        .get();
      expect(coordRule?.machineId).toBeNull();
    } finally {
      s.dispose();
    }
  });

  test('seed(db) reconciles upgraded DBs by clearing offline non-default rule machineId while keeping online pins', async () => {
    const s = bootServer();
    try {
      const offlineMini = await enroll(s, 'offline-mini');
      const twDev = await enroll(s, 'tw-dev');
      const onlinePin = await enroll(s, 'online-pin');
      s.db
        .update(machineTable)
        .set({ online: false, lastSeenAt: Date.now() - 60_000 })
        .where(eq(machineTable.id, offlineMini.id))
        .run();
      s.db
        .update(machineTable)
        .set({ online: true, lastSeenAt: Date.now() })
        .where(eq(machineTable.id, twDev.id))
        .run();
      s.db
        .update(machineTable)
        .set({ online: true, lastSeenAt: Date.now() })
        .where(eq(machineTable.id, onlinePin.id))
        .run();
      s.db
        .update(teamTable)
        .set({ defaultMachineId: twDev.id })
        .where(eq(teamTable.id, s.team.id))
        .run();

      seedRoute(s, 'coordinator', {
        provider: 'opencode-go',
        modelId: 'iceman-contributor-free',
        machineId: offlineMini.id,
      });
      seedSessionRoute(s, {
        provider: 'opencode-go',
        modelId: 'iceman-contributor-free',
        machineId: offlineMini.id,
      });
      seedRoute(s, 'review', {
        provider: 'opencode-go',
        modelId: 'iceman-contributor-free',
        machineId: onlinePin.id,
      });

      seed(s.db);

      const rules = s.db.select().from(routingRuleTable).all();
      expect(rules.find((r) => r.use === 'coordinator')?.machineId).toBeNull();
      expect(rules.find((r) => r.use === 'session')?.machineId).toBeNull();
      expect(rules.find((r) => r.use === 'review')?.machineId).toBe(onlinePin.id);
    } finally {
      s.dispose();
    }
  });

  test('routingRuleIssues flags offline non-default machineId when online capable defaultMachineId exists and preserves custom model in suggested fix', async () => {
    const s = bootServer();
    setCoordinatorInServer(true);
    onTestFinished(() => setCoordinatorInServer(false));
    try {
      const offlineMini = await enroll(s, 'offline-mini');
      const twDev = await enroll(s, 'tw-dev');
      s.db
        .update(machineTable)
        .set({ online: false, lastSeenAt: Date.now() - 60_000 })
        .where(eq(machineTable.id, offlineMini.id))
        .run();
      s.db
        .update(machineTable)
        .set({ online: true, lastSeenAt: Date.now() })
        .where(eq(machineTable.id, twDev.id))
        .run();
      s.db
        .update(teamTable)
        .set({ defaultMachineId: twDev.id })
        .where(eq(teamTable.id, s.team.id))
        .run();

      createProvider(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          createdBy: s.user.id,
          body: {
            providerId: 'anthropic',
            label: 'anthropic',
            baseUrl: 'https://api.anthropic.com',
            api: 'anthropic-messages',
            apiKey: 'sk-ant-test',
            models: [{ id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5' }],
          },
        },
      );
      createProvider(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          createdBy: s.user.id,
          body: {
            providerId: 'opencode-go',
            label: 'OpenCode Go',
            baseUrl: 'https://opencode.ai/inference/go/openai/v1',
            api: 'openai-completions',
            apiKey: 'sk-opencode-test',
            models: [{ id: 'iceman-contributor-free', name: 'Iceman Contributor Free' }],
          },
        },
      );

      seedRoute(s, 'coordinator', {
        provider: 'opencode-go',
        modelId: 'iceman-contributor-free',
        machineId: offlineMini.id,
      });
      seedSessionRoute(s, {
        provider: 'opencode-go',
        modelId: 'iceman-contributor-free',
        machineId: offlineMini.id,
      });

      const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`);
      expect(res.status).toBe(200);
      const settings = (await res.json()) as TeamRoutingSettings;
      expect(settings.ruleIssues).toHaveLength(2);

      for (const use of ['coordinator', 'session'] as const) {
        const issue = settings.ruleIssues?.find((i) => i.use === use);
        expect(issue).toMatchObject({
          use,
          reason: 'machine-unusable',
          machineId: offlineMini.id,
          suggested: {
            provider: 'opencode-go',
            modelId: 'iceman-contributor-free',
            machineId: null,
          },
        });
        const fixRes = await req(
          s.app,
          'PATCH',
          `/api/teams/${s.team.id}/routing-rules/${use}`,
          issue!.suggested!,
        );
        expect(fixRes.status).toBe(200);
      }

      const afterRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`);
      const after = (await afterRes.json()) as TeamRoutingSettings;
      expect(after.ruleIssues).toEqual([]);
      expect(after.rules.find((r) => r.use === 'coordinator')?.machineId).toBeNull();
      expect(after.rules.find((r) => r.use === 'session')?.machineId).toBeNull();
      expect(after.rules.find((r) => r.use === 'coordinator')?.provider).toBe('opencode-go');
      expect(after.rules.find((r) => r.use === 'session')?.provider).toBe('opencode-go');
    } finally {
      s.dispose();
    }
  });

  test('retired claude-code runner pinned on session with pi-only active runner flags runtime-disabled instead of preserving unusable claude-code', async () => {
    const s = bootServer();
    try {
      const retiredClaude = s.db
        .insert(machineTable)
        .values(
          readyMachine({
            id: 'retired-claude',
            teamId: s.team.id,
            name: 'retired-claude',
            hostname: 'retired-claude.local',
            online: false,
            retiredAt: 1_000,
            tokenHash: 'hash-retired-claude',
            claudeCodeReport: subscriptionClaudeReport,
          }),
        )
        .returning()
        .get();
      const activePiOnly = s.db
        .insert(machineTable)
        .values(
          readyMachine({
            id: 'active-pi-only',
            teamId: s.team.id,
            name: 'active-pi-only',
            hostname: 'active-pi-only.local',
            online: true,
            tokenHash: 'hash-active-pi-only',
            claudeCodeReport: null,
          }),
        )
        .returning()
        .get();
      s.db
        .update(teamTable)
        .set({ defaultMachineId: activePiOnly.id })
        .where(eq(teamTable.id, s.team.id))
        .run();

      createProvider(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          createdBy: s.user.id,
          body: {
            providerId: 'opencode-go',
            label: 'OpenCode Go',
            baseUrl: 'https://opencode.ai/inference/go/openai/v1',
            api: 'openai-completions',
            apiKey: 'sk-opencode-test',
            models: [{ id: 'iceman-contributor-free', name: 'Iceman Contributor Free' }],
          },
        },
      );
      seedRoute(s, 'session', {
        provider: 'claude-code',
        modelId: 'claude-sonnet-5-5',
        machineId: retiredClaude.id,
      });

      const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`);
      expect(res.status).toBe(200);
      const settings = (await res.json()) as TeamRoutingSettings;
      const issue = settings.ruleIssues?.find((i) => i.use === 'session');
      expect(issue).toMatchObject({
        use: 'session',
        reason: 'runtime-disabled',
        runtime: 'claude-code',
        suggested: {
          provider: 'opencode-go',
          modelId: 'iceman-contributor-free',
          machineId: null,
        },
      });
    } finally {
      s.dispose();
    }
  });

  test('pinnedMachineProblem and ruleFix respect requiredCapabilities on fallback and preserve satisfiable requiredCapabilities', async () => {
    const s = bootServer();
    try {
      const macDefault = s.db
        .insert(machineTable)
        .values(
          readyMachine({
            id: 'mac-default',
            teamId: s.team.id,
            name: 'mac-default',
            hostname: 'mac-default.local',
            online: true,
            tokenHash: 'hash-mac-default',
            capabilities: { mcpServers: [], skills: [], osPlatform: 'darwin' },
          }),
        )
        .returning()
        .get();
      const offlineLinux = s.db
        .insert(machineTable)
        .values(
          readyMachine({
            id: 'offline-linux',
            teamId: s.team.id,
            name: 'offline-linux',
            hostname: 'offline-linux.local',
            online: false,
            tokenHash: 'hash-offline-linux',
            capabilities: { mcpServers: [], skills: [], osPlatform: 'linux' },
          }),
        )
        .returning()
        .get();
      const onlineLinux = s.db
        .insert(machineTable)
        .values(
          readyMachine({
            id: 'online-linux',
            teamId: s.team.id,
            name: 'online-linux',
            hostname: 'online-linux.local',
            online: true,
            tokenHash: 'hash-online-linux',
            capabilities: { mcpServers: [], skills: [], osPlatform: 'linux' },
          }),
        )
        .returning()
        .get();
      const retiredMini = s.db
        .insert(machineTable)
        .values(
          readyMachine({
            id: 'retired-mini',
            teamId: s.team.id,
            name: 'retired-mini',
            hostname: 'retired-mini.local',
            online: false,
            retiredAt: 1_000,
            tokenHash: 'hash-retired-mini',
            capabilities: { mcpServers: [], skills: [], osPlatform: 'darwin' },
          }),
        )
        .returning()
        .get();

      createProvider(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          createdBy: s.user.id,
          body: {
            providerId: 'opencode-go',
            label: 'OpenCode Go',
            baseUrl: 'https://opencode.ai/inference/go/openai/v1',
            api: 'openai-completions',
            apiKey: 'sk-opencode-test',
            models: [{ id: 'iceman-contributor-free', name: 'Iceman Contributor Free' }],
          },
        },
      );

      s.db
        .update(teamTable)
        .set({ defaultMachineId: macDefault.id })
        .where(eq(teamTable.id, s.team.id))
        .run();
      seedRoute(s, 'session', {
        provider: 'opencode-go',
        modelId: 'iceman-contributor-free',
        machineId: offlineLinux.id,
        requiredCapabilities: { os: 'linux' },
      });
      const macDefaultRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`);
      const macDefaultSettings = (await macDefaultRes.json()) as TeamRoutingSettings;
      expect(macDefaultSettings.ruleIssues).toEqual([]);

      seedRoute(s, 'session', {
        provider: 'opencode-go',
        modelId: 'iceman-contributor-free',
        machineId: retiredMini.id,
        requiredCapabilities: { os: 'linux' },
      });
      const linuxCapRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`);
      const linuxCapSettings = (await linuxCapRes.json()) as TeamRoutingSettings;
      const linuxIssue = linuxCapSettings.ruleIssues?.find((i) => i.use === 'session');
      expect(linuxIssue).toMatchObject({
        use: 'session',
        reason: 'machine-unusable',
        machineId: retiredMini.id,
        suggested: {
          provider: 'opencode-go',
          modelId: 'iceman-contributor-free',
          machineId: null,
        },
      });
      expect(linuxIssue?.suggested).not.toHaveProperty('requiredCapabilities');

      s.db
        .update(teamTable)
        .set({ defaultMachineId: onlineLinux.id })
        .where(eq(teamTable.id, s.team.id))
        .run();
      seedRoute(s, 'session', {
        provider: 'opencode-go',
        modelId: 'iceman-contributor-free',
        machineId: offlineLinux.id,
        requiredCapabilities: { os: 'linux' },
      });
      const linuxDefaultRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`);
      const linuxDefaultSettings = (await linuxDefaultRes.json()) as TeamRoutingSettings;
      const linuxDefaultIssue = linuxDefaultSettings.ruleIssues?.find((i) => i.use === 'session');
      expect(linuxDefaultIssue).toMatchObject({
        use: 'session',
        reason: 'machine-unusable',
        machineId: offlineLinux.id,
        suggested: {
          provider: 'opencode-go',
          modelId: 'iceman-contributor-free',
          machineId: null,
        },
      });
      expect(linuxDefaultIssue?.suggested).not.toHaveProperty('requiredCapabilities');

      seedRoute(s, 'session', {
        provider: 'opencode-go',
        modelId: 'iceman-contributor-free',
        machineId: offlineLinux.id,
        requiredCapabilities: { os: 'windows' },
      });
      const winRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`);
      const winSettings = (await winRes.json()) as TeamRoutingSettings;
      expect(winSettings.ruleIssues?.find((i) => i.use === 'session')).toMatchObject({
        use: 'session',
        reason: 'machine-unusable',
        machineId: offlineLinux.id,
        suggested: {
          provider: 'opencode-go',
          modelId: 'iceman-contributor-free',
          machineId: null,
          requiredCapabilities: null,
        },
      });
    } finally {
      s.dispose();
    }
  });
});
