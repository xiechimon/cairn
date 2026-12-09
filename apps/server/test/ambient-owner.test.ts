import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getRequestListener } from '@hono/node-server';
import { afterEach, expect, test } from 'vitest';
import { bootServer } from './helpers.js';

const TOKEN = 'ambient-owner-test-secret';
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function listen(opts: Parameters<typeof bootServer>[0]): Promise<string> {
  const s = bootServer({ authToken: TOKEN, ...opts });
  const server = createServer(getRequestListener(s.app.fetch));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('a browser on the server host is the owner on a direct loopback request', async () => {
  const base = await listen({ loopbackOwner: true });
  expect((await fetch(`${base}/api/teams`)).status).toBe(200);
});

test.each([
  ['a relayed request', { 'x-forwarded-for': '203.0.113.9' }],
  ['a cross-site page', { 'sec-fetch-site': 'cross-site' }],
])('loopback is not the owner for %s', async (_name, headers) => {
  const base = await listen({ loopbackOwner: true });
  expect((await fetch(`${base}/api/teams`, { headers })).status).toBe(401);
});

test('loopback is not the owner when the server runs in container mode', async () => {
  const base = await listen({ loopbackOwner: false });
  expect((await fetch(`${base}/api/teams`)).status).toBe(401);
});

test('a non-loopback style request keeps the password gate', async () => {
  const base = await listen({ loopbackOwner: true });
  const res = await fetch(`${base}/api/teams`, { headers: { 'tailscale-user-login': 'x@y.z' } });
  expect(res.status).toBe(401);
});

test('loopback is not the owner for a rebinding host name', async () => {
  const base = await listen({ loopbackOwner: true });
  const status = await new Promise<number>((resolve, reject) => {
    const req = request(`${base}/api/teams`, { headers: { host: 'evil.example' } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
  expect(status).toBe(401);
});
