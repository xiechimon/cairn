import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { BRAND } from '@cairn/shared';

export type RuntimeId = 'claude' | 'pi' | 'devin' | 'antigravity';
export type ManagedHarness = RuntimeId | 'codex';

export interface MaterializedRuntimeHome {
  harness: ManagedHarness;
  accountId: string;
  rootDir: string;
  homeDir: string;
  configDir: string;
  env: Record<string, string>;
  keychainService?: string;
  codexConfigPath?: string;
}

const NON_SENSITIVE_HOME_LINKS = ['.gitconfig', '.ssh'] as const;
const NON_SENSITIVE_HARNESS_LINKS = ['settings.json', 'AGENTS.md', 'skills'] as const;

export function claudeKeychainService(configDir: string): string {
  const hash = createHash('sha256').update(resolve(configDir)).digest('hex').slice(0, 8);
  return `Claude Code-credentials-${hash}`;
}

function ensureDir0700(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function safeSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === '.' || trimmed === '..' || /[/\\\0]/.test(trimmed)) {
    throw new Error(`Invalid ${label} for runtime home: ${value}`);
  }
  return trimmed;
}

function symlinkIfPresent(source: string, target: string): void {
  if (!existsSync(source)) return;
  try {
    lstatSync(target);
    return;
  } catch {
    symlinkSync(source, target);
  }
}

function ensureCodexFileCredentialStore(codexHome: string): string {
  const configPath = join(codexHome, 'config.toml');
  const line = 'cli_auth_credentials_store = "file"';
  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const pattern = /^\s*cli_auth_credentials_store\s*=.*$/m;
  const next = pattern.test(existing)
    ? existing.replace(pattern, line)
    : existing.length === 0 || existing.endsWith('\n')
      ? `${existing}${line}\n`
      : `${existing}\n${line}\n`;
  writeFileSync(configPath, next, { mode: 0o600 });
  chmodSync(configPath, 0o600);
  return configPath;
}

/**
 * Materializes 0700 per-account isolated runtime homes without modifying host
 * `~/.claude` or `~/.codex`, and locks session `resume` affinity to the
 * original `accountId`.
 */
export class RuntimeHomeMaterializer {
  private readonly affinityPath: string;
  private readonly affinity = new Map<string, { harness: ManagedHarness; accountId: string }>();

  constructor(
    private readonly cairnHome: string,
    private readonly userHome: string = homedir(),
  ) {
    this.affinityPath = join(cairnHome, 'homes', 'accounts', 'session-affinity.json');
    try {
      const raw = JSON.parse(readFileSync(this.affinityPath, 'utf8')) as Record<
        string,
        { harness: ManagedHarness; accountId: string }
      >;
      for (const [sid, entry] of Object.entries(raw)) {
        if (entry && typeof entry.accountId === 'string' && typeof entry.harness === 'string') {
          this.affinity.set(sid, entry);
        }
      }
    } catch {
      // No persisted affinity yet.
    }
  }

  resolveAccount(harness: ManagedHarness, accountId: string, sessionId?: string): string {
    if (!sessionId) return safeSegment(accountId, 'accountId');
    const existing = this.affinity.get(sessionId);
    if (existing && existing.harness === harness) return existing.accountId;
    const safeAccount = safeSegment(accountId, 'accountId');
    this.affinity.set(sessionId, { harness, accountId: safeAccount });
    ensureDir0700(dirname(this.affinityPath));
    writeFileSync(this.affinityPath, JSON.stringify(Object.fromEntries(this.affinity), null, 2), {
      mode: 0o600,
    });
    chmodSync(this.affinityPath, 0o600);
    return safeAccount;
  }

