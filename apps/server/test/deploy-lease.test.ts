import { expect, test } from 'vitest';
import { bootServer, req } from './helpers.js';

const path = '/api/server/deploy/lease';
const lease = { owner: '00000000-0000-4000-8000-000000000001', ttlMs: 60_000 };

test('lease persists across app recreation and only its owner can release it', async () => {
  const s = bootServer();
  expect((await req(s.app, 'PUT', path, lease)).status).toBe(200);
  const restarted = bootServer({ db: s.db });
  expect(await (await req(restarted.app, 'GET', path)).json()).toMatchObject({
    owner: lease.owner,
    status: 'draining',
  });
  expect(
    (
      await req(restarted.app, 'PUT', path, {
        ...lease,
        owner: '00000000-0000-4000-8000-000000000002',
      })
    ).status,
  ).toBe(409);
  expect(
    (await req(restarted.app, 'DELETE', path, { owner: '00000000-0000-4000-8000-000000000002' }))
      .status,
  ).toBe(409);
  expect((await req(restarted.app, 'DELETE', path, { owner: lease.owner })).status).toBe(200);
  expect(await (await req(restarted.app, 'GET', path)).json()).toMatchObject({
    status: 'accepting',
  });
});

test('expired leases resume accepting work and can be replaced without releasing the replacement', async () => {
  const s = bootServer();
  expect((await req(s.app, 'PUT', path, { ...lease, ttlMs: 1 })).status).toBe(200);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(await (await req(s.app, 'GET', path)).json()).toMatchObject({ status: 'accepting' });
  expect(
    (await req(s.app, 'PUT', path, { ...lease, owner: '00000000-0000-4000-8000-000000000003' }))
      .status,
  ).toBe(200);
  expect((await req(s.app, 'DELETE', path, { owner: lease.owner })).status).toBe(409);
});

test('lease management requires owner authentication and validates bounds', async () => {
  const s = bootServer({ authToken: 'fixture-owner' });
  expect((await req(s.app, 'PUT', path, lease)).status).toBe(401);
  const invalid = await s.app.request(path, {
    method: 'PUT',
    headers: { authorization: 'Bearer fixture-owner', 'content-type': 'application/json' },
    body: JSON.stringify({ owner: '', ttlMs: 0 }),
  });
  expect(invalid.status).toBe(400);
});
