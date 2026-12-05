import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  connectHcMachine,
  fetchHcHarnessVersions,
  fetchHcMachinePolicies,
  fetchHcMachines,
  hcHarnessVersionsQueryKey,
  hcMachinePoliciesQueryKey,
  hcMachinesQueryKey,
  setHcMachinePolicy,
  startHcProfileLogin,
  updateHcHarness,
} from '../src/api/hc.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function stubFetch(payload: unknown, status = 200) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json(payload, { status }),
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function calls(fetch: ReturnType<typeof stubFetch>) {
  return fetch.mock.calls.map(([path, init]) => ({
    path: String(path),
    init: init as RequestInit | undefined,
  }));
}

describe('Slice 4F: hc query keys', () => {
  test('query keys are stable tuples', () => {
    expect(hcMachinesQueryKey('t1')).toEqual(['hc-machines', 't1']);
    expect(hcMachinePoliciesQueryKey('t1')).toEqual(['hc-machine-policies', 't1']);
    expect(hcHarnessVersionsQueryKey('t1', 'mini')).toEqual(['hc-harness-versions', 't1', 'mini']);
    expect(hcHarnessVersionsQueryKey('t1', undefined)).toEqual(['hc-harness-versions', 't1', '']);
  });
});

describe('Slice 4F: hc api helpers', () => {
  test('fetchHcMachines GETs the machines list', async () => {
    const fetch = stubFetch({ machines: [{ name: 'ians-mac-mini.local', state: 'connected' }] });
    const machines = await fetchHcMachines('t1');
    expect(machines).toEqual([{ name: 'ians-mac-mini.local', state: 'connected' }]);
    const [call] = calls(fetch);
    expect(call?.path).toBe('/api/teams/t1/hc/machines');
    expect(call?.init?.method ?? 'GET').toBe('GET');
  });

  test('fetchHcMachines tolerates a missing machines field', async () => {
    stubFetch({});
    expect(await fetchHcMachines('t1')).toEqual([]);
  });

  test('fetchHcMachinePolicies GETs the policy list', async () => {
    const fetch = stubFetch({
      policies: [{ machine: 'mini', policy: { weight: 'prefer' } }],
    });
    const policies = await fetchHcMachinePolicies('t1');
    expect(policies[0]?.policy.weight).toBe('prefer');
    expect(calls(fetch)[0]?.path).toBe('/api/teams/t1/hc/machines/policies');
  });

  test('setHcMachinePolicy PUTs the policy body to the encoded machine path', async () => {
    const fetch = stubFetch({ machine: 'ians-mac-mini.local', policy: { weight: 'prefer' } });
    await setHcMachinePolicy('t1', 'ians-mac-mini.local', {
      weight: 'prefer',
      workspaceRoot: '/ws',
      projectPaths: { p1: '/ws/x' },
    });
    const [call] = calls(fetch);
    expect(call?.path).toBe('/api/teams/t1/hc/machines/ians-mac-mini.local/policy');
    expect(call?.init?.method).toBe('PUT');
    expect(JSON.parse(String(call?.init?.body))).toEqual({
      weight: 'prefer',
      workspaceRoot: '/ws',
      projectPaths: { p1: '/ws/x' },
    });
  });

  test('connectHcMachine POSTs to the connect endpoint', async () => {
    const fetch = stubFetch({ connected: true });
    await connectHcMachine('t1', 'ians-mac-mini.local');
    const [call] = calls(fetch);
    expect(call?.path).toBe('/api/teams/t1/hc/machines/ians-mac-mini.local/connect');
    expect(call?.init?.method).toBe('POST');
  });

  test('fetchHcHarnessVersions encodes the machine query when given', async () => {
    const fetch = stubFetch({ harnesses: [] });
    await fetchHcHarnessVersions('t1', 'ians-mac-mini.local');
    expect(calls(fetch)[0]?.path).toBe(
      '/api/teams/t1/hc/harnesses/versions?machine=ians-mac-mini.local',
    );

    fetch.mockClear();
    await fetchHcHarnessVersions('t1');
    expect(calls(fetch)[0]?.path).toBe('/api/teams/t1/hc/harnesses/versions');
  });

  test('updateHcHarness POSTs the harness and machine', async () => {
    const fetch = stubFetch({ updated: true });
    await updateHcHarness('t1', { harness: 'claude', machine: 'ians-mac-mini.local' });
    const [call] = calls(fetch);
    expect(call?.path).toBe('/api/teams/t1/hc/harnesses/update');
    expect(call?.init?.method).toBe('POST');
    expect(JSON.parse(String(call?.init?.body))).toEqual({
      harness: 'claude',
      machine: 'ians-mac-mini.local',
    });
  });

  test('startHcProfileLogin POSTs harness, profileId and machine', async () => {
    const fetch = stubFetch({ terminal: { address: 'mini/t9' } }, 201);
    const res = await startHcProfileLogin('t1', {
      harness: 'claude',
      profileId: 'default',
      machine: 'ians-mac-mini.local',
    });
    expect(res.terminal?.address).toBe('mini/t9');
    const [call] = calls(fetch);
    expect(call?.path).toBe('/api/teams/t1/hc/profiles/login');
    expect(call?.init?.method).toBe('POST');
    expect(JSON.parse(String(call?.init?.body))).toEqual({
      harness: 'claude',
      profileId: 'default',
      machine: 'ians-mac-mini.local',
    });
  });
});
