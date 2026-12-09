import { chiefIdFormat } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  computerCall as computerCallTable,
  computer as computerTable,
  machine as machineTable,
  team as teamTable,
  user as userTable,
} from '../src/db/schema.js';
import { bootServer, type TestServer } from './helpers.js';

let server: TestServer | null = null;
afterEach(() => {
  server?.dispose();
  server = null;
});

function req(app: TestServer['app'], method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { authorization: 'Bearer computer-feed-owner', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function boot(): TestServer {
  server = bootServer({ authToken: 'computer-feed-owner' });
  return server;
}

function addMachine(s: TestServer, teamId: string, id: string, online = true) {
  s.db
    .insert(machineTable)
    .values({
      id,
      teamId,
      name: `name-${id}`,
      online,
      lastSeenAt: 1,
      capabilities: { mcpServers: [], skills: [] },
    })
    .run();
}

function addComputer(
  s: TestServer,
  teamId: string,
  id: string,
  machineId: string,
  userId = s.user.id,
) {
  const chiefId = chiefIdFormat(userId, teamId);
  s.db.insert(userTable).values({ id: userId, displayName: 'Owner' }).onConflictDoNothing().run();
  s.db
    .insert(chiefTable)
    .values({ id: chiefId, userId, teamId, createdAt: 1 })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThreadTable)
    .values({
      id: `chief-thread-${id}`,
      chiefId,
      userId,
      teamId,
      title: id,
      sessionId: '',
      sessionOpenedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  s.db
    .insert(computerTable)
    .values({
      id,
      teamId,
      scopeKey: `chief:${chiefId}`,
      machineId,
      providerRef: `ref-${id}`,
      state: 'running',
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

function addCall(
  s: TestServer,
  teamId: string,
  computerId: string,
  machineId: string,
  n: number,
  patch: Partial<typeof computerCallTable.$inferInsert> = {},
) {
  s.db
    .insert(computerCallTable)
    .values({
      id: n.toString(16).padStart(64, '0'),
      teamId,
      stepId: `step-${computerId}`,
      toolCallId: `tc-${n}`,
      machineId,
      computerId,
      tool: 'shell',
      replaySafe: false,
      params: { command: `echo ${n}` },
      state: 'done',
      outputTail: `out ${n}`,
      exitCode: 0,
      deadlineAt: 100,
      createdAt: n,
      startedAt: n,
      finishedAt: n + 1,
      ...patch,
    })
    .run();
}

describe('computer feed routes', () => {
  test('lists the current user private computer with machine name, state and control holder', async () => {
    const s = boot();
    addMachine(s, s.team.id, 'm1', false);
    addComputer(s, s.team.id, 'c1', 'm1');
    const res = await req(s.app, 'GET', '/api/computers');
    expect(await res.json()).toEqual({
      computers: [
        {
          id: 'c1',
          kind: 'orb',
          scopeKey: `chief:${chiefIdFormat(s.user.id, s.team.id)}`,
          state: 'running',
          controlHolder: 'none',
          handoffReason: null,
          machine: { id: 'm1', name: 'name-m1', online: false },
          activity: null,
        },
      ],
    });
  });

  test('an online computer machine lists a stopped Coordinator computer before any computer call', async () => {
    const s = boot();
    addMachine(s, s.team.id, 'plain');
    s.db
      .insert(machineTable)
      .values({
        id: 'mac',
        teamId: s.team.id,
        name: 'name-mac',
        online: true,
        lastSeenAt: 2,
        capabilities: { mcpServers: [], skills: [], computer: true, computerKind: 'host' },
      })
      .run();
    const first = (await (await req(s.app, 'GET', '/api/computers')).json()) as {
      computers: { id: string; scopeKey: string; state: string; machine: { id: string } }[];
    };
    expect(first.computers).toHaveLength(2);
    expect(first.computers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scopeKey: `chief:${chiefIdFormat(s.user.id, s.team.id)}`,
          state: 'stopped',
          machine: expect.objectContaining({ id: 'mac' }),
        }),
        expect.objectContaining({
          kind: 'machine',
          scopeKey: 'machine:mac',
          state: 'stopped',
          machine: expect.objectContaining({ id: 'mac' }),
        }),
      ]),
    );
    const again = (await (await req(s.app, 'GET', '/api/computers')).json()) as {
      computers: { id: string }[];
    };
    expect(again.computers.map((row) => row.id)).toEqual(first.computers.map((row) => row.id));
  });

  test('every machine that reports a computer gets its own stable screen computer', async () => {
    const s = boot();
    addMachine(s, s.team.id, 'plain');
    for (const row of [
      { id: 'mac', online: true, lastSeenAt: 4 },
      { id: 'linux', online: false, lastSeenAt: 3 },
    ]) {
      s.db
        .insert(machineTable)
        .values({
          id: row.id,
          teamId: s.team.id,
          name: `name-${row.id}`,
          online: row.online,
          lastSeenAt: row.lastSeenAt,
          capabilities: { mcpServers: [], skills: [], computer: true },
        })
        .run();
    }
    const first = (await (await req(s.app, 'GET', '/api/computers')).json()) as {
      computers: {
        id: string;
        kind: string;
        scopeKey: string;
        machine: { id: string; online: boolean };
      }[];
    };
    const machineRows = first.computers.filter((row) => row.scopeKey.startsWith('machine:'));
    expect(machineRows).toHaveLength(2);
    expect(machineRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'machine',
          scopeKey: 'machine:mac',
          machine: expect.objectContaining({ id: 'mac', online: true }),
        }),
        expect.objectContaining({
          kind: 'machine',
          scopeKey: 'machine:linux',
          machine: expect.objectContaining({ id: 'linux', online: false }),
        }),
      ]),
    );
    const again = (await (await req(s.app, 'GET', '/api/computers')).json()) as {
      computers: { id: string; scopeKey: string }[];
    };
    expect(
      again.computers.filter((row) => row.scopeKey.startsWith('machine:')).map((row) => row.id),
    ).toEqual(machineRows.map((row) => row.id));
  });

  test('no Coordinator computer appears without an online computer machine, but the offline machine keeps its screen record', async () => {
    const s = boot();
    s.db
      .insert(machineTable)
      .values({
        id: 'offline',
        teamId: s.team.id,
        name: 'offline',
        online: false,
        lastSeenAt: 3,
        capabilities: { mcpServers: [], skills: [], computer: true },
      })
      .run();
    const body = (await (await req(s.app, 'GET', '/api/computers')).json()) as {
      computers: { kind: string; scopeKey: string; machine: { id: string; online: boolean } }[];
    };
    expect(body.computers).toEqual([
      expect.objectContaining({
        kind: 'machine',
        scopeKey: 'machine:offline',
        machine: expect.objectContaining({ id: 'offline', online: false }),
      }),
    ]);
  });

  test('a pending login handoff is listed so the panel can ask the owner to log in', async () => {
    const s = boot();
    addMachine(s, s.team.id, 'm1', false);
    addComputer(s, s.team.id, 'c1', 'm1');
    s.db
      .update(computerTable)
      .set({ handoffReason: 'login', handoffStepId: 'step-a', handoffRequestedAt: 1 })
      .run();
    const res = await req(s.app, 'GET', '/api/computers');
    const body = (await res.json()) as { computers: { handoffReason: string | null }[] };
    expect(body.computers[0]?.handoffReason).toBe('login');
  });

  test('another team computer is never listed', async () => {
    const s = boot();
    s.db
      .insert(teamTable)
      .values({
        id: 'other-team',
        name: 'other',
        createdAt: 1,
        plan: 'free',
        avatarStyle: 'notionist',
      })
      .run();
    addMachine(s, 'other-team', 'm-other');
    addComputer(s, 'other-team', 'c-other', 'm-other');
    addCall(s, 'other-team', 'c-other', 'm-other', 1);
    addMachine(s, s.team.id, 'm1');
    addComputer(s, s.team.id, 'c1', 'm1');
    addCall(s, s.team.id, 'c1', 'm1', 2);
    addCall(s, 'other-team', 'c1', 'm-other', 3);

    const list = (await (await req(s.app, 'GET', '/api/computers')).json()) as {
      computers: { id: string }[];
    };
    expect(list.computers.map((c) => c.id)).toEqual(['c1']);
  });

  test('another user agent acting on a shared machine is not shown to this user', async () => {
    const s = boot();
    addMachine(s, s.team.id, 'm1');
    addComputer(s, s.team.id, 'c-other', 'm1', 'someone-else');
    addCall(s, s.team.id, 'c-other', 'm1', 1, {
      tool: 'browser_snapshot',
      params: {},
      state: 'running',
      createdAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: null,
    });
    const body = (await (await req(s.app, 'GET', '/api/computers/steps')).json()) as {
      steps: unknown[];
    };
    expect(body.steps).toEqual([]);
  });
});
