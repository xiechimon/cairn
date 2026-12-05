import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { HcClient, type HcEventNotification } from '../src/services/hc-client.js';
import { hcServiceOf } from '../src/services/hc-terminal-socket.js';
import { bootServer } from './helpers.js';

function resolveLocalHc(): string | null {
  const candidate = join(homedir(), '.local', 'bin', 'hc');
  return existsSync(candidate) ? candidate : null;
}

const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const close = activeClosers.pop();
    if (close) await close().catch(() => {});
  }
});

describe('hc events.subscribe OSC 7501, OSC 7577 keep, machine.exec, file.read, and task bindings', () => {
  test('subscribes to live OSC 7501 status transitions and defaults keep=true for OSC 7577', async () => {
    const realHc = resolveLocalHc();
    if (!realHc) return;
    const client = new HcClient({ binPath: realHc });
    const termName = `cairn-ev-${Date.now().toString(36)}`;
    const events: HcEventNotification[] = [];

    const sub = await client.subscribeEvents(
      { labels: { cairn_test_run: termName } },
      {
        onEvent: (ev) => {
          events.push(ev);
        },
      },
    );
    activeClosers.push(() => sub.close());

    const msgB64 = Buffer.from('choose plan').toString('base64');
    const spawned = await client.spawnTerminal({
      name: termName,
      cwd: '/tmp',
      labels: { cairn_test_run: termName },
      argv: [
        'sh',
        '-c',
        `printf '\\033]7501;state=blocked:kind=question:msg=${msgB64}\\007'; sleep 0.25; printf '\\033]7501;state=working\\007'; sleep 0.25`,
      ],
    });
    activeClosers.push(() => client.killTerminal(termName));

    expect(spawned.keep).toBe(true);
    expect(spawned.address).toBeTruthy();

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const states = events
        .filter((e) => e.type === 'status' && e.status)
        .map((e) => e.status?.state);
      if (states.includes('blocked') && states.includes('working')) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const blockedEv = events.find((e) => e.type === 'status' && e.status?.state === 'blocked');
    const workingEv = events.find((e) => e.type === 'status' && e.status?.state === 'working');
    expect(blockedEv?.status).toMatchObject({
      state: 'blocked',
      kind: 'question',
      msg: 'choose plan',
    });
    expect(workingEv?.status?.state).toBe('working');

    await sub.close();
  }, 10_000);

  test('executes machine.exec and file.read cleanly over hc connect', async () => {
    const realHc = resolveLocalHc();
    if (!realHc) return;
    const client = new HcClient({ binPath: realHc });

    const execRes = await client.execCommand({
      argv: ['echo', 'CAIRN_EXEC_OK'],
      cwd: '/tmp',
    });
    expect(execRes.code).toBe(0);
    expect(execRes.timedOut).toBe(false);
    expect(execRes.stdout.trim()).toBe('CAIRN_EXEC_OK');

    const dir = makeTestTempDir('hc-file-read-');
    const targetFile = join(dir, 'sample.txt');
    writeFileSync(targetFile, 'line one\nline two\nline three\n', 'utf8');

    const readRes = await client.readFile({
      path: targetFile,
      offset: 2,
      limit: 2,
    });
    expect(readRes.lines).toBe(3);
    expect(readRes.first).toBe(2);
    expect(readRes.last).toBe(3);
    expect(readRes.text).toBe('line two\nline three\n');
  });

  test('binds taskId to spawned hc terminal, updates binding on OSC events & reports, and returns null when unbound', async () => {
    const s = bootServer();
    const realHc = resolveLocalHc();
    if (realHc) {
      s.ctx.hcClient = new HcClient({ binPath: realHc });
    }
    const svc = hcServiceOf(s.ctx);

    const unboundRes = await s.app.request(`/api/teams/${s.team.id}/hc/tasks/missing-todo`);
    expect(unboundRes.status).toBe(200);
    expect(await unboundRes.json()).toEqual({ binding: null });

    if (realHc) {
      const termName = `cairn-bind-${Date.now().toString(36)}`;
      const spawnRes = await s.app.request(`/api/teams/${s.team.id}/hc/terminals`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: termName,
          cwd: '/tmp',
          taskId: 'todo-99',
          harness: { kind: 'claude' },
          command: ['sh', '-c', 'sleep 2'],
        }),
      });
      activeClosers.push(() => svc.client.killTerminal(termName));
      expect(spawnRes.status).toBe(201);

      const getRes = await s.app.request(`/api/teams/${s.team.id}/hc/tasks/todo-99`);
      expect(getRes.status).toBe(200);
      const body = (await getRes.json()) as {
        binding: {
          taskId: string;
          terminalTarget: string;
          harness: string | null;
          oscStatus: { state: string } | null;
        } | null;
      };
      expect(body.binding?.taskId).toBe('todo-99');
      expect(body.binding?.harness).toBe('claude');
      expect(body.binding?.terminalTarget).toBeTruthy();

      svc.applyTerminalEvent({
        teamId: s.team.id,
        event: {
          type: 'status',
          terminal: body.binding?.terminalTarget,
          status: { state: 'blocked', kind: 'permission', msg: 'run tests' },
          raw: {},
        },
      });
    } else {
      svc.bindTaskTerminal({
        teamId: s.team.id,
        taskId: 'todo-99',
        terminalTarget: 't99',
        machine: null,
        harness: 'claude',
      });
      svc.applyTerminalEvent({
        teamId: s.team.id,
        event: {
          type: 'status',
          terminal: 't99',
          status: { state: 'blocked', kind: 'permission', msg: 'run tests' },
          raw: {},
        },
      });
    }

    const token = svc.mintReportToken({
      teamId: s.team.id,
      taskId: 'todo-99',
      terminalTarget: 't99',
    });
    const reportRes = await s.app.request('/api/hc/report', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        taskId: 'todo-99',
        status: 'done',
        summary: 'Implemented Slice 2A bindings',
      }),
    });
    expect(reportRes.status).toBe(200);

    const listRes = await s.app.request(`/api/teams/${s.team.id}/hc/tasks`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      bindings: Array<{
        taskId: string;
        oscStatus: { state: string } | null;
        latestReport: { status: string; summary: string } | null;
      }>;
    };
    const match = listBody.bindings.find((b) => b.taskId === 'todo-99');
    expect(match?.oscStatus?.state).toBe('blocked');
    expect(match?.latestReport?.status).toBe('done');
  });
});
