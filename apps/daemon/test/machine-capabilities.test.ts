import * as fs from 'node:fs';
import { chmodSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { archOf, machineHardwareSchema, osPlatformOf } from '@cairn/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  cpuUtilizationBetween,
  createMachineCapabilitiesProbe,
  probeDeviceName,
  probeMachineCapabilities,
  probeMachineHardware,
} from '../src/machine-capabilities.js';
import { testTempDir } from './test-temp-dir.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const originalPath = process.env.PATH;
const tmpDirs: string[] = [];
function tmpRoot(): string {
  const dir = testTempDir('cairn-caps-');
  tmpDirs.push(dir);
  return dir;
}

beforeEach(() => {
  const binDir = join(tmpRoot(), 'bins');
  mkdirSync(binDir, { recursive: true });
  const npxPath = join(binDir, 'npx');
  writeFileSync(npxPath, '#!/bin/sh\nexit 0\n');
  chmodSync(npxPath, 0o755);
  process.env.PATH = originalPath ? `${binDir}:${originalPath}` : binDir;
});

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  vi.restoreAllMocks();
  vi.mocked(fs.readFileSync).mockReset();
  vi.unstubAllGlobals();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('probeMachineCapabilities (one-shot probe, whole function)', () => {
  test('failure mode 1: both sources missing → empty set, no throw', () => {
    const root = tmpRoot();
    const caps = probeMachineCapabilities({
      mcpConfigPath: join(root, 'absent.json'),
      skillsDir: join(root, 'absent-skills'),
    });
    expect(caps).toMatchObject({ mcpServers: [], skills: [] });
    expect(caps.osPlatform).toBe(osPlatformOf(process.platform));
    expect(caps.arch).toBe(archOf(process.arch));
  });

  test('failure mode 1: bad JSON / non-object JSON → empty mcpServers set', () => {
    const root = tmpRoot();
    const bad = join(root, 'bad.json');
    writeFileSync(bad, '{not json');
    expect(
      probeMachineCapabilities({ mcpConfigPath: bad, skillsDir: join(root, 'x') }).mcpServers,
    ).toEqual([]);
    const arr = join(root, 'arr.json');
    writeFileSync(arr, '[1,2]');
    expect(
      probeMachineCapabilities({ mcpConfigPath: arr, skillsDir: join(root, 'x') }).mcpServers,
    ).toEqual([]);
  });

  test('failure modes 2+3: slug lowercased, collisions deduped, bad entries skipped', () => {
    const root = tmpRoot();
    const cfg = join(root, 'claude.json');
    writeFileSync(
      cfg,
      JSON.stringify({
        mcpServers: {
          Figma: { type: 'http', url: 'https://mcp.figma.com/mcp' },
          figma: { type: 'http', url: 'https://dup.example/mcp' },
          broken: { type: 'stdio' },
          ctx: { type: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
        },
        projects: { '/some/repo': { history: [] } },
      }),
    );
    const caps = probeMachineCapabilities({ mcpConfigPath: cfg, skillsDir: join(root, 'x') });
    expect(caps.mcpServers).toEqual(['ctx', 'figma']);
  });

  test('filters unreachable local stdio MCPs from both one-shot and cached capability probes', () => {
    const root = tmpRoot();
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const py = join(binDir, 'python3');
    writeFileSync(py, '#!/bin/sh\nexit 0\n');
    chmodSync(py, 0o755);
    const validScript = join(root, 'iphone_use.py');
    writeFileSync(validScript, 'print("ok")\n');

    const cfg = join(root, 'mcp.json');
    writeFileSync(
      cfg,
      JSON.stringify({
        mcpServers: {
          'computer-use': {
            command:
              './Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient',
          },
          dead_path: { command: 'missing-mcp-cmd' },
          dead_script: { command: 'python3', args: [join(root, 'absent.py')] },
          iphone_use: { command: 'python3', args: [validScript] },
          remote_http: { url: 'https://remote.example/mcp' },
        },
      }),
    );

    const sources = {
      mcpConfigPath: cfg,
      skillsDir: join(root, 'skills'),
      realHome: root,
      pathEnv: binDir,
    };
    expect(probeMachineCapabilities(sources).mcpServers).toEqual(['iphone_use', 'remote_http']);
    const beat = createMachineCapabilitiesProbe(sources);
    expect(beat().mcpServers).toEqual(['iphone_use', 'remote_http']);
  });

  test('failure mode 4: skills = first-level subdirectory names containing SKILL.md', () => {
    const root = tmpRoot();
    const skills = join(root, 'skills');
    mkdirSync(join(skills, 'verify-cairn'), { recursive: true });
    writeFileSync(join(skills, 'verify-cairn', 'SKILL.md'), '# verify');
    mkdirSync(join(skills, 'no-manifest'));
    writeFileSync(join(skills, 'loose.md'), 'x');
    mkdirSync(join(skills, 'nested', 'deep'), { recursive: true });
    writeFileSync(join(skills, 'nested', 'SKILL.md'), '# nested');
    const caps = probeMachineCapabilities({
      mcpConfigPath: join(root, 'absent.json'),
      skillsDir: skills,
    });
    expect(caps.skills).toEqual(['nested', 'verify-cairn']);
  });

  test('failure mode 6: output ordering deterministic', () => {
    const root = tmpRoot();
    const cfg = join(root, 'claude.json');
    writeFileSync(
      cfg,
      JSON.stringify({
        mcpServers: {
          zeta: { type: 'http', url: 'https://z.example' },
          alpha: { type: 'http', url: 'https://a.example' },
        },
      }),
    );
    const skills = join(root, 'skills');
    mkdirSync(join(skills, 'z-skill'), { recursive: true });
    writeFileSync(join(skills, 'z-skill', 'SKILL.md'), '#');
    mkdirSync(join(skills, 'a-skill'), { recursive: true });
    writeFileSync(join(skills, 'a-skill', 'SKILL.md'), '#');
    const caps = probeMachineCapabilities({ mcpConfigPath: cfg, skillsDir: skills });
    expect(caps.mcpServers).toEqual(['alpha', 'zeta']);
    expect(caps.skills).toEqual(['a-skill', 'z-skill']);
  });
});

describe('createMachineCapabilitiesProbe (beat probe with mtime caching)', () => {
  test('failure mode 5: unchanged content is not re-read, changes report the new value', () => {
    const root = tmpRoot();
    const cfg = join(root, 'claude.json');
    writeFileSync(cfg, JSON.stringify({ mcpServers: { a: { type: 'http', url: 'https://a' } } }));
    const skills = join(root, 'skills');
    mkdirSync(join(skills, 's1'), { recursive: true });
    writeFileSync(join(skills, 's1', 'SKILL.md'), '#');
    const probe = createMachineCapabilitiesProbe({ mcpConfigPath: cfg, skillsDir: skills });
    expect(probe()).toMatchObject({ mcpServers: ['a'], skills: ['s1'] });
    expect(probe()).toMatchObject({ mcpServers: ['a'], skills: ['s1'] });

    writeFileSync(
      cfg,
      JSON.stringify({
        mcpServers: {
          a: { type: 'http', url: 'https://a' },
          b: { type: 'http', url: 'https://b' },
        },
      }),
    );
    const later = new Date(Date.now() + 60_000);
    utimesSync(cfg, later, later);
    expect(probe().mcpServers).toEqual(['a', 'b']);

    mkdirSync(join(skills, 's2'), { recursive: true });
    writeFileSync(join(skills, 's2', 'SKILL.md'), '#');
    const later2 = new Date(Date.now() + 120_000);
    utimesSync(skills, later2, later2);
    expect(probe().skills).toEqual(['s1', 's2']);
  });

  test('failure mode 5: stat fails after the source disappears → reports the empty set (disappearance is a fact, not a reason to keep the old value)', () => {
    const root = tmpRoot();
    const cfg = join(root, 'claude.json');
    writeFileSync(cfg, JSON.stringify({ mcpServers: { a: { type: 'http', url: 'https://a' } } }));
    const probe = createMachineCapabilitiesProbe({
      mcpConfigPath: cfg,
      skillsDir: join(root, 'absent'),
    });
    expect(probe().mcpServers).toEqual(['a']);
    rmSync(cfg);
    expect(probe().mcpServers).toEqual([]);
  });
});

describe('probeMachineHardware (#1241 capability fingerprint)', () => {
  test('H1 disk path missing → falls back to `/` for headroom, fingerprint reported whole', () => {
    const hw = probeMachineHardware(join(tmpRoot(), 'absent', 'skills'));
    expect(hw).toBeDefined();
    expect(machineHardwareSchema.parse(hw)).toEqual(hw);
    expect(hw!.diskFreeMb).toBeGreaterThanOrEqual(0);
  });

  test('H2 shape: fingerprint passes machineHardwareSchema (cores ≥ 1, memory/disk non-negative integers)', () => {
    const hw = probeMachineHardware(tmpRoot());
    expect(() => machineHardwareSchema.parse(hw)).not.toThrow();
    expect(Number.isInteger(hw!.memoryAvailableMb)).toBe(true);
    expect(hw!.loadAvg1).toBeGreaterThanOrEqual(0);
  });

  test('H3 core count = local os.cpus().length', () => {
    expect(probeMachineHardware(tmpRoot())!.cpuCores).toBe(cpus().length);
  });

  test('H3 total memory = local os.totalmem() (memory input of the recommendation formula, does not vary with running steps)', () => {
    expect(probeMachineHardware(tmpRoot())!.memoryTotalMb).toBe(
      Math.floor(totalmem() / (1024 * 1024)),
    );
  });

  test('H5 macOS available memory is the kernel memory level share of total, not free pages', () => {
    const hw = probeMachineHardware(tmpRoot(), 'darwin', () => '37\n')!;
    expect(hw.memoryAvailableMb).toBe(Math.floor((hw.memoryTotalMb! * 37) / 100));
  });

  test('H5 macOS falls back to free memory when the memory level cannot be read', () => {
    const failing = probeMachineHardware(tmpRoot(), 'darwin', () => {
      throw new Error('sysctl missing');
    })!;
    const garbled = probeMachineHardware(tmpRoot(), 'darwin', () => 'n/a')!;
    const total = failing.memoryTotalMb!;
    expect(failing.memoryAvailableMb).toBeLessThanOrEqual(total);
    expect(garbled.memoryAvailableMb).toBeLessThanOrEqual(total);
  });

  test('H5 Linux keeps os.freemem (MemAvailable) and never reads the macOS memory level', () => {
    const readLevel = vi.fn(() => '1');
    expect(probeMachineHardware(tmpRoot(), 'linux', readLevel)).toBeDefined();
    expect(readLevel).not.toHaveBeenCalled();
  });

  test('H6 reports the 5-minute load average beside the 1-minute one', () => {
    expect(probeMachineHardware(tmpRoot())!.loadAvg5).toBeGreaterThanOrEqual(0);
  });

  test('H4 capability package merged into the fingerprint; one-shot probe and beat probe share the shape', () => {
    const root = tmpRoot();
    const once = probeMachineCapabilities({
      mcpConfigPath: join(root, 'absent.json'),
      skillsDir: join(root, 'absent'),
    });
    expect(machineHardwareSchema.parse(once.hardware)).toEqual(once.hardware);
    const beat = createMachineCapabilitiesProbe({
      mcpConfigPath: join(root, 'absent.json'),
      skillsDir: join(root, 'absent'),
    })();
    expect(beat.hardware).toBeDefined();
    expect(beat.hardware?.cpuCores).toBe(once.hardware?.cpuCores);
    expect(beat.mcpServers).toEqual([]);
    expect(beat.skills).toEqual([]);
  });
});

test('both machine capability probes report the current OS platform', () => {
  const sources = { mcpConfigPath: join(tmpRoot(), 'absent.json'), skillsDir: tmpRoot() };
  const osPlatform = osPlatformOf(process.platform);
  expect(probeMachineCapabilities(sources)).toMatchObject({ osPlatform });
  expect(createMachineCapabilitiesProbe(sources)()).toMatchObject({ osPlatform });
});

describe('Linux distribution identity', () => {
  test.each([
    ['linux', 'ID="arch"\nID_LIKE=debian', 'ID=ubuntu', 'arch'],
    ['linux', undefined, "ID='ubuntu'", 'ubuntu'],
    ['linux', 'ID=ubuntu\nID=arch', 'ID=debian', 'arch'],
    ['linux', 'ID=manjaro\nID_LIKE=arch', undefined, 'manjaro'],
    ['linux', 'ID_LIKE=arch', 'ID=ubuntu', undefined],
    ['linux', 'ID="Arch Linux"', 'ID=ubuntu', undefined],
    ['linux', 'ID="$(hostname)"', undefined, undefined],
    ['linux', undefined, undefined, undefined],
    ['darwin', 'ID=arch', 'ID=ubuntu', undefined],
    ['win32', 'ID=arch', 'ID=ubuntu', undefined],
  ])('%s with etc=%s and usr=%s reports %s in both probes', (platform, etc, usr, expected) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
    vi.mocked(fs.readFileSync).mockImplementation((path) => {
      const value =
        path === '/etc/os-release' ? etc : path === '/usr/lib/os-release' ? usr : undefined;
      if (value !== undefined) return value;
      throw Object.assign(new Error('absent'), { code: 'ENOENT' });
    });
    const sources = { mcpConfigPath: '/absent/mcp.json', skillsDir: tmpRoot() };
    expect(probeMachineCapabilities(sources).osDistribution).toBe(expected);
    expect(createMachineCapabilitiesProbe(sources)().osDistribution).toBe(expected);
  });

  test('unreadable etc never substitutes the vendor identity; later reports do not retain stale IDs', () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    let readable = true;
    vi.mocked(fs.readFileSync).mockImplementation((path) => {
      if (path === '/etc/os-release' && readable) return 'ID=arch';
      if (path === '/usr/lib/os-release') return 'ID=ubuntu';
      throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
    });
    const sources = { mcpConfigPath: '/absent/mcp.json', skillsDir: tmpRoot() };
    const probe = createMachineCapabilitiesProbe(sources);
    expect(probe().osDistribution).toBe('arch');
    readable = false;
    expect(probe().osDistribution).toBeUndefined();
    expect(probeMachineCapabilities(sources).osDistribution).toBeUndefined();
  });
});

