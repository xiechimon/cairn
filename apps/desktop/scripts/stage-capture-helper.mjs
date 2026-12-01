import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CAPTURE_HELPER_TARGETS = {
  arm64: 'aarch64-apple-darwin',
  x64: 'x86_64-apple-darwin',
};

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const crateDir = join(desktopDir, 'native', 'capture');

export function stageCaptureHelper(arch = process.arch, root = join(desktopDir, 'capture-helper')) {
  const target = CAPTURE_HELPER_TARGETS[arch];
  if (target === undefined) throw new Error(`no screen capture helper target for ${arch}`);
  execFileSync(
    'cargo',
    [
      'build',
      '--release',
      '--locked',
      '--target',
      target,
      '--manifest-path',
      join(crateDir, 'Cargo.toml'),
    ],
    { stdio: 'inherit', env: { ...process.env, MACOSX_DEPLOYMENT_TARGET: '13.0' } },
  );
  const built = join(crateDir, 'target', target, 'release', 'cairn-capture');
  const folder = join(root, arch);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const staged = join(folder, 'cairn-capture');
  copyFileSync(built, staged);
  chmodSync(staged, 0o755);
  return staged;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(`staged ${stageCaptureHelper()}`);
}
