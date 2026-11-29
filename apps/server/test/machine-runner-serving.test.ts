import { hostname } from 'node:os';
import type { MachineStreamEvent } from '@cairn/shared';
import { machineEnrollResponseSchema } from '@cairn/shared';
import type { Hono } from 'hono';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { createApiKey } from '../src/services/api-keys.js';
import { bootServer, type TestServer } from './helpers.js';

const RUNNER_SERVING = 'runner-already-serving';

const servers: TestServer[] = [];
const streams: { abort: () => void }[] = [];
afterEach(() => {
  for (const stream of streams.splice(0)) stream.abort();
  for (const server of servers.splice(0)) server.dispose();
});

function boot(): TestServer {
  const server = bootServer();
  servers.push(server);
  return server;
}

function call(
  app: Hono,
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown; peer?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(
      path,
      {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      },
      opts.peer === undefined ? undefined : { incoming: { socket: { remoteAddress: opts.peer } } },
    ),
  );
}

function issueKey(server: TestServer): string {
  return createApiKey(server, {
    teamId: server.team.id,
    name: 'runner-serving',
    gitAccess: false,
    mcpAccess: false,
    machineAccess: true,
    toolGrants: { read: [], write: [] },
  }).plaintext;
}

async function enrollWithKey(server: TestServer, key: string, name: string) {
  const res = await call(server.app, 'POST', '/api/machine/enroll', {
    cred: key,
    body: readyMachine({ teamId: server.team.id, name, cliVersion: '0.1.0' }),
  });
  expect(res.status).toBe(200);
  return machineEnrollResponseSchema.parse(await res.json());
}

async function enrollThroughOwner(
  server: TestServer,
  name: string,
): Promise<{ status: number; body: { error?: string; code?: string; machine?: unknown } }> {
  const start = await call(server.app, 'POST', '/api/machine/enroll/start', {
    body: { name },
    peer: '127.0.0.1',
  });
  expect(start.status).toBe(200);
  const { enrollId } = (await start.json()) as { enrollId: string };
  const confirmed = await call(server.app, 'POST', '/api/machine/enroll/confirm', {
    body: { enrollId },
    peer: '127.0.0.1',
  });
  return { status: confirmed.status, body: (await confirmed.json()) as never };
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

async function openStream(server: TestServer, token: string) {
  const ctrl = new AbortController();
  const res = await server.app.request('/api/machine/stream', {
    headers: { authorization: `Bearer ${token}` },
    signal: ctrl.signal,
  });
  expect(res.status).toBe(200);
  const events: MachineStreamEvent[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += decoder.decode(value, { stream: true });
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          for (const line of buf.slice(0, idx).split('\n')) {
            if (line.startsWith('data:')) events.push(JSON.parse(line.slice(5).trim()));
          }
          buf = buf.slice(idx + 2);
          idx = buf.indexOf('\n\n');
        }
      }
    } catch {}
  })();
  await waitFor(() => events.some((event) => event.type === 'hello'));
  const handle = {
    events,
    abort: () => {
      ctrl.abort();
      void reader.cancel().catch(() => {});
    },
  };
  streams.push(handle);
  return handle;
}

async function me(server: TestServer, token: string) {
  const res = await call(server.app, 'GET', '/api/machine/me', { cred: token });
  return { status: res.status, body: (await res.json()) as { id?: string; online?: boolean } };
}

describe('enrollment never rotates a token a live runner holds', () => {
  test('an API-key enrollment for a streaming Runner is refused and leaves it online with its token', async () => {
    const server = boot();
    const key = issueKey(server);
    const enrolled = await enrollWithKey(server, key, 'runner-box');
    const stream = await openStream(server, enrolled.token);

    const refused = await call(server.app, 'POST', '/api/machine/enroll', {
      cred: key,
      body: readyMachine({ teamId: server.team.id, name: 'runner-box', cliVersion: '0.1.0' }),
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: RUNNER_SERVING });
    expect(stream.events.some((event) => event.type === 'shutdown')).toBe(false);

    const after = await me(server, enrolled.token);
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({ id: enrolled.machineId, online: true });
  });

  test('an owner re-pair for a streaming local Runner is refused and keeps it serving', async () => {
    const server = boot();
    const first = await enrollThroughOwner(server, hostname());
    expect(first.status).toBe(200);
    const machine = first.body.machine as { machineId: string; token: string };
    const stream = await openStream(server, machine.token);

    const again = await enrollThroughOwner(server, hostname());
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: RUNNER_SERVING });
    expect(stream.events.some((event) => event.type === 'shutdown')).toBe(false);

    const after = await me(server, machine.token);
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({ id: machine.machineId, online: true });
  });

  test('without a live stream enrollment still rotates the row token', async () => {
    const server = boot();
    const key = issueKey(server);
    const first = await enrollWithKey(server, key, 'runner-box');
    const stream = await openStream(server, first.token);
    stream.abort();
    await waitFor(() => server.machineHub.connectionId(first.machineId) === undefined);

    const second = await enrollWithKey(server, key, 'runner-box');
    expect(second.machineId).toBe(first.machineId);
    expect(second.token).not.toBe(first.token);
    expect((await me(server, first.token)).status).toBe(401);
    expect((await me(server, second.token)).status).toBe(200);
  });
});
