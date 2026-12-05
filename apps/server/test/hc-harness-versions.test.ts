import { afterEach, describe, expect, test } from 'vitest';
import { HcClient, type HcExecOptions, type HcExecResult } from '../src/services/hc-client.js';
import {
  buildHarnessUpdateCommand,
  detectInstallerOwnership,
  probeHarnessVersions,
  updateOrInstallHarness,
} from '../src/services/hc-harness-versions.js';
import { bootServer, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

interface ExecCall {
  options: HcExecOptions;
  result: HcExecResult;
}

function execStub(queue: Array<{ stdout?: string; stderr?: string; code?: number }>) {
  const calls: ExecCall[] = [];
  const execCommand = async (options: HcExecOptions): Promise<HcExecResult> => {
    const canned = queue.shift() ?? { stdout: '', code: 0 };
    const result: HcExecResult = {
      stdout: canned.stdout ?? '',
      stderr: canned.stderr ?? '',
      code: canned.code ?? 0,
      signal: null,
      timedOut: false,
      truncated: false,
      ms: 1,
    };
    calls.push({ options, result });
    return result;
  };
  return { execCommand, calls };
}

function attachClient(s: TestServer, execCommand: (o: HcExecOptions) => Promise<HcExecResult>) {
  const client = new HcClient({ binPath: '/nonexistent/hc' });
  client.execCommand = execCommand;
  s.ctx.hcClient = client;
  return client;
}

const MIXED_PROBE = [
  'claude|/home/xmon/.local/bin/claude|claude 2.1.337',
  'devin||',
  'pi|/nix/store/abcd-pi-1.0/bin/pi|pi 0.9.0',
  'agy|/opt/homebrew/bin/agy|agy 1.5.25',
].join('\n');

describe('Slice 4C: installer ownership detection', () => {
  test('classifies nix, homebrew, system, self-managed, and missing paths', () => {
    expect(detectInstallerOwnership('/nix/store/abc-claude/bin/claude')).toEqual({
      ownership: 'nix',
      canAutoUpdate: false,
      manualHint:
        'Managed by Nix; update via your Nix flake or profile instead of in-place self-update.',
    });
    expect(detectInstallerOwnership('/opt/homebrew/bin/agy')).toEqual({
      ownership: 'homebrew',
      canAutoUpdate: false,
      manualHint: 'Managed by Homebrew; run brew upgrade on the target machine.',
    });
    expect(detectInstallerOwnership('/usr/bin/pi')).toEqual({
      ownership: 'system-readonly',
      canAutoUpdate: false,
      manualHint: 'Installed in a system read-only path; update via your OS package manager.',
    });
    expect(detectInstallerOwnership('/home/xmon/.local/bin/claude')).toEqual({
      ownership: 'self-managed',
      canAutoUpdate: true,
    });
    expect(detectInstallerOwnership(null)).toEqual({ ownership: 'missing', canAutoUpdate: true });
  });

  test('buildHarnessUpdateCommand picks install vs update lines', () => {
    expect(buildHarnessUpdateCommand('claude', true)).toBe('claude update');
    expect(buildHarnessUpdateCommand('claude', false)).toBe(
      'curl -fsSL https://claude.ai/install.sh | bash',
    );
    expect(buildHarnessUpdateCommand('devin', false)).toBe(
      'curl -fsSL https://cli.devin.ai/install.sh | bash',
    );
    expect(buildHarnessUpdateCommand('pi', true)).toBe(
      'npm install -g @earendil-works/pi-coding-agent@latest',
    );
    expect(buildHarnessUpdateCommand('agy', false)).toBe(
      'npm install -g @google/antigravity-cli@latest',
    );
  });
});

describe('Slice 4C: probeHarnessVersions', () => {
  test('parses installed, missing, nix, and homebrew harnesses and passes machine through', async () => {
    const { execCommand, calls } = execStub([{ stdout: MIXED_PROBE }]);
    const out = await probeHarnessVersions({ execCommand }, 'ians-mac-mini.local');

    expect(calls).toHaveLength(1);
    expect(calls[0]?.options.on).toBe('ians-mac-mini.local');
    expect(calls[0]?.options.timeout).toBe(15);
    expect(calls[0]?.options.line).toContain('command -v "$h"');

    expect(out).toHaveLength(4);
    expect(out[0]).toMatchObject({
      harness: 'claude',
      installed: true,
      binPath: '/home/xmon/.local/bin/claude',
      version: 'claude 2.1.337',
      ownership: 'self-managed',
      canAutoUpdate: true,
    });
    expect(out[1]).toMatchObject({
      harness: 'devin',
      installed: false,
      binPath: null,
      version: null,
      ownership: 'missing',
      canAutoUpdate: true,
    });
    expect(out[2]).toMatchObject({
      harness: 'pi',
      installed: true,
      binPath: '/nix/store/abcd-pi-1.0/bin/pi',
      ownership: 'nix',
      canAutoUpdate: false,
      manualHint:
        'Managed by Nix; update via your Nix flake or profile instead of in-place self-update.',
    });
    expect(out[3]).toMatchObject({
      harness: 'agy',
      ownership: 'homebrew',
      canAutoUpdate: false,
    });
  });
});

describe('Slice 4C: updateOrInstallHarness', () => {
  test('refuses nix/homebrew/system installs without running an update command', async () => {
    const { execCommand, calls } = execStub([{ stdout: MIXED_PROBE }]);
    const refused = await updateOrInstallHarness(
      { execCommand },
      { harness: 'pi', machine: 'ians-mac-mini.local' },
    );
    expect(refused).toMatchObject({
      harness: 'pi',
      updated: false,
      refused: true,
      ownership: 'nix',
      beforeVersion: 'pi 0.9.0',
      afterVersion: 'pi 0.9.0',
      binPath: '/nix/store/abcd-pi-1.0/bin/pi',
      manualHint:
        'Managed by Nix; update via your Nix flake or profile instead of in-place self-update.',
    });
    expect(calls).toHaveLength(1);
  });

  test('updates a self-managed install and re-probes beforeVersion -> afterVersion', async () => {
    const before = [
      'claude|/home/xmon/.local/bin/claude|claude 2.1.337',
      'devin||',
      'pi||',
      'agy||',
    ].join('\n');
    const after = [
      'claude|/home/xmon/.local/bin/claude|claude 2.2.0',
      'devin||',
      'pi||',
      'agy||',
    ].join('\n');
    const { execCommand, calls } = execStub([
      { stdout: before },
      { stdout: 'updated ok', code: 0 },
      { stdout: after },
    ]);
    const result = await updateOrInstallHarness(
      { execCommand },
      { harness: 'claude', machine: 'ians-mac-mini.local' },
    );
    expect(result).toMatchObject({
      harness: 'claude',
      updated: true,
      ownership: 'self-managed',
      beforeVersion: 'claude 2.1.337',
      afterVersion: 'claude 2.2.0',
      binPath: '/home/xmon/.local/bin/claude',
    });
    expect(calls).toHaveLength(3);
    expect(calls[1]?.options.line).toBe('claude update');
    expect(calls[1]?.options.on).toBe('ians-mac-mini.local');
    expect(calls[1]?.options.timeout).toBe(120);
  });

  test('installs a missing harness with the install command', async () => {
    const empty = ['claude||', 'devin||', 'pi||', 'agy||'].join('\n');
    const installed = [
      'claude||',
      'devin|/home/ian/.local/bin/devin|devin 3000.16.16',
      'pi||',
      'agy||',
    ].join('\n');
    const { execCommand, calls } = execStub([
      { stdout: empty },
      { stdout: 'installed', code: 0 },
      { stdout: installed },
    ]);
    const result = await updateOrInstallHarness({ execCommand }, { harness: 'devin' });
    expect(result.updated).toBe(true);
    expect(result.beforeVersion).toBeNull();
    expect(result.afterVersion).toBe('devin 3000.16.16');
    expect(calls[1]?.options.line).toBe('curl -fsSL https://cli.devin.ai/install.sh | bash');
  });

  test('throws HttpError 502 when the update command fails', async () => {
    const { execCommand } = execStub([
      { stdout: 'claude|/home/xmon/.local/bin/claude|claude 1.0\ndevin||\npi||\nagy||' },
      { stderr: 'network down', code: 1 },
    ]);
    await expect(
      updateOrInstallHarness({ execCommand }, { harness: 'claude' }),
    ).rejects.toMatchObject({ status: 502 });
  });
});

describe('Slice 4C: version routes', () => {
  test('GET /hc/harnesses/versions?machine=ians-mac-mini.local forwards on and returns the list', async () => {
    const s = bootServer();
    servers.push(s);
    const { execCommand, calls } = execStub([{ stdout: MIXED_PROBE }]);
    attachClient(s, execCommand);

    const res = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/hc/harnesses/versions?machine=ians-mac-mini.local`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      harnesses: Array<{ harness: string; installed: boolean }>;
    };
    expect(body.harnesses.map((h) => h.harness)).toEqual(['claude', 'devin', 'pi', 'agy']);
    expect(body.harnesses[1]?.installed).toBe(false);
    expect(calls[0]?.options.on).toBe('ians-mac-mini.local');
  });

  test('POST /hc/harnesses/update returns 409 with manualHint for a refused nix install', async () => {
    const s = bootServer();
    servers.push(s);
    const { execCommand, calls } = execStub([{ stdout: MIXED_PROBE }]);
    attachClient(s, execCommand);

    const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/harnesses/update`, {
      harness: 'pi',
      machine: 'ians-mac-mini.local',
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      refused: boolean;
      manualHint?: string;
      ownership: string;
    };
    expect(body.refused).toBe(true);
    expect(body.ownership).toBe('nix');
    expect(body.manualHint).toContain('Nix');
    expect(calls).toHaveLength(1);
  });

  test('POST /hc/harnesses/update returns 200 with before/after versions for self-managed', async () => {
    const s = bootServer();
    servers.push(s);
    const { execCommand } = execStub([
      { stdout: 'claude|/home/xmon/.local/bin/claude|claude 1.0\ndevin||\npi||\nagy||' },
      { stdout: 'ok', code: 0 },
      { stdout: 'claude|/home/xmon/.local/bin/claude|claude 1.1\ndevin||\npi||\nagy||' },
    ]);
    attachClient(s, execCommand);

    const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/harnesses/update`, {
      harness: 'claude',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      updated: boolean;
      beforeVersion: string;
      afterVersion: string;
    };
    expect(body.updated).toBe(true);
    expect(body.beforeVersion).toBe('claude 1.0');
    expect(body.afterVersion).toBe('claude 1.1');
  });
});