describe('probeDeviceName', () => {
  test('a Mac reports its Computer Name next to the hostname, trimmed', () => {
    const name = probeDeviceName('darwin', () => 'xmon 的 MacBook Pro\n');
    expect(name.computerName).toBe('xmon 的 MacBook Pro');
    expect(name.hostname).toBeTruthy();
  });

  test('a failed or blank scutil read and a Linux machine report only the hostname', () => {
    const failing = () => {
      throw new Error('scutil missing');
    };
    for (const name of [
      probeDeviceName('darwin', failing),
      probeDeviceName('darwin', () => '  \n'),
      probeDeviceName('linux', () => 'never read'),
    ]) {
      expect(name).not.toHaveProperty('computerName');
      expect(name.hostname).toBeTruthy();
    }
  });
});

describe('CPU utilization and memory pressure (not load average, not raw used memory)', () => {
  const core = (busy: number, idle: number) => ({
    model: 'cpu',
    speed: 0,
    times: { user: busy, nice: 0, sys: 0, idle, irq: 0 },
  });
  const window = (busy: number, idle: number) => ({ total: busy + idle, idle });

  test('U1 the utilization is the busy share of the tick delta: blocked threads on IO leave it near zero', () => {
    expect(cpuUtilizationBetween(window(1_000, 9_000), window(1_006, 9_194))).toBeCloseTo(0.03, 5);
  });

  test('U2 pinned cores read as fully busy', () => {
    expect(cpuUtilizationBetween(window(1_000, 9_000), window(1_200, 9_000))).toBeCloseTo(1, 5);
  });

  test('U3 a window with no elapsed ticks is unknown, never NaN', () => {
    expect(cpuUtilizationBetween(window(1_000, 9_000), window(1_000, 9_000))).toBeUndefined();
  });

  test('U4 the beat probe derives utilization from os.cpus ticks between two beats', () => {
    let ticks = Array.from({ length: 8 }, () => core(0, 1_000));
    const probe = createMachineCapabilitiesProbe(
      { mcpConfigPath: join(tmpRoot(), 'absent.json'), skillsDir: join(tmpRoot(), 'absent') },
      { readCpus: () => ticks },
    );
    expect(probe().hardware?.cpuUtilization).toBeUndefined();
    ticks = ticks.map((tick) => core(tick.times.user + 60, tick.times.idle + 1_940));
    expect(probe().hardware?.cpuUtilization).toBeCloseTo(0.03, 5);
  });

  test('U4b a beat sent moments after the last one keeps the previous figure instead of a noisy sliver', () => {
    let ticks = Array.from({ length: 8 }, () => core(0, 1_000));
    const probe = createMachineCapabilitiesProbe(
      { mcpConfigPath: join(tmpRoot(), 'absent.json'), skillsDir: join(tmpRoot(), 'absent') },
      { readCpus: () => ticks },
    );
    ticks = ticks.map((tick) => core(tick.times.user + 60, tick.times.idle + 1_940));
    expect(probe().hardware?.cpuUtilization).toBeCloseTo(0.03, 5);
    ticks = ticks.map((tick) => core(tick.times.user + 10, tick.times.idle));
    expect(probe().hardware?.cpuUtilization).toBeCloseTo(0.03, 5);
  });

  test('U5 macOS memory pressure is the kernel level read as the share it calls unavailable', () => {
    const hw = probeMachineHardware(tmpRoot(), 'darwin', () => '35\n', undefined)!;
    expect(hw.memoryPressure).toBeCloseTo(0.65, 5);
    expect(machineHardwareSchema.parse(hw)).toEqual(hw);
  });

  test('U6 Linux reports memory pressure as the share MemAvailable does not cover', () => {
    const hw = probeMachineHardware(tmpRoot(), 'linux', () => '35\n', undefined)!;
    expect(hw.memoryPressure).toBeCloseTo(1 - hw.memoryAvailableMb / hw.memoryTotalMb!, 5);
  });

  test('U7 a failed memory level read reports no macOS pressure instead of guessing', () => {
    const hw = probeMachineHardware(
      tmpRoot(),
      'darwin',
      () => {
        throw new Error('sysctl missing');
      },
      undefined,
    )!;
    expect(hw.memoryPressure).toBeUndefined();
    expect(hw.memoryAvailableMb).toBeGreaterThanOrEqual(0);
  });
});