  materialize(opts: {
    harness: ManagedHarness;
    accountId: string;
    sessionId?: string;
  }): MaterializedRuntimeHome {
    const harness = safeSegment(opts.harness, 'harness') as ManagedHarness;
    const accountId = this.resolveAccount(harness, opts.accountId, opts.sessionId);
    const rootDir = join(this.cairnHome, 'homes', 'accounts', harness, accountId);
    const homeDir = join(rootDir, 'home');
    const xdgConfigHome = join(rootDir, 'config');
    const xdgDataHome = join(rootDir, 'data');
    const xdgCacheHome = join(rootDir, 'cache');
    const xdgStateHome = join(rootDir, 'state');
    const configDir = join(rootDir, harness);

    for (const dir of [
      rootDir,
      homeDir,
      xdgConfigHome,
      xdgDataHome,
      xdgCacheHome,
      xdgStateHome,
      configDir,
    ]) {
      ensureDir0700(dir);
    }

    for (const name of NON_SENSITIVE_HOME_LINKS) {
      symlinkIfPresent(join(this.userHome, name), join(homeDir, name));
    }

    const hostConfigDir =
      harness === 'claude' || harness === 'codex' ? join(this.userHome, `.${harness}`) : null;
    if (hostConfigDir !== null) {
      for (const name of NON_SENSITIVE_HARNESS_LINKS) {
        symlinkIfPresent(join(hostConfigDir, name), join(configDir, name));
      }
    }

    const env: Record<string, string> = {
      HOME: homeDir,
      XDG_CONFIG_HOME: xdgConfigHome,
      XDG_DATA_HOME: xdgDataHome,
      XDG_CACHE_HOME: xdgCacheHome,
      XDG_STATE_HOME: xdgStateHome,
    };

    if (harness === 'claude') {
      env.CLAUDE_CONFIG_DIR = configDir;
      return {
        harness,
        accountId,
        rootDir,
        homeDir,
        configDir,
        env,
        keychainService: claudeKeychainService(configDir),
      };
    }

    if (harness === 'codex') {
      env.CODEX_HOME = configDir;
      return {
        harness,
        accountId,
        rootDir,
        homeDir,
        configDir,
        env,
        codexConfigPath: ensureCodexFileCredentialStore(configDir),
      };
    }

    return { harness, accountId, rootDir, homeDir, configDir, env };
  }
}

export function runtimeHome(cairnHome: string, name: string): string {
  return join(cairnHome, 'homes', name);
}

export function claudeConfigHome(cairnHome: string): string {
  return runtimeHome(cairnHome, 'claude');
}

export function piHome(cairnHome: string): string {
  return runtimeHome(cairnHome, 'pi');
}

export function toolInstallRoot(cairnHome: string, name: string): string {
  return join(cairnHome, 'tools', name);
}

export function agentConfigImportMarker(cairnHome: string): string {
  return join(cairnHome, 'imports', 'agent-config.json');
}

function moveIfAbsent(from: string, to: string): boolean {
  if (!existsSync(from) || existsSync(to)) return false;
  if (lstatSync(from).isSymbolicLink()) return false;
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  renameSync(from, to);
  return true;
}

export function migrateRuntimeHomes(cairnHome: string, realHome = homedir()): string[] {
  const moved: string[] = [];
  const move = (from: string, to: string, label: string) => {
    try {
      if (moveIfAbsent(from, to)) moved.push(label);
    } catch {}
  };
  move(join(cairnHome, 'claude'), claudeConfigHome(cairnHome), 'claude');
  move(join(cairnHome, 'agent-runtime'), piHome(cairnHome), 'agent-runtime');
  const legacyHomes = join(cairnHome, 'agent-homes');
  try {
    for (const entry of readdirSync(legacyHomes)) {
      move(join(legacyHomes, entry), runtimeHome(cairnHome, entry), `agent-homes/${entry}`);
    }
  } catch {}
  if (resolve(cairnHome) === resolve(join(realHome, BRAND.homeDirName))) {
    const legacyTools = join(realHome, '.local', 'share', 'cairn');
    for (const name of ['devin', 'antigravity']) {
      move(join(legacyTools, name), toolInstallRoot(cairnHome, name), `tools/${name}`);
    }
  }
  move(
    join(toolInstallRoot(cairnHome, 'devin'), 'home'),
    runtimeHome(cairnHome, 'devin'),
    'devin-home',
  );
  return moved;
}

export function removeRetiredRuntimeDirs(cairnHome: string): string[] {
  const removed: string[] = [];
  for (const [label, path] of [
    ['tools/doubao', toolInstallRoot(cairnHome, 'doubao')],
    ['homes/doubao', runtimeHome(cairnHome, 'doubao')],
    ['tools/gemini', toolInstallRoot(cairnHome, 'gemini')],
    ['homes/gemini', runtimeHome(cairnHome, 'gemini')],
  ] as const) {
    try {
      lstatSync(path);
    } catch {
      continue;
    }
    try {
      rmSync(path, { recursive: true, force: true });
      removed.push(label);
    } catch {}
  }
  return removed;
}
