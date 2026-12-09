import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chiefDigestThreadId, chiefMemoryThreadId, connectorToolName } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  mcpConnector as mcpConnectorTable,
  project as projectTable,
  user as userTable,
} from '../src/db/schema.js';
import {
  buildCoordinatorDiagnostics,
  type CoordinatorDiagnostics,
  resolveCoordinatorRemoteTools,
} from '../src/services/coordinator-diagnostics.js';
import { readServerVersionInfo } from '../src/services/server-version.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

let server: TestServer | null = null;
const tempDirs: string[] = [];

afterEach(() => {
  server?.dispose();
  server = null;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) releaseTestTempDir(dir);
  }
});

function makeTempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function insertMainChief(
  s: TestServer,
  opts: {
    chiefId?: string;
    threadId?: string;
    userId?: string;
    projectId?: string | null;
    updatedAt?: number;
    archivedAt?: number | null;
  } = {},
): string {
  const chiefId = opts.chiefId ?? `chief-${s.user.id}-${s.team.id}`;
  const threadId = opts.threadId ?? 'chief-thread-main';
  const userId = opts.userId ?? s.user.id;
  const now = opts.updatedAt ?? 1_000;
  const existingChief = s.db.select().from(chiefTable).where(eq(chiefTable.id, chiefId)).get();
  if (existingChief === undefined) {
    s.db
      .insert(chiefTable)
      .values({ id: chiefId, userId, teamId: s.team.id, createdAt: now })
      .run();
  }
  s.db
    .insert(chiefThreadTable)
    .values({
      id: threadId,
      chiefId,
      userId,
      teamId: s.team.id,
      projectId: opts.projectId ?? null,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
      archivedAt: opts.archivedAt ?? null,
    })
    .run();
  return threadId;
}

function connectMachine(s: TestServer, machineId: string): () => void {
  return s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
}

