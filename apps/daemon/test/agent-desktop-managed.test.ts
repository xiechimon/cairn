import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  AGENT_DESKTOP_TARGETS,
  AGENT_DESKTOP_VERSION,
  agentDesktopBinary,
  agentDesktopDisplayAvailable,
  agentDesktopTarget,
  createAgentDesktopManaged,
} from '../src/backend/agent-desktop-managed.js';
import { testTempDir } from './test-temp-dir.js';

function archive(files: Record<string, string>) {
  const dir = testTempDir('agent-desktop-archive-');
  const src = join(dir, 'src');
  mkdirSync(src);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(src, name), body);
  const tarball = join(dir, 'a.tar.gz');
  execFileSync('tar', ['-czf', tarball, '-C', src, ...Object.keys(files)]);
  return readFileSync(tarball);
}

const script = `#!/bin/sh\necho "agent-desktop ${AGENT_DESKTOP_VERSION}"\n`;
const goodFiles = { 'agent-desktop': script, 'agent-desktop-macos-helper': script };

function managed(bytes: Buffer, sha256: string, requested: string[] = []) {
  const root = testTempDir('agent-desktop-root-');
  const runtime = createAgentDesktopManaged({
    root,
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl: async (input) => {
      requested.push(String(input));
      return new Response(new Uint8Array(bytes), { status: 200 });
    },
    targets: {
      'darwin-arm64': {
        triple: 'aarch64-apple-darwin',
        sha256,
        binary: 'agent-desktop',
        files: ['agent-desktop', 'agent-desktop-macos-helper'],
      },
    },
  });
  return { root, runtime };
}

describe('the pinned agent-desktop manifest', () => {
  test('every supported platform and arch has a pinned sha256 and its own binary name', () => {
    expect(Object.keys(AGENT_DESKTOP_TARGETS).sort()).toEqual([
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-arm64',
      'win32-x64',
    ]);
    for (const target of Object.values(AGENT_DESKTOP_TARGETS)) {
      expect(target.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(target.files).toContain(target.binary);
    }
  });

  test('musl Linux and unknown arches have no pinned build', () => {
    expect(agentDesktopTarget('linux', 'x64', true)).toBeNull();
    expect(agentDesktopTarget('linux', 'riscv64', false)).toBeNull();
    expect(agentDesktopTarget('darwin', 'arm64', false)).not.toBeNull();
  });

  test('Linux needs a display, Mac and Windows always have one', () => {
    expect(agentDesktopDisplayAvailable('linux', {})).toBe(false);
    expect(agentDesktopDisplayAvailable('linux', { DISPLAY: ':0' })).toBe(true);
    expect(agentDesktopDisplayAvailable('linux', { WAYLAND_DISPLAY: 'wayland-0' })).toBe(true);
    expect(agentDesktopDisplayAvailable('darwin', {})).toBe(true);
    expect(agentDesktopDisplayAvailable('win32', {})).toBe(true);
  });
});

describe('the managed agent-desktop install', () => {
  test('an archive whose sha256 matches installs, runs --version and becomes current', async () => {
    const bytes = archive(goodFiles);
    const requested: string[] = [];
    const { root, runtime } = managed(
      bytes,
      createHash('sha256').update(bytes).digest('hex'),
      requested,
    );
    const binary = agentDesktopBinary(runtime);
    expect(binary.current()).toBeUndefined();
    const installed = await binary.resolve();
    expect(installed).toBeDefined();
    expect(existsSync(installed ?? '')).toBe(true);
    expect(installed?.startsWith(root)).toBe(true);
    expect(binary.current()).toBe(installed);
    expect(requested).toEqual([
      `https://github.com/vercel-labs/agent-desktop/releases/download/v${AGENT_DESKTOP_VERSION}/agent-desktop-v${AGENT_DESKTOP_VERSION}-aarch64-apple-darwin.tar.gz`,
    ]);
  });

  test('an archive that does not match the pinned sha256 is never installed', async () => {
    const bytes = archive(goodFiles);
    const { runtime } = managed(bytes, 'f'.repeat(64));
    const binary = agentDesktopBinary(runtime);
    expect(await binary.resolve()).toBeUndefined();
    expect(binary.current()).toBeUndefined();
  });

  test('an archive with an unexpected file is never installed', async () => {
    const bytes = archive({ ...goodFiles, 'extra-tool': script });
    const { runtime } = managed(bytes, createHash('sha256').update(bytes).digest('hex'));
    expect(await agentDesktopBinary(runtime).resolve()).toBeUndefined();
  });

  test('a second launch reuses the install without downloading again', async () => {
    const bytes = archive(goodFiles);
    const requested: string[] = [];
    const { runtime } = managed(bytes, createHash('sha256').update(bytes).digest('hex'), requested);
    const binary = agentDesktopBinary(runtime);
    await binary.resolve();
    await binary.resolve();
    expect(requested).toHaveLength(1);
  });
});
