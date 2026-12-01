import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  claudeConfigHome,
  migrateRuntimeHomes,
  piHome,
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
