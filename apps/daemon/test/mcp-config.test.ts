import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MCP_NOT_IN_CONFIG_CANON } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  notInConfigLine,
  resolveMcpEndpoints,
  stdioMcpUnreachableReason,
} from '../src/backend/mcp-config.js';
import { testTempDir } from './test-temp-dir.js';

function cfg(content: unknown): string {
  const dir = testTempDir('cairn-mcp-daemon-cfg-');
  const p = join(dir, 'claude.json');
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  return p;
}

const CONFIG = {
  mcpServers: {
    demo: { url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer sec' } },
    local: { command: 'npx', args: ['-y', 'x'], env: { API_KEY: 'k' } },
    broken: { nope: 1 },
  },
};

describe('resolveMcpEndpoints — slug → local config resolution (spec 13)', () => {
  test('normal: http with headers, stdio with command/args/env, values kept verbatim (execution surface reads locally)', () => {
    const eps = resolveMcpEndpoints(cfg(CONFIG), ['demo', 'local']);
    expect(eps).toEqual([
      {
        slug: 'demo',
        transport: 'http',
        url: 'https://example.invalid/mcp',
        headers: { Authorization: 'Bearer sec' },
      },
      {
        slug: 'local',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'x'],
        env: { API_KEY: 'k' },
      },
    ]);
  });

  test('unknown slug: skipped + onMissing callback; canon degradation line "not found in config"', () => {
    const missing: string[] = [];
    const eps = resolveMcpEndpoints(cfg(CONFIG), ['ghost', 'demo'], {
      onMissing: (slug) => missing.push(slug),
    });
    expect(eps.map((e) => e.slug)).toEqual(['demo']);
    expect(missing).toEqual(['ghost']);
    expect(notInConfigLine('ghost')).toBe(`ghost: ${MCP_NOT_IN_CONFIG_CANON}`);
    expect(notInConfigLine('ghost')).toContain('its tools are unavailable this turn');
  });

  test('bad entry: key present in config but malformed shape = skipped without crashing (same rule as the server read seam)', () => {
    const eps = resolveMcpEndpoints(cfg(CONFIG), ['broken']);
    expect(eps).toEqual([]);
  });

  test('missing file / bad JSON = empty set, everything goes through onMissing, no throw', () => {
    const missing: string[] = [];
    const absent = join(testTempDir('daemon-cwd-'), 'cairn-no-such-claude.json');
    expect(resolveMcpEndpoints(absent, ['a'], { onMissing: (s) => missing.push(s) })).toEqual([]);
    expect(missing).toEqual(['a']);
    expect(resolveMcpEndpoints(cfg('{{{ not json'), ['a'])).toEqual([]);
  });

  test('case-normalized matching: config key Playwright ↔ claim slug playwright', () => {
    const eps = resolveMcpEndpoints(cfg({ mcpServers: { Playwright: { command: 'pw' } } }), [
      'playwright',
    ]);
    expect(eps).toEqual([{ slug: 'playwright', transport: 'stdio', command: 'pw' }]);
  });

  test('empty slug list = empty endpoint set (zero cost, no file read)', () => {
    expect(resolveMcpEndpoints(cfg(CONFIG), [])).toEqual([]);
  });
});

describe('stdioMcpUnreachableReason', () => {
  test('rejects empty and relative commands including app-bundle relative paths', () => {
    expect(stdioMcpUnreachableReason({ command: '   ' })).toBe('empty MCP command');
    expect(
      stdioMcpUnreachableReason({
        command:
          './Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient',
      }),
    ).toContain('relative command path');
    expect(stdioMcpUnreachableReason({ command: '../bin/mcp-server' })).toContain(
      'relative command path',
    );
    expect(stdioMcpUnreachableReason({ command: 'bin/mcp-server' })).toContain(
      'relative command path',
    );
  });

  test('validates explicit absolute and home-relative executables on disk', () => {
    const root = testTempDir('mcp-stdio-check-');
    const homeBin = join(root, '.local', 'bin');
    mkdirSync(homeBin, { recursive: true });
    const present = join(homeBin, 'tool-server');
    writeFileSync(present, '#!/bin/sh\nexit 0\n');
    chmodSync(present, 0o755);

    expect(stdioMcpUnreachableReason({ command: present })).toBeNull();
    expect(
      stdioMcpUnreachableReason({ command: '~/.local/bin/tool-server' }, { realHome: root }),
    ).toBeNull();
    expect(
      stdioMcpUnreachableReason({ command: '~/.local/bin/missing-server' }, { realHome: root }),
    ).toContain('was not found on disk');
    expect(stdioMcpUnreachableReason({ command: join(root, 'absent-bin') })).toContain(
      'was not found on disk',
    );
  });

  test('resolves bare commands against pathEnv and entry.env.PATH including ~/ directories', () => {
    const root = testTempDir('mcp-stdio-path-');
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const bin = join(binDir, 'custom-mcp');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    chmodSync(bin, 0o755);

    expect(
      stdioMcpUnreachableReason({ command: 'custom-mcp' }, { realHome: root, pathEnv: '' }),
    ).toContain('was not found in PATH');
    expect(
      stdioMcpUnreachableReason({ command: 'custom-mcp' }, { realHome: root, pathEnv: '~/bin' }),
    ).toBeNull();
    expect(
      stdioMcpUnreachableReason(
        { command: 'custom-mcp', env: { PATH: binDir } },
        { realHome: root, pathEnv: '' },
      ),
    ).toBeNull();
  });

  test('checks explicit interpreter script arguments while allowing inline eval and skipping value flags', () => {
    const root = testTempDir('mcp-stdio-script-');
    const script = join(root, 'server.py');
    writeFileSync(script, 'print("ok")\n');
    const loader = join(root, 'preload.mjs');
    writeFileSync(loader, 'export {};\n');

    expect(
      stdioMcpUnreachableReason({
        command: process.execPath,
        args: ['--import', loader, script],
      }),
    ).toBeNull();
    expect(
      stdioMcpUnreachableReason({
        command: process.execPath,
        args: ['--import', loader, join(root, 'missing.mjs')],
      }),
    ).toContain('was not found on disk');
    expect(
      stdioMcpUnreachableReason({
        command: process.execPath,
        args: ['--input-type=module', '-e', 'console.log(1)'],
      }),
    ).toBeNull();
    expect(
      stdioMcpUnreachableReason(
        {
          command: process.execPath,
          args: ['~/missing-plugin.js'],
        },
        { realHome: root },
      ),
    ).toContain('was not found on disk');
  });
});
