import { afterEach, describe, expect, test } from 'vitest';
import { project as projectTable, todo as todoTable } from '../src/db/schema.js';
import { HcClient, HcService, type HcTerminalInfo } from '../src/services/hc-client.js';
import { buildHcTrajectory } from '../src/services/hc-trajectory.js';
import { bootServer, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function terminal(input: Partial<HcTerminalInfo> & { address: string }): HcTerminalInfo {
  return {
    address: input.address,
    name: input.name,
    agent: input.agent,
    cwd: input.cwd,
    state: input.state,
    status: input.status,
    turn: input.turn,
    labels: input.labels,
  };
}

describe('buildHcTrajectory', () => {
  test('orders live first, enriches titles, parses machine and osc, computes duration', () => {
    const s = bootServer();
    servers.push(s);
    s.db.insert(projectTable).values({ id: 'proj', name: 'hc', teamId: s.team.id }).run();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-a',
        teamId: s.team.id,
        projectId: 'proj',
        title: 'Fix the login redirect',
        phase: 'building',
        phaseAt: 1_000,
        seqNum: 3,
      })
      .run();
    const svc = new HcService({ client: new HcClient({ binPath: '/nonexistent/hc' }) });
    svc.bindTaskTerminal({
      teamId: s.team.id,
      taskId: 'todo-a',
      terminalTarget: 'ians-mac-mini.local/t6',
      machine: 'ians-mac-mini.local',
      harness: 'claude',
    });
    const now = 60_000;
    const entries = buildHcTrajectory({
      db: s.db,
      teamId: s.team.id,
      now,
      terminals: [
        terminal({
          address: 'other-machine/t9',
          state: 'live',
          labels: { cairn_team_id: 'other-team' },
        }),
        terminal({
          address: 'ians-mac-mini.local/t7',
          state: 'finished',
          status: { state: 'done' },
          labels: { cairn_team_id: s.team.id },
        }),
        terminal({
          address: 'ians-mac-mini.local/t6',
          state: 'live',
          status: { state: 'blocked', msg: 'waiting on owner' },
          turn: 4,
          labels: { cairn_team_id: s.team.id, cairn_profile: 'work' },
        }),
        terminal({
          address: 't2',
          state: 'live',
          labels: { cairn_team_id: s.team.id },
        }),
      ],
      bindings: svc.listTaskBindings(s.team.id),
    });
    expect(entries).toHaveLength(3);
    const local = entries.find((e) => e.terminalTarget === 't2');
    expect(local?.machine).toBe('local');
    expect(local?.state).toBe('live');
    expect(entries.slice(0, 2).every((e) => e.state === 'live')).toBe(true);
    const bound = entries.find((e) => e.terminalTarget === 'ians-mac-mini.local/t6');
    expect(bound?.taskTitle).toBe('Fix the login redirect');
    expect(bound?.machine).toBe('ians-mac-mini.local');
    expect(bound?.harness).toBe('claude');
    expect(bound?.profileId).toBe('work');
    expect(bound?.oscState).toBe('blocked');
    expect(bound?.oscMessage).toBe('waiting on owner');
    expect(bound?.turn).toBe(4);
    expect(bound?.state).toBe('live');
    expect(bound?.durationMs).not.toBeNull();
    const finished = entries.at(-1);
    expect(finished?.terminalTarget).toBe('ians-mac-mini.local/t7');
    expect(finished?.state).toBe('finished');
    expect(finished?.oscState).toBe('done');
    expect(entries.some((e) => e.terminalTarget === 'other-machine/t9')).toBe(false);
  });

  test('honours explicit finishedAt timestamps on the terminal record', () => {
    const s = bootServer();
    servers.push(s);
    const entries = buildHcTrajectory({
      db: s.db,
      teamId: s.team.id,
      now: 100_000,
      terminals: [
        {
          address: 'tw-dev/t1',
          state: 'finished',
          labels: { cairn_team_id: s.team.id },
          startedAt: 10_000,
          finishedAt: 40_000,
        } as HcTerminalInfo,
      ],
      bindings: [],
    });
    expect(entries[0]?.startedAt).toBe(10_000);
    expect(entries[0]?.finishedAt).toBe(40_000);
    expect(entries[0]?.durationMs).toBe(30_000);
    expect(entries[0]?.machine).toBe('tw-dev');
  });
});

describe('GET /hc/trajectory', () => {
  test('returns entries built from live terminals and bindings', async () => {
    const s = bootServer();
    servers.push(s);
    const client = new HcClient({ binPath: '/nonexistent/hc' });
    client.listTerminals = async (includeFinished: boolean) => {
      expect(includeFinished).toBe(true);
      return [
        terminal({
          address: 'ians-mac-mini.local/t6',
          state: 'live',
          status: { state: 'blocked', msg: 'need input' },
          labels: { cairn_team_id: s.team.id },
        }),
      ];
    };
    s.ctx.hcClient = client;
    const svc = new HcService({ client });
    svc.bindTaskTerminal({
      teamId: s.team.id,
      taskId: 'todo-x',
      terminalTarget: 'ians-mac-mini.local/t6',
      machine: 'ians-mac-mini.local',
      harness: 'devin',
    });
    s.ctx.hcService = svc;
    const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/hc/trajectory`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      entries: {
        terminalTarget: string;
        machine: string;
        taskId: string | null;
        harness: string | null;
        state: string;
        oscState: string | null;
      }[];
    };
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]?.taskId).toBe('todo-x');
    expect(body.entries[0]?.harness).toBe('devin');
    expect(body.entries[0]?.machine).toBe('ians-mac-mini.local');
    expect(body.entries[0]?.state).toBe('live');
    expect(body.entries[0]?.oscState).toBe('blocked');
  });
});
