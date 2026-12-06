import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  connectHcMachine,
  fetchHcBrowsers,
  fetchHcDesktopStatus,
  fetchHcHarnessVersions,
  fetchHcMachinePolicies,
  fetchHcMachines,
  fetchHcTrajectory,
  hcBrowsersQueryKey,
  hcTrajectoryQueryKey,
  hcDesktopStatusQueryKey,
  hcHarnessVersionsQueryKey,
  hcMachinePoliciesQueryKey,
  hcMachinesQueryKey,
  setHcMachinePolicy,
  startHcBrowser,
  startHcDesktop,
  startHcProfileLogin,
  stopHcBrowser,
  stopHcDesktop,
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
    expect(hcDesktopStatusQueryKey('t1', 'mini')).toEqual(['hc-desktop-status', 't1', 'mini']);
    expect(hcDesktopStatusQueryKey('t1', undefined)).toEqual(['hc-desktop-status', 't1', '']);
    expect(hcBrowsersQueryKey('t1')).toEqual(['hc-browsers', 't1']);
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

  test('fetchHcDesktopStatus GETs the desktop status with the machine query', async () => {
    const fetch = stubFetch({
      desktop: {
        installed: true,
        running: false,
        binPath: '/Users/ian/.local/bin/cua-driver',
        statusText: 'stopped',
      },
    });
    const status = await fetchHcDesktopStatus('t1', 'ians-mac-mini.local');
    expect(status?.installed).toBe(true);
    expect(calls(fetch)[0]?.path).toBe(
      '/api/teams/t1/hc/desktop/status?machine=ians-mac-mini.local',
    );
  });

  test('startHcDesktop POSTs machine and permissionMode', async () => {
    const fetch = stubFetch({ desktop: { permissionMode: 'bounded' } });
    await startHcDesktop('t1', { machine: 'ians-mac-mini.local', permissionMode: 'bounded' });
    const [call] = calls(fetch);
    expect(call?.path).toBe('/api/teams/t1/hc/desktop/start');
    expect(call?.init?.method).toBe('POST');
    expect(JSON.parse(String(call?.init?.body))).toEqual({
      machine: 'ians-mac-mini.local',
      permissionMode: 'bounded',
    });
  });

  test('stopHcDesktop POSTs the machine to the stop endpoint', async () => {
    const fetch = stubFetch({ stopped: 2 });
    const res = await stopHcDesktop('t1', { machine: 'ians-mac-mini.local' });
    expect(res.stopped).toBe(2);
    const [call] = calls(fetch);
    expect(call?.path).toBe('/api/teams/t1/hc/desktop/stop');
    expect(call?.init?.method).toBe('POST');
    expect(JSON.parse(String(call?.init?.body))).toEqual({
      machine: 'ians-mac-mini.local',
    });
  });

  test('fetchHcBrowsers GETs the browser session list', async () => {
    const fetch = stubFetch({
      browsers: [
        {
          id: 'b1',
          teamId: 't1',
          machine: 'ians-mac-mini.local',
          terminalTarget: 'ians-mac-mini.local/t4',
          cdpPort: 9222,
          cdpUrl: 'http://127.0.0.1:9222',
          startedAt: 1,
        },
      ],
    });
    const browsers = await fetchHcBrowsers('t1');
    expect(browsers).toHaveLength(1);
    expect(browsers[0]?.machine).toBe('ians-mac-mini.local');
    expect(calls(fetch)[0]?.path).toBe('/api/teams/t1/hc/browsers');
  });

  test('startHcBrowser POSTs the machine', async () => {
    const fetch = stubFetch({ browser: { id: 'b1' } }, 201);
    await startHcBrowser('t1', { machine: 'ians-mac-mini.local' });
    const [call] = calls(fetch);
    expect(call?.path).toBe('/api/teams/t1/hc/browsers');
    expect(call?.init?.method).toBe('POST');
    expect(JSON.parse(String(call?.init?.body))).toEqual({
      machine: 'ians-mac-mini.local',
    });
  });

  test('stopHcBrowser DELETEs the encoded session path', async () => {
    const fetch = stubFetch({ stopped: true });
    await stopHcBrowser('t1', 'b1');
    const [call] = calls(fetch);
    expect(call?.path).toBe('/api/teams/t1/hc/browsers/b1');
    expect(call?.init?.method).toBe('DELETE');
  });
});

describe('hc trajectory api', () => {
  test('hcTrajectoryQueryKey scopes per team', () => {
    expect(hcTrajectoryQueryKey('t1')).toEqual(['hc-trajectory', 't1']);
  });

  test('fetchHcTrajectory GETs the entries list', async () => {
    const fetch = stubFetch({
      entries: [
        {
          terminalTarget: 'ians-mac-mini.local/t6',
          machine: 'ians-mac-mini.local',
          taskId: 'todo-1',
          taskTitle: 'Fix redirect',
          harness: 'claude',
          profileId: 'work',
          state: 'live',
          oscState: 'blocked',
          oscMessage: 'need input',
          turn: 2,
          startedAt: 10,
          finishedAt: null,
          durationMs: 5000,
        },
      ],
    });
    const entries = await fetchHcTrajectory('t1');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.terminalTarget).toBe('ians-mac-mini.local/t6');
    expect(calls(fetch)[0]?.path).toBe('/api/teams/t1/hc/trajectory');
  });
});
