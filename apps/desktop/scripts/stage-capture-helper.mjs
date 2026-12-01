import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CAPTURE_HELPER_TARGETS = {
  darwin: { arm64: 'aarch64-apple-darwin', x64: 'x86_64-apple-darwin' },
  linux: { x64: null },
  win32: { x64: null },
};

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const crateDir = join(desktopDir, 'native', 'capture');

export function stageCaptureHelper(
  arch = process.arch,
  root = join(desktopDir, 'capture-helper'),
  platform = process.platform,
) {
  const targets = CAPTURE_HELPER_TARGETS[platform];
  if (targets === undefined || !(arch in targets)) {
    throw new Error(`no screen capture helper target for ${platform} ${arch}`);
  }
  const target = targets[arch];
  execFileSync(
    'cargo',
    [
      'build',
      '--release',
      '--locked',
      ...(target === null ? [] : ['--target', target]),
      '--manifest-path',
      join(crateDir, 'Cargo.toml'),
    ],
    { stdio: 'inherit', env: { ...process.env, MACOSX_DEPLOYMENT_TARGET: '13.0' } },
  );
  const name = platform === 'win32' ? 'cairn-capture.exe' : 'cairn-capture';
  const built =
    target === null
      ? join(crateDir, 'target', 'release', name)
      : join(crateDir, 'target', target, 'release', name);
  const folder = join(root, arch);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const staged = join(folder, name);
  copyFileSync(built, staged);
  chmodSync(staged, 0o755);
  return staged;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(`staged ${stageCaptureHelper()}`);
}
