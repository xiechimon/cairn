import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import {
  client,
  methods,
  type NewSessionResponse,
  ndJsonStream,
  PROTOCOL_VERSION,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import {
  acpThoughtLevel,
  acpThoughtLevels,
  BRAND,
  compareVersions,
  DEFAULT_ANTIGRAVITY_MODELS,
  isInternalAntigravityModelId,
  sanitizeAccountName,
  type ThinkingLevel,
} from '@cairn/shared';
import { readRegularCredentialFile } from '@cairn/shared/credential-profile';
import {
  ANTIGRAVITY_ACP_ARGS,
  ANTIGRAVITY_CLI_MIN_VERSION,
  antigravityInstallRoot,
  FIRST_RUN_VERSION_PROBE_TIMEOUT_MS,
  insidePath,
  unsafeManagedVersion,
} from '@cairn/shared/managed-bin';
import { z } from 'zod';
import { childEnv } from '../child-env.js';
import { toolInstallRoot } from '../runtime-homes.js';
import { DAEMON_VERSION } from '../version.js';
import {
  createManagedRuntime,
  type ManagedRuntime,
  type ManagedRuntimeChannel,
  type ManagedRuntimeChannelContext,
  type ManagedRuntimeLease,
  type ManagedRuntimeOptions,
  type ManagedRuntimeRelease,
  type ManagedRuntimeValidationResult,
} from './managed-runtime.js';
import { contains } from './path-contains.js';

const exec = promisify(execFile);

const FETCH_TIMEOUT_MS = 15_000;
export const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_VERSION_LENGTH = 64;
const VERSION_PATTERN = /(?<!\d)\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/;
const SAFE_BINARY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const CLAUDE_RELEASES_BASE_URL = 'https://downloads.claude.ai/claude-code-releases';
const DEVIN_MANIFEST_URL = 'https://static.devin.ai/cli/current/manifest.json';
const DEVIN_ARCHIVE_HOST = 'static.devin.ai';
export const ANTIGRAVITY_CLI_MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
export const ANTIGRAVITY_CLI_ARCHIVE_PREFIX =
  'https://storage.googleapis.com/antigravity-public/antigravity-cli/';
const ANTIGRAVITY_DOWNLOAD_TIMEOUT_MS = 600_000;
const ANTIGRAVITY_PROBE_INIT_TIMEOUT_MS = 30_000;
const ANTIGRAVITY_PROBE_SESSION_TIMEOUT_MS = 30_000;
const ANTIGRAVITY_PROBE_UPDATE_IDLE_MS = 200;
const ANTIGRAVITY_PROBE_OVERALL_TIMEOUT_MS = 35_000;

export { antigravityInstallRoot };

function parseReportedVersion(stdout: string): string | null {
  const match = VERSION_PATTERN.exec(stdout);
  return match ? match[0] : null;
}

function isValidReleaseVersion(version: string): boolean {
  return (
    version.length <= MAX_VERSION_LENGTH &&
    !unsafeManagedVersion(version) &&
    parseReportedVersion(version) === version
  );
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}

export function isLoopbackHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function trustedHttpsUrl(url: string, host?: string, allowLoopbackHttp = false): boolean {
  try {
    const parsed = new URL(url);
    const protocolAllowed =
      parsed.protocol === 'https:' ||
      (allowLoopbackHttp && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
    if (!protocolAllowed) return false;
    return host === undefined || parsed.hostname === host;
  } catch {
    return false;
  }
}

function hostOf(url: string, allowLoopbackHttp = false): string | null {
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol === 'https:' ||
      (allowLoopbackHttp && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
    ) {
      return parsed.hostname;
    }
    return null;
  } catch {
    return null;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`response exceeds ${maxBytes} byte limit`);
    }
  }
  if (response.body === null) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error(`response exceeds ${maxBytes} byte limit`);
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`response exceeds ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function safeFetch(
  fetchImpl: typeof fetch,
  url: string,
  opts: {
    timeoutMs: number;
    allowedHost?: string;
    maxBytes: number;
    allowLoopbackHttp?: boolean;
  },
): Promise<{ status: number; ok: boolean; bytes: Buffer }> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!trustedHttpsUrl(current, opts.allowedHost, opts.allowLoopbackHttp)) {
      throw new Error(`untrusted url: ${current}`);
    }
    const response = await fetchImpl(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (
      response.url !== '' &&
      !trustedHttpsUrl(response.url, opts.allowedHost, opts.allowLoopbackHttp)
    ) {
      throw new Error(`untrusted redirect destination: ${response.url}`);
    }
    if (
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308
    ) {
      const location = response.headers.get('location');
      if (location === null) throw new Error(`redirect without location: HTTP ${response.status}`);
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) {
      return { status: response.status, ok: false, bytes: Buffer.alloc(0) };
    }
    const bytes = await readBoundedBytes(response, opts.maxBytes);
    return { status: response.status, ok: true, bytes };
  }
  throw new Error('too many redirects');
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  allowedHost?: string,
  allowLoopbackHttp = false,
): Promise<unknown | null> {
  try {
    const res = await safeFetch(fetchImpl, url, {
      timeoutMs: FETCH_TIMEOUT_MS,
      ...(allowedHost !== undefined ? { allowedHost } : {}),
      maxBytes: MAX_METADATA_BYTES,
      allowLoopbackHttp,
    });
    if (!res.ok) return null;
    return parseJson(res.bytes.toString('utf8'));
  } catch {
    return null;
  }
}

async function fetchCachedText(
  ctx: ManagedRuntimeChannelContext,
  url: string,
  cacheName: string,
  useCache: boolean,
  allowedHost?: string,
  allowLoopbackHttp = false,
): Promise<string | null> {
  try {
    const res = await safeFetch(ctx.fetchImpl, url, {
      timeoutMs: FETCH_TIMEOUT_MS,
      ...(allowedHost !== undefined ? { allowedHost } : {}),
      maxBytes: MAX_METADATA_BYTES,
      allowLoopbackHttp,
    });
    if (!res.ok) throw new Error(`${cacheName} HTTP ${res.status}`);
    const text = res.bytes.toString('utf8');
    mkdirSync(ctx.root, { recursive: true });
    writeFileSync(join(ctx.root, cacheName), text);
    return text;
  } catch {
    if (!useCache) return null;
    try {
      return readFileSync(join(ctx.root, cacheName), 'utf8');
    } catch {
      return null;
    }
  }
}

export async function runVersionValidation(
  command: string,
  args: readonly string[],
  expectedVersion: string,
): Promise<ManagedRuntimeValidationResult> {
  const scratch = mkdtempSync(join(tmpdir(), 'cairn-rt-validate-'));
  try {
    const env = childEnv({
      HOME: scratch,
      XDG_CONFIG_HOME: join(scratch, 'config'),
      XDG_DATA_HOME: join(scratch, 'data'),
      XDG_CACHE_HOME: join(scratch, 'cache'),
      XDG_STATE_HOME: join(scratch, 'state'),
      CLAUDE_CONFIG_DIR: join(scratch, 'claude'),
      GEMINI_CLI_HOME: join(scratch, 'gemini'),
      SSH_AUTH_SOCK: '',
      SSH_AGENT_PID: '',
      OTEL_SDK_DISABLED: 'true',
      CLAUDE_CODE_ENABLE_TELEMETRY: '0',
    });
    const { stdout } = await exec(command, [...args], {
      timeout: FIRST_RUN_VERSION_PROBE_TIMEOUT_MS,
      encoding: 'utf8',
      env,
    });
    const reported = parseReportedVersion(stdout);
    if (reported === null) {
      return { ok: false, reason: 'version check returned no version string' };
    }
    if (reported !== expectedVersion) {
      return {
        ok: false,
        reason: `version check reported ${reported}, expected ${expectedVersion}`,
      };
    }
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `version check failed: ${message}` };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function isMuslLinux(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const report = process.report?.getReport?.() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined;
    return !report?.header?.glibcVersionRuntime;
  } catch {
    return false;
  }
}

function claudePlatformKey(platform: string, arch: string, musl: boolean): string | null {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) return `darwin-${arch}`;
  if (platform === 'linux' && (arch === 'arm64' || arch === 'x64')) {
    return musl ? `linux-${arch}-musl` : `linux-${arch}`;
  }
  if (platform === 'win32' && (arch === 'arm64' || arch === 'x64')) return `win32-${arch}`;
  return null;
}

const claudeManifestSchema = z.object({
  version: z.string(),
  platforms: z.record(
    z.string(),
    z.object({
      binary: z.string().regex(SAFE_BINARY_NAME),
      checksum: z.string().regex(/^[a-f0-9]{64}$/i),
      size: z.number().int().positive().max(MAX_DOWNLOAD_BYTES).optional(),
    }),
  ),
});

interface ClaudeRelease extends ManagedRuntimeRelease {
  binary: string;
  checksum: string;
  size?: number;
}

export interface ClaudeManagedOptions extends Omit<ManagedRuntimeOptions, 'root'> {
  root?: string;
  platform?: string;
  arch?: string;
  musl?: boolean;
  releaseBaseUrl?: string;
}

export function claudeInstallRoot(cairnHome: string): string {
  return toolInstallRoot(cairnHome, 'claude');
}

export function createClaudeManaged(options: ClaudeManagedOptions = {}): ManagedRuntime {
  const root = options.root ?? claudeInstallRoot(join(homedir(), BRAND.homeDirName));
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const musl = options.musl ?? (options.platform === undefined ? isMuslLinux() : false);
  const releaseBaseUrl = (options.releaseBaseUrl ?? CLAUDE_RELEASES_BASE_URL).replace(
    /(?<!\/)\/+$/,
    '',
  );
  const allowLoopbackHttp =
    options.releaseBaseUrl !== undefined && isLoopbackHttpUrl(releaseBaseUrl);
  const trustedHost = hostOf(releaseBaseUrl, allowLoopbackHttp);

  const channel: ManagedRuntimeChannel<ClaudeRelease> = {
    id: 'claude-code',
    defaultArgs: [],
    async resolveRelease(ctx) {
      const key = claudePlatformKey(platform, arch, musl);
      if (key === null || trustedHost === null) return null;
      let latestText: string;
      try {
        const res = await safeFetch(ctx.fetchImpl, `${releaseBaseUrl}/latest`, {
          timeoutMs: FETCH_TIMEOUT_MS,
          allowedHost: trustedHost,
          maxBytes: MAX_METADATA_BYTES,
          allowLoopbackHttp,
        });
        if (!res.ok) return null;
        latestText = res.bytes.toString('utf8').trim();
      } catch {
        return null;
      }
      if (!isValidReleaseVersion(latestText)) {
        ctx.log(`claude-code release channel returned invalid version: ${latestText}`);
        return null;
      }
      const rawManifest = await fetchJson(
        ctx.fetchImpl,
        `${releaseBaseUrl}/${latestText}/manifest.json`,
        trustedHost,
        allowLoopbackHttp,
      );
      const parsed = claudeManifestSchema.safeParse(rawManifest);
      if (!parsed.success) {
        ctx.log('claude-code manifest did not match the expected shape');
        return null;
      }
      if (parsed.data.version !== latestText) {
        ctx.log(`claude-code manifest version ${parsed.data.version} did not match ${latestText}`);
        return null;
      }
      const entry = parsed.data.platforms[key];
      if (entry === undefined) {
        ctx.log(`claude-code manifest has no binary for ${key}`);
        return null;
      }
      const url = `${releaseBaseUrl}/${latestText}/${key}/${entry.binary}`;
      if (!trustedHttpsUrl(url, trustedHost, allowLoopbackHttp)) return null;
      return {
        version: latestText,
        url,
        binary: entry.binary,
        checksum: entry.checksum.toLowerCase(),
        ...(entry.size !== undefined ? { size: entry.size } : {}),
      };
    },
    async stage(release, stagingDir, ctx) {
      if (trustedHost === null) throw new Error('claude-code release host is untrusted');
      const response = await safeFetch(ctx.fetchImpl, release.url, {
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        allowedHost: trustedHost,
        maxBytes: release.size ?? MAX_DOWNLOAD_BYTES,
        allowLoopbackHttp,
      });
      if (!response.ok) throw new Error(`claude-code download: HTTP ${response.status}`);
      const bytes = response.bytes;
      if (release.size !== undefined && bytes.byteLength !== release.size) {
        throw new Error('claude-code binary size mismatch');
      }
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (digest !== release.checksum) {
        throw new Error('claude-code binary checksum mismatch');
      }
      const target = join(stagingDir, release.binary);
      writeFileSync(target, bytes, { mode: 0o755 });
      chmodSync(target, 0o755);
      return {
        binRelPath: release.binary,
        args: [],
        archiveSha256: digest,
      };
    },
    launchFor(binPath, args) {
      return { command: binPath, args: [...args] };
    },
    validate(staged) {
      return runVersionValidation(staged.binPath, ['--version'], staged.version);
    },
  };

  return createManagedRuntime(channel, { ...options, root });
}

const devinManifestSchema = z.object({
  version: z.string(),
  platforms: z.record(
    z.string(),
    z.object({
      url: z.string().url(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/i),
    }),
  ),
});

const DEVIN_MANIFEST_TARGETS: Record<string, string> = {
  'darwin-aarch64': 'aarch64-apple-darwin',
  'darwin-x86_64': 'x86_64-apple-darwin',
  'linux-aarch64': 'aarch64-unknown-linux',
  'linux-x86_64': 'x86_64-unknown-linux',
};

function devinPlatformTarget(platform: string, arch: string): string | null {
  const os = platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : null;
  const cpu = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : null;
  if (os === null || cpu === null) return null;
  return DEVIN_MANIFEST_TARGETS[`${os}-${cpu}`] ?? null;
}

interface DevinRelease extends ManagedRuntimeRelease {
  archiveSha256: string;
}

export interface DevinManagedOptions extends Omit<ManagedRuntimeOptions, 'root'> {
  root?: string;
  platform?: string;
  arch?: string;
  manifestUrl?: string;
  archiveHost?: string;
}

export function devinInstallRoot(cairnHome: string): string {
  return toolInstallRoot(cairnHome, 'devin');
}

export function createDevinManaged(options: DevinManagedOptions = {}): ManagedRuntime {
  const root = options.root ?? devinInstallRoot(join(homedir(), BRAND.homeDirName));
  const home = options.home ?? join(root, 'home');
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const manifestUrl = options.manifestUrl ?? DEVIN_MANIFEST_URL;
  const archiveHost = options.archiveHost ?? DEVIN_ARCHIVE_HOST;
  const allowLoopbackHttp = options.manifestUrl !== undefined && isLoopbackHttpUrl(manifestUrl);
  const manifestHost = hostOf(manifestUrl, allowLoopbackHttp);

  const channel: ManagedRuntimeChannel<DevinRelease> = {
    id: 'devin',
    defaultArgs: ['acp'],
    async resolveRelease(ctx, opts) {
      const target = devinPlatformTarget(platform, arch);
      if (target === null || manifestHost === null) return null;
      const body = await fetchCachedText(
        ctx,
        manifestUrl,
        'manifest-cache.json',
        opts?.useCache ?? true,
        manifestHost,
        allowLoopbackHttp,
      );
      if (body === null) return null;
      const parsed = devinManifestSchema.safeParse(parseJson(body));
      if (!parsed.success) {
        ctx.log('devin manifest did not match the expected shape');
        return null;
      }
      const entry = parsed.data.platforms[target];
      if (entry === undefined) {
        ctx.log(`devin manifest has no archive for ${target}`);
        return null;
      }
      if (!isValidReleaseVersion(parsed.data.version)) {
        ctx.log(`devin manifest has an unsafe version: ${parsed.data.version}`);
        return null;
      }
      if (!trustedHttpsUrl(entry.url, archiveHost, allowLoopbackHttp)) {
        ctx.log(`devin manifest archive url is untrusted: ${entry.url}`);
        return null;
      }
      return {
        version: parsed.data.version,
        url: entry.url,
        archiveSha256: entry.sha256.toLowerCase(),
      };
    },
    async stage(release, stagingDir, ctx) {
      const response = await safeFetch(ctx.fetchImpl, release.url, {
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        allowedHost: archiveHost,
        maxBytes: MAX_DOWNLOAD_BYTES,
        allowLoopbackHttp,
      });
      if (!response.ok) throw new Error(`devin download: HTTP ${response.status}`);
      const bytes = response.bytes;
      const archiveSha256 = createHash('sha256').update(bytes).digest('hex');
      if (archiveSha256 !== release.archiveSha256) {
        throw new Error('devin archive checksum mismatch');
      }
      const tarball = join(stagingDir, 'devin.tar.gz');
      writeFileSync(tarball, bytes);
      await exec('tar', ['-xzf', tarball, '-C', stagingDir], { timeout: 60_000 });
      rmSync(tarball, { force: true });
      let binPath = join(stagingDir, 'bin', 'devin');
      if (!existsSync(binPath)) {
        const tops = readdirSync(stagingDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name);
        const top = tops[0];
        if (tops.length !== 1 || top === undefined) {
          throw new Error('devin archive layout unrecognized');
        }
        binPath = join(stagingDir, top, 'bin', 'devin');
        if (!existsSync(binPath)) throw new Error('devin archive has no binary');
      }
      if (!lstatSync(binPath).isFile()) throw new Error('devin archive binary is not a file');
      if (!contains(realpathSync(stagingDir), realpathSync(binPath))) {
        throw new Error('devin archive binary escapes the archive');
      }
      chmodSync(binPath, 0o755);
      return {
        binRelPath: binPath.slice(stagingDir.length + 1),
        args: ['acp'],
        archiveSha256,
      };
    },
    launchFor(binPath, args) {
      return { command: binPath, args: [...args] };
    },
    validate(staged) {
      return runVersionValidation(staged.binPath, ['--version'], staged.version);
    },
  };

  return createManagedRuntime(channel, { ...options, root, home });
}

const antigravityReleaseSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  url: z.string(),
  sha512: z.string().regex(/^[a-f0-9]{128}$/i),
});

interface AntigravityRelease extends ManagedRuntimeRelease {
  sha512: string;
  executableName: string;
  format: 'tar.gz' | 'exe';
}

export interface AntigravityModel {
  id: string;
  name: string;
  thinkingLevels?: ThinkingLevel[];
  thinkingDefault?: ThinkingLevel;
}

export interface AntigravityInstall {
  version: string;
  binPath: string;
  args: string[];
  source: 'local' | 'managed';
  authenticated: boolean;
  accountName?: string | null;
  models: AntigravityModel[];
}

export function readAntigravityAccountName(homeDir: string): string | null {
  if (homeDir.trim() === '') return null;
  const geminiDir = join(homeDir, '.gemini');
  const acpDir = join(geminiDir, 'antigravity-acp');
  let realAcpDir: string;
  try {
    const geminiStat = lstatSync(geminiDir);
    if (!geminiStat.isDirectory() || geminiStat.isSymbolicLink()) return null;
    const acpStat = lstatSync(acpDir);
    if (!acpStat.isDirectory() || acpStat.isSymbolicLink()) return null;
    realAcpDir = realpathSync(acpDir);
    if (!insidePath(realpathSync(homeDir), realAcpDir)) return null;
  } catch {
    return null;
  }
  for (const filename of ['antigravity-oauth-token', 'acp_token.json']) {
    const filePath = join(realAcpDir, filename);
    try {
      if (realpathSync(filePath) !== filePath) continue;
    } catch {
      continue;
    }
    const raw = readRegularCredentialFile(filePath, { singleLink: true });
    if (raw === null) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const obj = parsed as { id_token_email?: unknown; email?: unknown };
      for (const candidate of [obj.id_token_email, obj.email]) {
        const clean = sanitizeAccountName(candidate);
        if (clean !== null) return clean;
      }
    } catch {}
  }
  return null;
}

export type AntigravityProbeOutcome =
  | { kind: 'ok'; install: AntigravityInstall }
  | { kind: 'timeout' }
  | { kind: 'not-installed' }
  | { kind: 'error'; message: string };

export interface AntigravityManaged {
  current(): AntigravityInstall | null;
  acquire?(): ManagedRuntimeLease | null;
  ensure(): Promise<AntigravityInstall | null>;
  probe(): Promise<AntigravityInstall | null>;
  probeDetailed?(): Promise<AntigravityProbeOutcome>;
}

export interface AntigravityManagedOptions {
  root?: string;
  platform?: string;
  arch?: string;
  musl?: boolean;
  fetchImpl?: typeof fetch;
  manifestBaseUrl?: string;
  archiveUrlPrefix?: string;
  versionProbe?: boolean;
  validateBinary?: (bin: { version: string; binPath: string; args: string[] }) => Promise<boolean>;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  probeInitTimeoutMs?: number;
  probeSessionTimeoutMs?: number;
  probeOverallTimeoutMs?: number;
  probeBinary?: (
    binPath: string,
    args: string[],
    source: 'local' | 'managed',
    knownVersion?: string,
  ) => Promise<AntigravityInstall | null>;
}

export function antigravityCliTarget(platform: string, arch: string, musl = false): string | null {
  if (!['darwin', 'linux', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
    return null;
  }
  const os = platform === 'win32' ? 'windows' : platform;
  const cpu = arch === 'x64' ? 'amd64' : arch;
  return `${os}_${cpu}${platform === 'linux' && musl ? '_musl' : ''}`;
}

export function parseAntigravityCliRelease(
  value: unknown,
  platform: string,
  arch: string,
  musl: boolean,
  archiveUrlPrefix: string,
): AntigravityRelease | null {
  if (antigravityCliTarget(platform, arch, musl) === null) return null;
  const parsed = antigravityReleaseSchema.safeParse(value);
  if (!parsed.success) return null;
  const manifest = parsed.data;
  if (compareVersions(manifest.version, ANTIGRAVITY_CLI_MIN_VERSION) < 0) return null;
  const os = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : 'linux';
  const cpu = arch === 'x64' ? 'x64' : 'arm64';
  const suffix = platform === 'linux' && musl ? '_musl' : '';
  const extension = platform === 'win32' ? 'exe' : 'tar.gz';
  const folder = `${platform === 'win32' ? 'windows' : platform}-${arch === 'arm64' ? 'arm' : 'x64'}${suffix ? '-musl' : ''}`;
  const prefix = `${archiveUrlPrefix}${manifest.version}-`;
  const rest = manifest.url.startsWith(prefix) ? manifest.url.slice(prefix.length) : '';
  if (
    !/^\d+\//.test(rest) ||
    rest.replace(/^\d+\//, '') !== `${folder}/cli_${os}_${cpu}${suffix}.${extension}`
  ) {
    return null;
  }
  return {
    version: manifest.version,
    url: manifest.url,
    sha512: manifest.sha512.toLowerCase(),
    executableName: platform === 'win32' ? 'agy.exe' : 'antigravity',
    format: platform === 'win32' ? 'exe' : 'tar.gz',
  };
}

const ANTIGRAVITY_PROBE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TERM',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'CLOUDSDK_CORE_PROJECT',
];

export function antigravityProbeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { AGY_CLI_DISABLE_AUTO_UPDATE: '1' };
  for (const key of ANTIGRAVITY_PROBE_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function defaultAntigravityModels(): AntigravityModel[] {
  return DEFAULT_ANTIGRAVITY_MODELS.map(({ id, name, thinkingLevels, thinkingDefault }) => ({
    id,
    name,
    ...(thinkingLevels === undefined ? {} : { thinkingLevels }),
    ...(thinkingDefault === undefined ? {} : { thinkingDefault }),
  }));
}

function antigravityThoughtChoiceOf(
  options: readonly SessionConfigOption[],
): Pick<AntigravityModel, 'thinkingLevels' | 'thinkingDefault'> {
  const option = options.find(
    (entry) =>
      entry.category === 'thought_level' || entry.id === 'thought_level' || entry.id === 'effort',
  );
  if (option?.type !== 'select') return { thinkingLevels: [] };
  const thinkingLevels = acpThoughtLevels(
    option.options.flatMap((entry) =>
      'options' in entry ? entry.options.map((item) => item.value) : [entry.value],
    ),
  );
  const thinkingDefault = acpThoughtLevel(option.currentValue);
  return thinkingDefault === undefined ? { thinkingLevels } : { thinkingLevels, thinkingDefault };
}

class AntigravityProbeTimeoutError extends Error {
  constructor(label: string) {
    super(`${label} timeout`);
    this.name = 'AntigravityProbeTimeoutError';
  }
}

function withinTimeout<T>(request: Promise<T>, label: string, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return Promise.reject(new AntigravityProbeTimeoutError(label));
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    request,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AntigravityProbeTimeoutError(label)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function extractAntigravityModels(
  configOptions: readonly SessionConfigOption[] | null | undefined,
  response: NewSessionResponse,
): AntigravityModel[] {
  const modelOption = configOptions?.find((option) => option.category === 'model');
  if (modelOption?.type === 'select') {
    const seen = new Set<string>();
    const models: AntigravityModel[] = [];
    const currentThought = antigravityThoughtChoiceOf(configOptions ?? []);
    for (const entry of modelOption.options) {
      const items = 'options' in entry ? entry.options : [entry];
      for (const item of items) {
        if (item.value === '' || seen.has(item.value) || isInternalAntigravityModelId(item.value)) {
          continue;
        }
        seen.add(item.value);
        models.push({
          id: item.value,
          name: item.name || item.value,
          ...(item.value === modelOption.currentValue && currentThought.thinkingLevels !== undefined
            ? currentThought
            : {}),
        });
      }
    }
    if (models.length > 0) return models;
  }
  const legacy = (response as { models?: { availableModels?: unknown } }).models?.availableModels;
  if (Array.isArray(legacy)) {
    const seen = new Set<string>();
    const models: AntigravityModel[] = [];
    for (const entry of legacy) {
      if (typeof entry !== 'object' || entry === null) continue;
      const { modelId, name } = entry as { modelId?: unknown; name?: unknown };
      if (
        typeof modelId !== 'string' ||
        modelId === '' ||
        seen.has(modelId) ||
        isInternalAntigravityModelId(modelId)
      ) {
        continue;
      }
      seen.add(modelId);
      models.push({ id: modelId, name: typeof name === 'string' && name !== '' ? name : modelId });
    }
    if (models.length > 0) return models;
  }
  return defaultAntigravityModels();
}

function reportedAntigravityVersionMatches(
  reported: string | undefined,
  expected: string,
): boolean {
  if (reported === undefined || reported === '') return false;
  if (compareVersions(reported, ANTIGRAVITY_CLI_MIN_VERSION) < 0) return false;
  return (
    reported === expected ||
    reported.startsWith(`${expected}-`) ||
    reported.startsWith(`${expected}+`)
  );
}

async function inspectAntigravityTarArchive(archivePath: string): Promise<void> {
  const [listResult, verboseResult] = await Promise.all([
    exec('tar', ['-tzf', archivePath], { timeout: 60_000 }),
    exec('tar', ['-tvzf', archivePath], { timeout: 60_000 }),
  ]);
  const entries = listResult.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  for (const entry of entries) {
    if (entry.startsWith('/') || entry.split(/[/\\]/).includes('..')) {
      throw new Error('antigravity archive entry escapes the target directory');
    }
  }
  const detailLines = verboseResult.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  let regularFiles = 0;
  for (const line of detailLines) {
    const kind = line[0];
    if (kind === '-') {
      regularFiles += 1;
    } else if (kind !== 'd') {
      throw new Error('antigravity archive contains an unsupported entry type');
    }
  }
  if (regularFiles !== 1) throw new Error('antigravity archive layout unrecognized');
}

function walkFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      found.push(...walkFiles(path));
    } else if (entry.isFile()) {
      found.push(path);
    }
  }
  return found;
}

export async function validateAntigravityBinary(
  candidate: { version: string; binPath: string; args: string[] },
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const validationDir = mkdtempSync(join(tmpdir(), 'cairn-agy-validate-'));
  const child = spawn(candidate.binPath, candidate.args, {
    cwd: validationDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...antigravityProbeEnv(baseEnv),
      HOME: validationDir,
      TMPDIR: validationDir,
    },
  });
  child.stderr.resume();
  const app = client({ name: 'cairn' });
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );
  const connection = app.connect(stream);
  child.once('error', (error) => connection.close(error));
  child.once('exit', (code) =>
    connection.close(new Error(`antigravity validate exited (${code})`)),
  );

  try {
    const initialized = await withinTimeout(
      connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, session: {} },
        clientInfo: { name: 'cairn', version: DAEMON_VERSION },
      }),
      'validate initialize',
      ANTIGRAVITY_PROBE_INIT_TIMEOUT_MS,
    );
    if (initialized.protocolVersion !== PROTOCOL_VERSION) return false;
    if (!reportedAntigravityVersionMatches(initialized.agentInfo?.version, candidate.version)) {
      return false;
    }
    const caps = initialized.agentCapabilities;
    return caps?.loadSession === true || caps?.sessionCapabilities?.resume !== undefined;
  } catch {
    return false;
  } finally {
    connection.close();
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 500);
    killTimer.unref();
    rmSync(validationDir, { recursive: true, force: true });
  }
}

interface ProbeTimeouts {
  initMs: number;
  sessionMs: number;
  overallMs: number;
}

async function probeAntigravityBinary(
  binPath: string,
  args: string[],
  source: 'local' | 'managed',
  knownVersion: string | undefined,
  env: NodeJS.ProcessEnv,
  timeouts: ProbeTimeouts,
): Promise<AntigravityProbeOutcome> {
  const deadline = Date.now() + timeouts.overallMs;
  const remainingMs = () => deadline - Date.now();
  const probeDir = mkdtempSync(join(tmpdir(), 'cairn-agy-probe-'));
  const child = spawn(binPath, args, {
    cwd: probeDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });
  child.stderr.resume();
  const app = client({ name: 'cairn' });
  const bufferedUpdates = new Map<string, readonly SessionConfigOption[]>();
  let sessionId: string | undefined;
  let latestConfigOptions: readonly SessionConfigOption[] | null | undefined;
  let collectingUpdates = true;
  let updateTimer: ReturnType<typeof setTimeout> | undefined;
  let finishUpdates = () => {};
  let childExited = false;
  const extendUpdateWindow = () => {
    clearTimeout(updateTimer);
    const left = remainingMs();
    if (left <= 0) {
      finishUpdates();
      return;
    }
    updateTimer = setTimeout(finishUpdates, Math.min(ANTIGRAVITY_PROBE_UPDATE_IDLE_MS, left));
  };
  app.onNotification(methods.client.session.update, ({ params }) => {
    if (!collectingUpdates || params.update.sessionUpdate !== 'config_option_update') return;
    const options = params.update.configOptions;
    if (!Array.isArray(options)) return;
    if (sessionId === undefined) {
      if (bufferedUpdates.has(params.sessionId) || bufferedUpdates.size < 16) {
        bufferedUpdates.set(params.sessionId, options);
      }
      return;
    }
    if (params.sessionId !== sessionId) return;
    latestConfigOptions = options;
    extendUpdateWindow();
  });
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );
  const connection = app.connect(stream);
  child.once('error', (error) => {
    childExited = true;
    finishUpdates();
    connection.close(error);
  });
  child.once('exit', (code) => {
    childExited = true;
    finishUpdates();
    connection.close(new Error(`antigravity probe exited (${code})`));
  });

  try {
    const initialized = await withinTimeout(
      connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, session: {} },
        clientInfo: { name: 'cairn', version: DAEMON_VERSION },
      }),
      'probe initialize',
      Math.min(timeouts.initMs, remainingMs()),
    );
    const version = initialized.agentInfo?.version ?? knownVersion ?? 'unknown';
    try {
      const created = await withinTimeout(
        connection.agent.request<NewSessionResponse>(methods.agent.session.new, {
          cwd: probeDir,
          mcpServers: [],
        }),
        'probe session',
        Math.min(timeouts.sessionMs, remainingMs()),
      );
      sessionId = created.sessionId;
      latestConfigOptions = bufferedUpdates.get(created.sessionId) ?? created.configOptions;
      if (!childExited && remainingMs() > 0) {
        await new Promise<void>((resolve) => {
          finishUpdates = resolve;
          extendUpdateWindow();
        });
      }
      collectingUpdates = false;
      clearTimeout(updateTimer);
      const models = extractAntigravityModels(latestConfigOptions, created);
      const accountName = readAntigravityAccountName(env.HOME?.trim() || homedir());
      return {
        kind: 'ok',
        install: {
          version,
          binPath,
          args,
          source,
          authenticated: true,
          ...(accountName !== null ? { accountName } : {}),
          models,
        },
      };
    } catch (error) {
      if (error instanceof AntigravityProbeTimeoutError) return { kind: 'timeout' };
      return {
        kind: 'ok',
        install: {
          version,
          binPath,
          args,
          source,
          authenticated: false,
          models: defaultAntigravityModels(),
        },
      };
    }
  } catch (error) {
    if (error instanceof AntigravityProbeTimeoutError) return { kind: 'timeout' };
    return {
      kind: 'error',
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    collectingUpdates = false;
    clearTimeout(updateTimer);
    connection.close();
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 500);
    killTimer.unref();
    rmSync(probeDir, { recursive: true, force: true });
  }
}

export function createAntigravityManaged(
  options: AntigravityManagedOptions = {},
): AntigravityManaged & { probeDetailed(): Promise<AntigravityProbeOutcome> } {
  const root = options.root ?? antigravityInstallRoot(join(homedir(), BRAND.homeDirName));
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const musl = options.musl ?? (options.platform === undefined ? isMuslLinux() : false);
  const manifestBase = (options.manifestBaseUrl ?? ANTIGRAVITY_CLI_MANIFEST_BASE).replace(
    /(?<!\/)\/+$/,
    '',
  );
  const archiveUrlPrefix = options.archiveUrlPrefix ?? ANTIGRAVITY_CLI_ARCHIVE_PREFIX;
  const allowLoopbackHttp =
    options.manifestBaseUrl !== undefined && isLoopbackHttpUrl(manifestBase);
  const manifestHost = hostOf(manifestBase, allowLoopbackHttp);
  const archiveHost = hostOf(archiveUrlPrefix, allowLoopbackHttp);
  const env = antigravityProbeEnv(options.env ?? process.env);
  const log = options.log ?? (() => {});
  const timeouts: ProbeTimeouts = {
    initMs: options.probeInitTimeoutMs ?? ANTIGRAVITY_PROBE_INIT_TIMEOUT_MS,
    sessionMs: options.probeSessionTimeoutMs ?? ANTIGRAVITY_PROBE_SESSION_TIMEOUT_MS,
    overallMs: options.probeOverallTimeoutMs ?? ANTIGRAVITY_PROBE_OVERALL_TIMEOUT_MS,
  };
  const probeImpl: (
    binPath: string,
    args: string[],
    source: 'local' | 'managed',
    knownVersion?: string,
  ) => Promise<AntigravityProbeOutcome> =
    options.probeBinary !== undefined
      ? async (binPath, args, source, knownVersion) => {
          const result = await options.probeBinary?.(binPath, args, source, knownVersion);
          return result !== undefined && result !== null
            ? { kind: 'ok', install: result }
            : { kind: 'error', message: 'antigravity probe failed' };
        }
      : (binPath, args, source, knownVersion) =>
          probeAntigravityBinary(binPath, args, source, knownVersion, env, timeouts);

  const channel: ManagedRuntimeChannel<AntigravityRelease> = {
    id: 'antigravity',
    defaultArgs: [...ANTIGRAVITY_ACP_ARGS],
    acceptMarker(marker) {
      return marker.runtime === 'agy-cli';
    },
    async resolveRelease(ctx, opts) {
      const target = antigravityCliTarget(platform, arch, musl);
      if (target === null || manifestHost === null) return null;
      const body = await fetchCachedText(
        ctx,
        `${manifestBase}/${target}.json`,
        'channel-cache.json',
        opts?.useCache ?? true,
        manifestHost,
        allowLoopbackHttp,
      );
      if (body === null) return null;
      const release = parseAntigravityCliRelease(
        parseJson(body),
        platform,
        arch,
        musl,
        archiveUrlPrefix,
      );
      if (release === null) {
        ctx.log('antigravity release manifest did not match the expected channel layout');
        return null;
      }
      return release;
    },
    async stage(release, stagingDir, ctx) {
      if (archiveHost === null) throw new Error('antigravity release host is untrusted');
      const response = await safeFetch(ctx.fetchImpl, release.url, {
        timeoutMs: ANTIGRAVITY_DOWNLOAD_TIMEOUT_MS,
        allowedHost: archiveHost,
        maxBytes: MAX_DOWNLOAD_BYTES,
        allowLoopbackHttp,
      });
      if (!response.ok) throw new Error(`antigravity download: HTTP ${response.status}`);
      const bytes = response.bytes;
      if (createHash('sha512').update(bytes).digest('hex') !== release.sha512) {
        throw new Error('antigravity archive checksum mismatch');
      }
      let binPath: string;
      if (release.format === 'exe') {
        binPath = join(stagingDir, release.executableName);
        writeFileSync(binPath, bytes, { mode: 0o755 });
      } else {
        const unpack = join(stagingDir, 'unpack');
        mkdirSync(unpack);
        const archivePath = join(stagingDir, 'antigravity.tar.gz');
        writeFileSync(archivePath, bytes);
        await inspectAntigravityTarArchive(archivePath);
        await exec('tar', ['-xzf', archivePath, '-C', unpack], { timeout: 60_000 });
        rmSync(archivePath, { force: true });
        const files = walkFiles(unpack);
        if (files.length !== 1) throw new Error('antigravity archive layout unrecognized');
        const extracted = files[0] as string;
        if (!insidePath(realpathSync(unpack), realpathSync(extracted))) {
          throw new Error('antigravity archive binary escapes the archive');
        }
        binPath = join(stagingDir, release.executableName);
        renameSync(extracted, binPath);
        rmSync(unpack, { recursive: true, force: true });
        chmodSync(binPath, 0o755);
      }
      rmSync(join(ctx.root, 'registry-cache.json'), { force: true });
      return {
        runtime: 'agy-cli',
        binRelPath: release.executableName,
        args: [...ANTIGRAVITY_ACP_ARGS],
        archiveSha512: release.sha512,
      };
    },
    launchFor(binPath, args) {
      return { command: binPath, args: [...args] };
    },
    async validate(staged) {
      if (options.versionProbe !== false) {
        const versionCheck = await runVersionValidation(
          staged.binPath,
          ['--version'],
          staged.version,
        );
        if (!versionCheck.ok) return versionCheck;
      }
      const valid = options.validateBinary
        ? await options
            .validateBinary({ version: staged.version, binPath: staged.binPath, args: staged.args })
            .catch(() => false)
        : options.probeBinary !== undefined
          ? (await probeImpl(staged.binPath, staged.args, 'managed', staged.version)).kind === 'ok'
          : await validateAntigravityBinary(
              { version: staged.version, binPath: staged.binPath, args: staged.args },
              env,
            );
      return valid
        ? { ok: true }
        : { ok: false, reason: `antigravity ${staged.version} failed the ACP validation` };
    },
  };

  const runtime = createManagedRuntime(channel, {
    root,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    log,
  });

  let cached: AntigravityInstall | null = null;
  let pendingEnsure: Promise<AntigravityInstall | null> | null = null;
  let pendingProbe: Promise<AntigravityProbeOutcome> | null = null;

  function cachedInstall(): AntigravityInstall | null {
    if (cached !== null && !existsSync(cached.binPath)) cached = null;
    return cached;
  }

  function current(): AntigravityInstall | null {
    const hit = cachedInstall();
    const managed = runtime.current();
    if (managed === null) {
      cached = null;
      return null;
    }
    if (hit !== null && hit.binPath === managed.binPath && hit.version === managed.version) {
      return hit;
    }
    return {
      version: managed.version,
      binPath: managed.binPath,
      args: managed.args,
      source: 'managed',
      authenticated: false,
      models: defaultAntigravityModels(),
    };
  }

  async function probeDetailed(): Promise<AntigravityProbeOutcome> {
    if (pendingProbe !== null) return pendingProbe;
    pendingProbe = (async (): Promise<AntigravityProbeOutcome> => {
      const managed = runtime.current();
      if (managed === null) {
        cached = null;
        return { kind: 'not-installed' };
      }
      const outcome = await probeImpl(managed.binPath, managed.args, 'managed', managed.version);
      if (outcome.kind === 'ok') {
        cached = outcome.install;
      } else if (outcome.kind !== 'timeout') {
        cached = null;
      }
      return outcome;
    })().finally(() => {
      pendingProbe = null;
    });
    return pendingProbe;
  }

  async function probe(): Promise<AntigravityInstall | null> {
    const outcome = await probeDetailed();
    if (outcome.kind === 'ok') return outcome.install;
    if (outcome.kind === 'timeout') return cachedInstall();
    return null;
  }

  async function ensure(): Promise<AntigravityInstall | null> {
    if (pendingEnsure !== null) return pendingEnsure;
    pendingEnsure = (async () => {
      const managed =
        runtime.current() === null
          ? await runtime.ensure()
          : ((await runtime.update()) ?? runtime.current());
      if (managed === null) return current();
      const outcome = await probeImpl(managed.binPath, managed.args, 'managed', managed.version);
      if (outcome.kind === 'ok') {
        cached = outcome.install;
        return outcome.install;
      }
      return current();
    })().finally(() => {
      pendingEnsure = null;
    });
    return pendingEnsure;
  }

  return { current, acquire: () => runtime.acquire(), ensure, probe, probeDetailed };
}
