import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  claudeConfigHome,
  claudeKeychainService,
  migrateRuntimeHomes,
  piHome,
  RuntimeHomeMaterializer,
  removeRetiredRuntimeDirs,
  runtimeHome,
  toolInstallRoot,
} from '../src/runtime-homes.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

function tmp(): string {
  const dir = makeTestTempDir('runtime-homes-');
  dirs.push(dir);
  return dir;
}

describe('migrateRuntimeHomes', () => {
  test('moves every legacy layout into homes/ and tools/', () => {
    const real = join(tmp(), 'real');
    const cairn = join(real, '.cairn');
    for (const dir of [
      join(cairn, 'claude'),
      join(cairn, 'agent-runtime'),
      join(cairn, 'agent-homes', 'gemini'),
      join(real, '.local', 'share', 'cairn', 'devin', 'home'),
      join(real, '.local', 'share', 'cairn', 'antigravity'),
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    const moved = migrateRuntimeHomes(cairn, real);

    expect(moved.sort()).toEqual(
      [
        'agent-homes/gemini',
        'agent-runtime',
        'claude',
        'devin-home',
        'tools/antigravity',
        'tools/devin',
      ].sort(),
    );
    expect(existsSync(claudeConfigHome(cairn))).toBe(true);
    expect(existsSync(piHome(cairn))).toBe(true);
    expect(existsSync(runtimeHome(cairn, 'gemini'))).toBe(true);
    expect(existsSync(runtimeHome(cairn, 'devin'))).toBe(true);
    expect(existsSync(toolInstallRoot(cairn, 'devin'))).toBe(true);
    expect(existsSync(toolInstallRoot(cairn, 'antigravity'))).toBe(true);
    expect(existsSync(join(cairn, 'claude'))).toBe(false);
  });

  test('keeps the destination when both trees exist', () => {
    const cairn = join(tmp(), 'cairn');
    const real = join(tmp(), 'real');
    mkdirSync(join(cairn, 'claude'), { recursive: true });
    mkdirSync(claudeConfigHome(cairn), { recursive: true });
    writeFileSync(join(claudeConfigHome(cairn), 'settings.json'), '{}\n');
    writeFileSync(join(cairn, 'claude', 'settings.json'), '{"stale":true}\n');

    const moved = migrateRuntimeHomes(cairn, real);

    expect(moved).toEqual([]);
    expect(existsSync(join(cairn, 'claude', 'settings.json'))).toBe(true);
  });

  test('never moves a symlinked legacy path', () => {
    const real = join(tmp(), 'real');
    const cairn = join(real, '.cairn');
    const elsewhere = join(real, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, 'token'), 'secret\n');
    mkdirSync(cairn, { recursive: true });
    mkdirSync(join(real, '.local', 'share', 'cairn'), { recursive: true });
    symlinkSync(elsewhere, join(cairn, 'claude'));
    symlinkSync(elsewhere, join(real, '.local', 'share', 'cairn', 'devin'));

    const moved = migrateRuntimeHomes(cairn, real);

    expect(moved).toEqual([]);
    expect(lstatSync(join(cairn, 'claude')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(real, '.local', 'share', 'cairn', 'devin')).isSymbolicLink()).toBe(true);
    expect(existsSync(claudeConfigHome(cairn))).toBe(false);
    expect(existsSync(toolInstallRoot(cairn, 'devin'))).toBe(false);
  });

  test('a non-canonical cairn home never touches the real ~/.local/share/cairn', () => {
    const real = join(tmp(), 'real');
    const cairn = join(tmp(), 'cairn');
    const legacy = join(real, '.local', 'share', 'cairn', 'devin');
    mkdirSync(legacy, { recursive: true });

    const moved = migrateRuntimeHomes(cairn, real);

    expect(moved).toEqual([]);
    expect(existsSync(legacy)).toBe(true);
    expect(existsSync(toolInstallRoot(cairn, 'devin'))).toBe(false);
  });
});

describe('removeRetiredRuntimeDirs', () => {
  test('deletes the retired Doubao install and home without touching what their links point at', () => {
    const root = tmp();
    const real = join(root, 'real');
    const cairn = join(root, 'cairn');
    const keychains = join(real, 'Library', 'Keychains');
    const signIn = join(
      real,
      'Library',
      'Application Support',
      'doubao_cli',
      'doubao-cli-pc-login',
    );
    mkdirSync(keychains, { recursive: true });
    writeFileSync(join(keychains, 'login.keychain-db'), 'keychain');
    mkdirSync(signIn, { recursive: true });
    writeFileSync(join(signIn, 'session.json'), 'signed-in');
    const tools = toolInstallRoot(cairn, 'doubao');
    mkdirSync(join(tools, 'versions', '2.38.4'), { recursive: true });
    writeFileSync(join(tools, 'versions', '2.38.4', 'doubao'), 'binary');
    const home = runtimeHome(cairn, 'doubao');
    const homeSupport = join(home, 'Library', 'Application Support', 'doubao_cli');
    mkdirSync(homeSupport, { recursive: true });
    symlinkSync(keychains, join(home, 'Library', 'Keychains'));
    symlinkSync(signIn, join(homeSupport, 'doubao-cli-pc-login'));

    expect(removeRetiredRuntimeDirs(cairn).sort()).toEqual(['homes/doubao', 'tools/doubao']);

    expect(existsSync(tools)).toBe(false);
    expect(existsSync(home)).toBe(false);
    expect(readFileSync(join(keychains, 'login.keychain-db'), 'utf8')).toBe('keychain');
    expect(readFileSync(join(signIn, 'session.json'), 'utf8')).toBe('signed-in');
    expect(removeRetiredRuntimeDirs(cairn)).toEqual([]);

    const geminiTools = toolInstallRoot(cairn, 'gemini');
    const geminiHome = runtimeHome(cairn, 'gemini');
    mkdirSync(geminiTools, { recursive: true });
    mkdirSync(geminiHome, { recursive: true });
    expect(removeRetiredRuntimeDirs(cairn).sort()).toEqual(['homes/gemini', 'tools/gemini']);
    expect(existsSync(geminiTools)).toBe(false);
    expect(existsSync(geminiHome)).toBe(false);
  });
});

describe('RuntimeHomeMaterializer', () => {
  test('materializes 0700 claude home, symlinks non-sensitive config, computes scoped keychain, and never modifies host ~/.claude', () => {
    const root = tmp();
    const userHome = join(root, 'user');
    const cairnHome = join(root, 'cairn');
    mkdirSync(join(userHome, '.claude', 'skills'), { recursive: true });
    mkdirSync(join(userHome, '.ssh'), { recursive: true });
    writeFileSync(join(userHome, '.gitconfig'), '[user]\n\tname = Ada\n');
    writeFileSync(join(userHome, '.claude', 'settings.json'), '{"theme":"dark"}\n');
    writeFileSync(join(userHome, '.claude', 'AGENTS.md'), '# Rules\n');
    writeFileSync(join(userHome, '.claude', '.credentials.json'), '{"token":"host-secret"}\n');

    const materializer = new RuntimeHomeMaterializer(cairnHome, userHome);
    const result = materializer.materialize({ harness: 'claude', accountId: 'acct-1' });

    expect(result.env.CLAUDE_CONFIG_DIR).toBe(result.configDir);
    expect(result.env.HOME).toBe(result.homeDir);
    expect(result.env.XDG_CONFIG_HOME).toBe(join(result.rootDir, 'config'));
    expect(statSync(result.rootDir).mode & 0o777).toBe(0o700);
    expect(statSync(result.homeDir).mode & 0o777).toBe(0o700);
    expect(statSync(result.configDir).mode & 0o777).toBe(0o700);

    expect(readlinkSync(join(result.homeDir, '.gitconfig'))).toBe(join(userHome, '.gitconfig'));
    expect(readlinkSync(join(result.homeDir, '.ssh'))).toBe(join(userHome, '.ssh'));
    expect(readlinkSync(join(result.configDir, 'settings.json'))).toBe(
      join(userHome, '.claude', 'settings.json'),
    );
    expect(readlinkSync(join(result.configDir, 'AGENTS.md'))).toBe(
      join(userHome, '.claude', 'AGENTS.md'),
    );
    expect(readlinkSync(join(result.configDir, 'skills'))).toBe(
      join(userHome, '.claude', 'skills'),
    );
    expect(existsSync(join(result.configDir, '.credentials.json'))).toBe(false);

    const expectedHash = createHash('sha256')
      .update(resolve(result.configDir))
      .digest('hex')
      .slice(0, 8);
    expect(result.keychainService).toBe(`Claude Code-credentials-${expectedHash}`);
    expect(claudeKeychainService(result.configDir)).toBe(result.keychainService);
    expect(readFileSync(join(userHome, '.claude', '.credentials.json'), 'utf8')).toBe(
      '{"token":"host-secret"}\n',
    );
  });

  test('materializes 0700 codex home with cli_auth_credentials_store = "file" and leaves host ~/.codex untouched', () => {
    const root = tmp();
    const userHome = join(root, 'user');
    const cairnHome = join(root, 'cairn');
    mkdirSync(join(userHome, '.codex'), { recursive: true });
    writeFileSync(join(userHome, '.codex', 'config.toml'), 'model = "gpt-5"\n');
    writeFileSync(join(userHome, '.codex', 'auth.json'), '{"token":"host-codex"}\n');

    const materializer = new RuntimeHomeMaterializer(cairnHome, userHome);
    const result = materializer.materialize({ harness: 'codex', accountId: 'acct-codex' });

    expect(result.env.CODEX_HOME).toBe(result.configDir);
    expect(statSync(result.configDir).mode & 0o777).toBe(0o700);
    expect(result.codexConfigPath).toBe(join(result.configDir, 'config.toml'));
    const toml = readFileSync(result.codexConfigPath!, 'utf8');
    expect(toml).toContain('cli_auth_credentials_store = "file"');
    expect(existsSync(join(result.configDir, 'auth.json'))).toBe(false);
    expect(readFileSync(join(userHome, '.codex', 'config.toml'), 'utf8')).toBe('model = "gpt-5"\n');

    // Idempotent update if config.toml already has cli_auth_credentials_store = "keyring"
    writeFileSync(
      result.codexConfigPath!,
      'model = "o3"\ncli_auth_credentials_store = "keyring"\n',
    );
    materializer.materialize({ harness: 'codex', accountId: 'acct-codex' });
    const updatedToml = readFileSync(result.codexConfigPath!, 'utf8');
    expect(updatedToml).toBe('model = "o3"\ncli_auth_credentials_store = "file"\n');
  });

  test('locks session resume affinity to original accountId across materializer restarts', () => {
    const root = tmp();
    const userHome = join(root, 'user');
    const cairnHome = join(root, 'cairn');
    mkdirSync(userHome, { recursive: true });

    const first = new RuntimeHomeMaterializer(cairnHome, userHome);
    const initial = first.materialize({
      harness: 'claude',
      accountId: 'acct-alpha',
      sessionId: 'sess-123',
    });

    const restarted = new RuntimeHomeMaterializer(cairnHome, userHome);
    const resumed = restarted.materialize({
      harness: 'claude',
      accountId: 'acct-beta',
      sessionId: 'sess-123',
    });

    expect(resumed.accountId).toBe('acct-alpha');
    expect(resumed.configDir).toBe(initial.configDir);
    expect(resumed.env.CLAUDE_CONFIG_DIR).toBe(initial.env.CLAUDE_CONFIG_DIR);
  });

  test('rejects path-traversal accountId', () => {
    const root = tmp();
    const materializer = new RuntimeHomeMaterializer(join(root, 'cairn'), join(root, 'user'));
    expect(() => materializer.materialize({ harness: 'claude', accountId: '../escape' })).toThrow();
  });
});
