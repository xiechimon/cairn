import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import WebSocket from 'ws';
import { HcClient } from '../src/services/hc-client.js';
import { attachHcTerminalSockets, hcServiceOf } from '../src/services/hc-terminal-socket.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer | undefined;
let httpServer: Server | undefined;
let stopSockets: (() => void) | undefined;
const openSockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of openSockets.splice(0)) {
    try {
      ws.close();
    } catch {}
  }
  stopSockets?.();
  stopSockets = undefined;
  if (httpServer) {
    await new Promise<void>((resolve) => httpServer?.close(() => resolve()));
    httpServer = undefined;
  }
  s = undefined;
});

function resolveLocalHc(): string | null {
  const candidate = join(homedir(), '.local', 'bin', 'hc');
  return existsSync(candidate) ? candidate : null;
}

describe('hc execution substrate routes, reports, and WS bridge', () => {
  test('reports clear unavailable status and 503 when hc binary is missing', async () => {
    s = bootServer();
    s.ctx.hcClient = new HcClient({ binPath: '/nonexistent/missing-hc-binary' });

    const statusRes = await s.app.request(`/api/teams/${s.team.id}/hc/status`);
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as { available: boolean; error?: string };
    expect(statusBody.available).toBe(false);
    expect(statusBody.error).toBeTruthy();

    const spawnRes = await s.app.request(`/api/teams/${s.team.id}/hc/terminals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'worker-45',
        cwd: '/tmp',
        harness: { kind: 'claude' },
      }),
    });
    expect(spawnRes.status).toBe(503);
    const errBody = (await spawnRes.json()) as { error: string; reason?: string };
    expect(errBody.reason).toBe('hc_unavailable');
  });

  test('verifies per-task signed report tokens on POST /api/hc/report', async () => {
    s = bootServer();
    const svc = hcServiceOf(s.ctx);
    const validToken = svc.mintReportToken({
      teamId: s.team.id,
      taskId: 'todo-45',
      terminalTarget: 'macbook/t4',
    });

    const missingAuth = await s.app.request('/api/hc/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 'todo-45', status: 'done', summary: 'ok' }),
    });
    expect(missingAuth.status).toBe(401);

    const tampered = await s.app.request('/api/hc/report', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${validToken}tampered`,
      },
      body: JSON.stringify({ taskId: 'todo-45', status: 'done', summary: 'ok' }),
    });
    expect(tampered.status).toBe(401);

    const expiredToken = svc.mintReportToken({
      teamId: s.team.id,
      taskId: 'todo-45',
      terminalTarget: 'macbook/t4',
      expiresAtMs: Date.now() - 1000,
    });
    const expiredRes = await s.app.request('/api/hc/report', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${expiredToken}`,
      },
      body: JSON.stringify({ taskId: 'todo-45', status: 'done', summary: 'ok' }),
    });
    expect(expiredRes.status).toBe(401);

    const validRes = await s.app.request('/api/hc/report', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${validToken}`,
      },
      body: JSON.stringify({
        taskId: 'todo-45',
        status: 'ask',
        summary: 'Need architecture choice between hc and herdr',
        question: {
          title: 'Choose execution layer',
          options: ['herdr-core (hc)', 'herdr'],
        },
      }),
    });
    expect(validRes.status).toBe(200);

    const listRes = await s.app.request(`/api/teams/${s.team.id}/hc/reports?taskId=todo-45`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      reports: Array<{ taskId: string; status: string; summary: string }>;
    };
    expect(listBody.reports).toHaveLength(1);
    expect(listBody.reports[0]).toMatchObject({
      taskId: 'todo-45',
      status: 'ask',
      summary: 'Need architecture choice between hc and herdr',
    });
  });

  test('enforces single-use WS tickets, streams live terminal, and tracks humanIntervened on close', async () => {
    const realHc = resolveLocalHc();
    const server = bootServer();
    s = server;
    if (realHc) {
      server.ctx.hcClient = new HcClient({ binPath: realHc });
    }
    const teamId = server.team.id;

    const badJsonRes = await server.app.request(`/api/teams/${teamId}/hc/terminals/t1/ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not valid json',
    });
    expect(badJsonRes.status).toBe(400);

    const closedEvents: Array<{ target: string; humanIntervened: boolean; tailOutput: string }> =
      [];
    httpServer = createServer();
    stopSockets = attachHcTerminalSockets(httpServer, server.ctx, {
      onSessionClosed: (ev) => {
        closedEvents.push(ev);
      },
    });
    await new Promise<void>((resolve) => httpServer?.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');
    const baseWs = `ws://127.0.0.1:${addr.port}`;
    const validOrigin = `http://127.0.0.1:${addr.port}`;

    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${baseWs}/api/teams/${teamId}/hc/terminals/t1/ws?ticket=bogus`, {
          headers: { origin: 'http://evil.example' },
        });
        openSockets.push(ws);
        ws.on('open', () => reject(new Error('should not open cross-origin WS')));
        ws.on('unexpected-response', (_req, res) => {
          expect(res.statusCode).toBe(403);
          resolve();
        });
        ws.on('error', () => resolve());
      }),
    ).resolves.toBeUndefined();

    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${baseWs}/api/teams/${teamId}/hc/terminals/t1/ws?ticket=bogus`, {
          headers: { origin: validOrigin },
        });
        openSockets.push(ws);
        ws.on('open', () => reject(new Error('should not open with bogus ticket')));
        ws.on('unexpected-response', (_req, res) => {
          expect(res.statusCode).toBe(401);
          resolve();
        });
        ws.on('error', () => resolve());
      }),
    ).resolves.toBeUndefined();

    if (!realHc) return;

    const termName = `cairn-test-${Date.now().toString(36)}`;
    const spawnRes = await server.app.request(`/api/teams/${teamId}/hc/terminals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: termName,
        cwd: '/tmp',
        command: ['sh'],
      }),
    });
    expect(spawnRes.status).toBe(201);

    try {
      const ticketRes = await server.app.request(
        `/api/teams/${teamId}/hc/terminals/${termName}/ticket`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ cols: 90, rows: 24 }),
        },
      );
      expect(ticketRes.status).toBe(201);
      const { ticket } = (await ticketRes.json()) as { ticket: string };

      const received: string[] = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for WS output')), 8000);
        const ws = new WebSocket(
          `${baseWs}/api/teams/${teamId}/hc/terminals/${termName}/ws?ticket=${encodeURIComponent(ticket)}`,
          { headers: { origin: validOrigin } },
        );
        openSockets.push(ws);
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'resize', cols: 100, rows: 28 }));
          ws.send(JSON.stringify({ type: 'input', data: 'echo CAIRN_HC_WS_LIVE\r' }));
        });
        ws.on('message', (raw) => {
          const msg = JSON.parse(String(raw)) as { type: string; data?: string };
          if (msg.type === 'output' && msg.data) {
            received.push(msg.data);
            if (received.join('').includes('CAIRN_HC_WS_LIVE')) {
              clearTimeout(timer);
              ws.close();
              resolve();
            }
          }
        });
        ws.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      await new Promise((r) => setTimeout(r, 300));
      expect(closedEvents).toHaveLength(1);
      expect(closedEvents[0]?.target).toBe(termName);
      expect(closedEvents[0]?.humanIntervened).toBe(true);
      expect(closedEvents[0]?.tailOutput).toContain('CAIRN_HC_WS_LIVE');

      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(
            `${baseWs}/api/teams/${teamId}/hc/terminals/${termName}/ws?ticket=${encodeURIComponent(ticket)}`,
            { headers: { origin: validOrigin } },
          );
          openSockets.push(ws);
          ws.on('open', () => reject(new Error('should not reuse ticket')));
          ws.on('unexpected-response', (_req, res) => {
            expect(res.statusCode).toBe(401);
            resolve();
          });
          ws.on('error', () => resolve());
        }),
      ).resolves.toBeUndefined();
    } finally {
      await server.app.request(`/api/teams/${teamId}/hc/terminals/${termName}`, {
        method: 'DELETE',
      });
    }
  }, 15_000);
});
