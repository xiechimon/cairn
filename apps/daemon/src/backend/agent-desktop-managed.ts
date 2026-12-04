import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { BRAND } from '@cairn/shared';
import { toolInstallRoot } from '../runtime-homes.js';
import {
  createManagedRuntime,
  type ManagedRuntime,
  type ManagedRuntimeChannel,
  type ManagedRuntimeOptions,
  type ManagedRuntimeRelease,
} from './managed-runtime.js';
import { contains } from './path-contains.js';
import {
  DOWNLOAD_TIMEOUT_MS,
  isMuslLinux,
  MAX_DOWNLOAD_BYTES,
  runVersionValidation,
  safeFetch,
} from './runtime-channels.js';

const exec = promisify(execFile);

export const AGENT_DESKTOP_VERSION = '1.4.0';
const RELEASE_BASE = `https://github.com/vercel-labs/agent-desktop/releases/download/v${AGENT_DESKTOP_VERSION}`;

export interface AgentDesktopTarget {
  triple: string;
  sha256: string;
  binary: string;
  files: readonly string[];
}

export const AGENT_DESKTOP_TARGETS: Readonly<Record<string, AgentDesktopTarget>> = {
  'darwin-arm64': {
    triple: 'aarch64-apple-darwin',
    sha256: '39f611c44c6e1b3619356bc081f535030b3e096df7e8a39994eb9667417a6fb2',
    binary: 'agent-desktop',
    files: ['agent-desktop', 'agent-desktop-macos-helper'],
  },
  'darwin-x64': {
    triple: 'x86_64-apple-darwin',
    sha256: '4ebddfbb7f0bb46d6ae08a46f30a02a14943cef0a6bbdefcc5aa9508018c59f6',
    binary: 'agent-desktop',
    files: ['agent-desktop', 'agent-desktop-macos-helper'],
  },
  'win32-arm64': {
    triple: 'aarch64-pc-windows-msvc',
    sha256: 'acc9a548e0363799fb23db382f8347b2bc8f7942bbd000cd97942ab724658bb7',
    binary: 'agent-desktop.exe',
    files: ['agent-desktop.exe'],
  },
  'win32-x64': {
    triple: 'x86_64-pc-windows-msvc',
    sha256: 'd06458d3780ff3e39816940d863e3e81cb3b5150ce35d9da482b36f0f832dcad',
    binary: 'agent-desktop.exe',
    files: ['agent-desktop.exe'],
  },
  'linux-arm64': {
    triple: 'aarch64-unknown-linux-gnu',
    sha256: '40132c7eb6d9e4393137ba6a6700848c3114966cd75fea45618bbd72e0be898d',
    binary: 'agent-desktop',
    files: ['agent-desktop', 'agent-desktop-linux-clipboard-owner'],
  },
  'linux-x64': {
    triple: 'x86_64-unknown-linux-gnu',
    sha256: 'f602cc8c33374a99bdb03d9af3ebe1abc36b0216d18c6914cb780960139cf6f3',
    binary: 'agent-desktop',
    files: ['agent-desktop', 'agent-desktop-linux-clipboard-owner'],
  },
};

export function agentDesktopTarget(
  platform: string,
  arch: string,
  musl = platform === 'linux' && isMuslLinux(),
): AgentDesktopTarget | null {
  if (musl) return null;
  return AGENT_DESKTOP_TARGETS[`${platform}-${arch}`] ?? null;
}

export function agentDesktopDisplayAvailable(platform: string, env: NodeJS.ProcessEnv): boolean {
  if (platform !== 'linux') return true;
  return (env.DISPLAY ?? '') !== '' || (env.WAYLAND_DISPLAY ?? '') !== '';
}

export function agentDesktopInstallRoot(cairnHome: string): string {
  return toolInstallRoot(cairnHome, 'agent-desktop');
}

interface AgentDesktopRelease extends ManagedRuntimeRelease {
  target: AgentDesktopTarget;
}

export interface AgentDesktopManagedOptions extends Omit<ManagedRuntimeOptions, 'root'> {
  root?: string;
  platform?: string;
  arch?: string;
  musl?: boolean;
  baseUrl?: string;
  targets?: Readonly<Record<string, AgentDesktopTarget>>;
}

export function createAgentDesktopManaged(
  options: AgentDesktopManagedOptions = {},
): ManagedRuntime {
  const root = options.root ?? agentDesktopInstallRoot(join(homedir(), BRAND.homeDirName));
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const baseUrl = options.baseUrl ?? RELEASE_BASE;
  const targetFor = (): AgentDesktopTarget | null =>
    options.targets !== undefined
      ? (options.targets[`${platform}-${arch}`] ?? null)
      : agentDesktopTarget(platform, arch, options.musl);

  const channel: ManagedRuntimeChannel<AgentDesktopRelease> = {
    id: 'agent-desktop',
    defaultArgs: [],
    async resolveRelease() {
      const target = targetFor();
      if (target === null) return null;
      return {
        version: AGENT_DESKTOP_VERSION,
        url: `${baseUrl}/agent-desktop-v${AGENT_DESKTOP_VERSION}-${target.triple}.tar.gz`,
        target,
      };
    },
    async stage(release, stagingDir, ctx) {
      const response = await safeFetch(ctx.fetchImpl, release.url, {
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        maxBytes: MAX_DOWNLOAD_BYTES,
      });
      if (!response.ok) throw new Error(`agent-desktop download: HTTP ${response.status}`);
      const archiveSha256 = createHash('sha256').update(response.bytes).digest('hex');
      if (archiveSha256 !== release.target.sha256) {
        throw new Error('agent-desktop archive checksum mismatch');
      }
      const tarball = join(stagingDir, 'agent-desktop.tar.gz');
      const unpacked = join(stagingDir, 'bin');
      writeFileSync(tarball, response.bytes);
      mkdirSync(unpacked);
      await exec('tar', ['-xzf', tarball, '-C', unpacked], { timeout: 60_000 });
      rmSync(tarball, { force: true });
      const found = readdirSync(unpacked).sort();
      if (found.join(',') !== [...release.target.files].sort().join(',')) {
        throw new Error(`agent-desktop archive holds ${found.join(', ')}`);
      }
      const binPath = join(unpacked, release.target.binary);
      if (!lstatSync(binPath).isFile())
        throw new Error('agent-desktop archive binary is not a file');
      if (!contains(realpathSync(stagingDir), realpathSync(binPath))) {
        throw new Error('agent-desktop archive binary escapes the archive');
      }
      for (const name of release.target.files) chmodSync(join(unpacked, name), 0o755);
      return { binRelPath: join('bin', release.target.binary), args: [], archiveSha256 };
    },
    launchFor(binPath, args) {
      return { command: binPath, args: [...args] };
    },
    validate(staged) {
      return runVersionValidation(staged.binPath, ['--version'], staged.version);
    },
  };

  return createManagedRuntime(channel, { ...options, root, updateChecksEnabled: () => false });
}

export interface AgentDesktopBinary {
  current(): string | undefined;
  resolve(): Promise<string | undefined>;
}

export function agentDesktopBinary(runtime: ManagedRuntime): AgentDesktopBinary {
  return {
    current: () => runtime.current()?.binPath,
    resolve: async () => (await runtime.update())?.binPath ?? runtime.current()?.binPath,
  };
}