describe('coordinator diagnostics and shared tool resolution', () => {
  test('reports healthy core tools, deploy metadata, normalized machine capabilities, and connected local Mac readiness over HTTP', async () => {
    const dir = makeTempDir('diag-deploy-');
    const deployRecordPath = join(dir, 'deploy.json');
    const deployRecord = {
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
      previous: '0123456789abcdef0123456789abcdef01234567',
      result: 'ok' as const,
      failed: '',
      snapshot: 'snap-diag',
      at: '2026-11-27T10:00:00Z',
      host: 'macmini',
    };
    writeFileSync(deployRecordPath, JSON.stringify(deployRecord));

    const s = bootServer({ deployRecordPath });
    server = s;
    const threadId = insertMainChief(s);
    const macId = insertMachine(s, {
      name: 'owners-mac',
      capabilities: {
        mcpServers: ['filesystem'],
        skills: ['verify'],
        ownComputer: true,
        ownComputerShell: true,
        computer: true,
        hostPermissions: {
          accessibility: 'granted',
          automation: 'granted',
          screenRecording: 'granted',
        },
      },
    });
    s.db
      .update(machineTable)
      .set({ kind: 'local', online: true, latestCliVersion: '0.5.0' })
      .where(eq(machineTable.id, macId))
      .run();
    const release = connectMachine(s, macId);
    const retiredId = insertMachine(s, { name: 'retired-mac' });
    s.db.update(machineTable).set({ retiredAt: 500 }).where(eq(machineTable.id, retiredId)).run();

    s.db
      .insert(mcpConnectorTable)
      .values({
        id: 'conn-1',
        teamId: s.team.id,
        slug: 'linear',
        label: 'Linear',
        transport: 'http',
        url: 'https://mcp.example.com/linear',
        headerNames: [],
        authKind: 'none',
        status: 'connected',
        toolCount: 1,
        toolsJson: [
          { name: 'list_issues', description: 'List issues', inputSchema: { type: 'object' } },
        ],
        createdAt: 100,
        updatedAt: 100,
      })
      .run();

    try {
      const res = await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as CoordinatorDiagnostics;
      expect(body.deploy).toEqual(deployRecord);
      expect(body.serverVersion).toEqual(readServerVersionInfo({ deployRecordPath }));
      expect(body.threadId).toBe(threadId);
      // create_todo was retired under OAR vNext and replaced by dispatch_task;
      // the diagnostics snapshot tracks dispatch_task as a core tool instead.
      expect(body.coordinator.offeredTools).toContain('dispatch_task');
      expect(body.coordinator.offeredTools).not.toContain('create_todo');
      expect(body.coordinator.missingCoreTools).not.toContain('create_todo');
      expect(body.coordinator.missingCoreTools).not.toContain('dispatch_task');
      expect(body.coordinator.coreToolsPresent).toBe(true);
      expect(body.coordinator.ownComputerReady).toBe(false);
      expect(body.coordinator.ownComputerReason).toBeNull();
      expect(body.coordinator.groups).toEqual({
        router: true,
        desktop: false,
        ownComputer: false,
        agentBrowser: false,
        connectorToolCount: 1,
      });
      expect(body.coordinator.offeredToolCount).toBe(body.coordinator.offeredTools.length);
      expect(body.coordinator.offeredTools).toEqual([...body.coordinator.offeredTools].sort());
      expect(body.coordinator.offeredTools).toContain(connectorToolName('linear', 'list_issues'));
      expect(body.machines).toHaveLength(1);
      expect(body.machines[0]).toEqual({
        id: macId,
        name: 'owners-mac',
        kind: 'local',
        online: true,
        hubConnected: true,
        latestCliVersion: '0.5.0',
        capabilities: {
          ownComputer: true,
          ownComputerShell: true,
          computer: true,
          mcpServers: ['filesystem'],
          skills: ['verify'],
        },
      });
    } finally {
      release();
    }
  });

  test('does not hydrate uncached connected HTTP connectors in diagnostics snapshot', () => {
    const s = bootServer();
    server = s;
    insertMainChief(s);
    s.db
      .insert(mcpConnectorTable)
      .values({
        id: 'conn-null',
        teamId: s.team.id,
        slug: 'notion',
        label: 'Notion',
        transport: 'http',
        url: 'https://mcp.example.com/notion',
        headerNames: [],
        authKind: 'none',
        status: 'connected',
        toolCount: null,
        toolsJson: null,
        createdAt: 100,
        updatedAt: 100,
      })
      .run();

    const diag = buildCoordinatorDiagnostics(
      { db: s.db, machineHub: s.machineHub, user: s.user },
      s.team.id,
    );
    expect(diag.coordinator.groups.connectorToolCount).toBe(0);
    expect(
      diag.coordinator.offeredTools.some((name) =>
        name.startsWith(connectorToolName('notion', '')),
      ),
    ).toBe(false);
  });

  test('reports coreToolsPresent false and lists missingCoreTools when router tools are omitted', () => {
    const s = bootServer();
    server = s;
    const threadId = insertMainChief(s);

    const diag = buildCoordinatorDiagnostics(
      { db: s.db, machineHub: s.machineHub, user: s.user },
      s.team.id,
      threadId,
      { routerTools: false },
    );
    expect(diag.coordinator.coreToolsPresent).toBe(false);
    for (const name of ['message_thread', 'needs_you', 'open_thread', 'threads']) {
      expect(diag.coordinator.missingCoreTools).toContain(name);
    }
    expect(diag.coordinator.groups.router).toBe(false);
  });

  test('surfaces ownComputerReady false and OWN_COMPUTER_NO_MAC after local Mac disconnects', async () => {
    const s = bootServer();
    server = s;
    insertMainChief(s);
    const macId = insertMachine(s, {
      name: 'owners-mac',
      capabilities: {
        mcpServers: [],
        skills: [],
        ownComputer: true,
        ownComputerShell: true,
        hostPermissions: {
          accessibility: 'granted',
          automation: 'granted',
          screenRecording: 'granted',
        },
      },
    });
    s.db
      .update(machineTable)
      .set({ kind: 'local', online: false })
      .where(eq(machineTable.id, macId))
      .run();

    const res = await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as CoordinatorDiagnostics;
    expect(body.coordinator.groups.ownComputer).toBe(false);
    expect(body.coordinator.ownComputerReady).toBe(false);
    expect(body.coordinator.ownComputerReason).toBeNull();
    expect(body.machines[0]?.hubConnected).toBe(false);
  });

  test('surfaces Accessibility refusal for GUI-only local Mac and ready state for shell-only local Mac', () => {
    const s = bootServer();
    server = s;
    const threadId = insertMainChief(s);
    const macId = insertMachine(s, {
      name: 'gui-mac',
      capabilities: {
        mcpServers: [],
        skills: [],
        ownComputer: true,
        hostPermissions: {
          accessibility: 'denied',
          automation: 'granted',
          screenRecording: 'granted',
        },
      },
    });
    s.db
      .update(machineTable)
      .set({ kind: 'local', online: true })
      .where(eq(machineTable.id, macId))
      .run();
    const release = connectMachine(s, macId);

    try {
      const deps = {
        ...s.svc,
        box: s.secretBox,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
      };
      const guiOnly = buildCoordinatorDiagnostics(deps, s.team.id, threadId);
      expect(guiOnly.coordinator.ownComputerReady).toBe(false);
      expect(guiOnly.coordinator.ownComputerReason).toBeNull();

      s.db
        .update(machineTable)
        .set({
          capabilities: {
            mcpServers: [],
            skills: [],
            ownComputerShell: true,
          },
        })
        .where(eq(machineTable.id, macId))
        .run();

      const shellOnly = buildCoordinatorDiagnostics(deps, s.team.id, threadId);
      expect(shellOnly.coordinator.ownComputerReady).toBe(false);
      expect(shellOnly.coordinator.ownComputerReason).toBeNull();
    } finally {
      release();
    }
  });

  test('evaluates browser takeover and agentBrowser flags', () => {
    const s = bootServer();
    server = s;
    const threadId = insertMainChief(s);
    const threadRow = s.db
      .select()
      .from(chiefThreadTable)
      .where(eq(chiefThreadTable.id, threadId))
      .get()!;

    const macId = insertMachine(s, {
      name: 'phone-and-browser-host',
      capabilities: {
        mcpServers: [],
        skills: [],
        screenHandoff: true,
      },
    });
    s.db
      .update(machineTable)
      .set({ kind: 'local', online: true })
      .where(eq(machineTable.id, macId))
      .run();
    const release = connectMachine(s, macId);

    try {
      const resolved = resolveCoordinatorRemoteTools(
        { db: s.db, machineHub: s.machineHub },
        { teamId: s.team.id, threadRow },
      );
      expect(resolved.groups.agentBrowser).toBe(false);
      const names = resolved.tools.map((t) => t.name);
      expect(names).toContain('request_takeover');
      expect(names.filter((name) => name.startsWith('browser_'))).toEqual([]);

      s.db
        .update(machineTable)
        .set({
          capabilities: {
            mcpServers: ['browsermcp'],
            skills: [],
          },
        })
        .where(eq(machineTable.id, macId))
        .run();

      const browserOnlyResolved = resolveCoordinatorRemoteTools(
        { db: s.db, machineHub: s.machineHub },
        { teamId: s.team.id, threadRow },
      );
      expect(browserOnlyResolved.groups.agentBrowser).toBe(false);

      s.db
        .update(machineTable)
        .set({
          capabilities: {
            mcpServers: ['browsermcp'],
            skills: [],
            agentBrowser: true,
          },
        })
        .where(eq(machineTable.id, macId))
        .run();

      const agentBrowserResolved = resolveCoordinatorRemoteTools(
        { db: s.db, machineHub: s.machineHub },
        { teamId: s.team.id, threadRow },
      );
      expect(agentBrowserResolved.groups.agentBrowser).toBe(true);
      const ownerNav = agentBrowserResolved.tools.find((t) => t.name === 'browser_navigate');
      const ownerNavProps = (ownerNav?.parameters as { properties?: Record<string, unknown> })
        ?.properties;
      expect(ownerNavProps).not.toHaveProperty('stealth');
      expect(agentBrowserResolved.tools.map((t) => t.name)).not.toContain('request_takeover');
    } finally {
      release();
    }
  });

  test('handles omitted threadId selection, null threadId fallback, non-owner thread, side threads, and unknown team/thread 404s', async () => {
    const s = bootServer();
    server = s;

    const noThreadRes = await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics`);
    expect(noThreadRes.status).toBe(200);
    const noThreadBody = (await noThreadRes.json()) as CoordinatorDiagnostics;
    expect(noThreadBody.threadId).toBeNull();
    expect(noThreadBody.coordinator.ownComputerReady).toBe(false);

    const projectId = 'proj-1';
    s.db.insert(projectTable).values({ id: projectId, name: 'P1', teamId: s.team.id }).run();
    s.db.insert(userTable).values({ id: 'user-other', displayName: 'Guest' }).run();
    const otherChiefId = `chief-user-other-${s.team.id}`;
    insertMainChief(s, {
      chiefId: otherChiefId,
      threadId: 'thread-other-user',
      userId: 'user-other',
      updatedAt: 9_000,
    });
    const ownerChiefId = `chief-${s.user.id}-${s.team.id}`;
    const ownerMainThreadId = insertMainChief(s, {
      chiefId: ownerChiefId,
      threadId: 'thread-owner-main',
      userId: s.user.id,
      updatedAt: 5_000,
    });
    insertMainChief(s, {
      chiefId: ownerChiefId,
      threadId: 'thread-owner-project',
      userId: s.user.id,
      projectId,
      updatedAt: 9_500,
    });
    const digestId = chiefDigestThreadId(ownerChiefId);
    const memoryId = chiefMemoryThreadId(ownerChiefId);
    insertMainChief(s, {
      chiefId: ownerChiefId,
      threadId: digestId,
      userId: s.user.id,
      updatedAt: 9_800,
    });
    insertMainChief(s, {
      chiefId: ownerChiefId,
      threadId: memoryId,
      userId: s.user.id,
      updatedAt: 9_900,
    });

    const macId = insertMachine(s, {
      name: 'owners-mac',
      capabilities: {
        mcpServers: [],
        skills: [],
        ownComputerShell: true,
      },
    });
    s.db
      .update(machineTable)
      .set({ kind: 'local', online: true })
      .where(eq(machineTable.id, macId))
      .run();
    const release = connectMachine(s, macId);

    try {
      const defaultRes = await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics`);
      expect(defaultRes.status).toBe(200);
      const defaultBody = (await defaultRes.json()) as CoordinatorDiagnostics;
      expect(defaultBody.threadId).toBe(ownerMainThreadId);
      expect(defaultBody.coordinator.ownComputerReady).toBe(false);

      const nonOwnerRes = await s.app.request(
        `/api/teams/${s.team.id}/chief/diagnostics?threadId=thread-other-user`,
      );
      expect(nonOwnerRes.status).toBe(200);
      const nonOwnerBody = (await nonOwnerRes.json()) as CoordinatorDiagnostics;
      expect(nonOwnerBody.threadId).toBe('thread-other-user');
      expect(nonOwnerBody.coordinator.ownComputerReady).toBe(false);
      expect(nonOwnerBody.coordinator.ownComputerReason).toBeNull();

      expect(
        (await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics?threadId=${memoryId}`))
          .status,
      ).toBe(404);
      expect(
        (await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics?threadId=${digestId}`))
          .status,
      ).toBe(404);
      expect(
        (await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics?threadId=missing-thread`))
          .status,
      ).toBe(404);
      expect((await s.app.request('/api/teams/unknown-team/chief/diagnostics')).status).toBe(404);
    } finally {
      release();
    }
  });

  test('returns null deploy and empty capabilities when deployRecordPath is absent and machine capabilities are null', async () => {
    const dir = makeTempDir('diag-missing-deploy-');
    const s = bootServer({ deployRecordPath: join(dir, 'missing.json') });
    server = s;
    const machineId = insertMachine(s, { name: 'null-caps' });
    s.db
      .update(machineTable)
      .set({ capabilities: null })
      .where(eq(machineTable.id, machineId))
      .run();

    const res = await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as CoordinatorDiagnostics;
    expect(body.deploy).toBeNull();
    expect(body.serverVersion.commit).toBeNull();
    expect(body.machines[0]?.capabilities).toEqual({
      ownComputer: false,
      ownComputerShell: false,
      computer: false,
      mcpServers: [],
      skills: [],
    });
  });
});
