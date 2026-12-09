import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { resolveBuildVersion } from './build-info-resolve.mjs';

const root = dirname(fileURLToPath(import.meta.url));

const bundleFormFlag = {
  name: 'cairn-bundle-form',
  setup(b) {
    b.onLoad({ filter: /src[\\/]bundle-form\.ts$/ }, () => ({
      contents: 'export const BUNDLED_FORM = true;',
      loader: 'js',
    }));
  },
};

function resolveBuildCommit() {
  const fromEnv = (
    process.env.CAIRN_BUILD_COMMIT ||
    process.env.RELEASE_SHA ||
    process.env.GITHUB_SHA ||
    ''
  ).trim();
  if (fromEnv !== '') return fromEnv.slice(0, 7);
  try {
    const head = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return head !== '' ? head : null;
  } catch {
    return null;
  }
}

const serverBuildInfoPlugin = {
  name: 'cairn-server-build-info',
  setup(b) {
    const version = resolveBuildVersion({ cwd: root });
    const commit = resolveBuildCommit();
    b.onLoad({ filter: /src[\\/]build-info\.ts$/ }, () => ({
      contents: [
        `export const SERVER_BUILD_VERSION = ${JSON.stringify(version)};`,
        `export const SERVER_BUILD_COMMIT = ${JSON.stringify(commit)};`,
      ].join('\n'),
      loader: 'js',
    }));
  },
};

const banner = [
  '#!/usr/bin/env node',
  "import { createRequire as __cairnCreateRequire } from 'node:module';",
  'const require = __cairnCreateRequire(import.meta.url);',
].join('\n');

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['better-sqlite3'],
  plugins: [bundleFormFlag, serverBuildInfoPlugin],
  banner: { js: banner },
  sourcemap: true,
  logLevel: 'info',
});

await build({
  entryPoints: ['src/rehearse-migrations.ts'],
  outfile: 'dist/rehearse-migrations.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['better-sqlite3'],
  banner: { js: banner },
  sourcemap: false,
  logLevel: 'info',
});

const oarPkgDir = dirname(
  dirname(dirname(realpathSync(fileURLToPath(import.meta.resolve('@botiverse/oar/observe'))))),
);
const piCodingAgentDir = join(dirname(dirname(oarPkgDir)), '@earendil-works', 'pi-coding-agent');
const piCodingAgentPkg = JSON.parse(readFileSync(join(piCodingAgentDir, 'package.json'), 'utf8'));
const piRpcEntry = join(piCodingAgentDir, piCodingAgentPkg.exports['./rpc-entry'].import);

const piRpcBanner = [
  "import { createRequire as __cairnPiCreateRequire } from 'node:module';",
  'const require = __cairnPiCreateRequire(import.meta.url);',
].join('\n');

const piCodingAgentMetaPlugin = {
  name: 'cairn-pi-coding-agent-meta',
  setup(b) {
    const piDistDir = `${realpathSync(join(piCodingAgentDir, 'dist'))}/`;
    const chunksDir = realpathSync(join(piCodingAgentDir, 'dist', 'bundle', 'chunks'));
    const jitiLoaderFile = readdirSync(chunksDir).find((f) => /^jiti-loader-.*\.js$/.test(f));
    const jitiBabelPath = join(
      dirname(createRequire(join(piCodingAgentDir, 'package.json')).resolve('jiti/package.json')),
      'dist',
      'babel.cjs',
    );
    let patchedMeta = false;
    b.onLoad({ filter: /\.js$/ }, (args) => {
      const real = realpathSync(args.path);
      if (!real.startsWith(piDistDir)) return null;
      if (jitiLoaderFile && /\/jiti-static-loader-[^/]+\.js$/.test(real)) {
        return {
          contents: `export { createJiti } from ${JSON.stringify(`./${jitiLoaderFile}`)};\n`,
          loader: 'js',
        };
      }
      const source = readFileSync(args.path, 'utf8');
      if (jitiLoaderFile && real === join(chunksDir, jitiLoaderFile)) {
        return {
          contents: source.replace(
            'createRequire(import.meta.url)("../dist/babel.cjs")',
            `require(${JSON.stringify(jitiBabelPath)})`,
          ),
          loader: 'js',
        };
      }
      const target =
        /(?:const|let|var)\s+packageJsonPath\s*=\s*getPackageJsonPath\(\);\s*pkg\s*=\s*JSON\.parse\(stripBom\(readFileSync\(packageJsonPath,\s*"utf-8"\)\)\)[,;]\s*startupPackageJsonPath\s*=\s*packageJsonPath\s*;?/;
      if (!target.test(source)) return null;
      patchedMeta = true;
      const embeddedMeta = JSON.stringify({
        name: piCodingAgentPkg.name,
        version: piCodingAgentPkg.version,
        piConfig: piCodingAgentPkg.piConfig ?? null,
      });
      return {
        contents: source.replace(target, `pkg = ${embeddedMeta};`),
        loader: 'js',
      };
    });
    b.onEnd(() => {
      if (!patchedMeta) {
        throw new Error(
          `piCodingAgentMetaPlugin: did not match package.json lookup block in ${piDistDir}`,
        );
      }
    });
  },
};

await build({
  entryPoints: [piRpcEntry],
  outfile: 'dist/pi-rpc-entry.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['better-sqlite3'],
  plugins: [piCodingAgentMetaPlugin],
  banner: { js: piRpcBanner },
  sourcemap: false,
  logLevel: 'info',
});

execFileSync(process.execPath, ['--check', resolve(root, 'dist/index.mjs')], { stdio: 'inherit' });
execFileSync(process.execPath, ['--check', resolve(root, 'dist/rehearse-migrations.mjs')], {
  stdio: 'inherit',
});
execFileSync(process.execPath, ['--check', resolve(root, 'dist/pi-rpc-entry.mjs')], {
  stdio: 'inherit',
});
const bundledPiVersion = execFileSync(
  process.execPath,
  [resolve(root, 'dist/pi-rpc-entry.mjs'), '--version'],
  { encoding: 'utf8' },
).trim();
if (bundledPiVersion !== piCodingAgentPkg.version) {
  throw new Error(
    `bundled pi-rpc-entry.mjs reported version "${bundledPiVersion}" instead of "${piCodingAgentPkg.version}"`,
  );
}

mkdirSync(resolve(root, 'dist'), { recursive: true });
// Photon is a direct server dependency, so resolve its wasm directly.
const photonRequire = createRequire(import.meta.url);
copyFileSync(
  photonRequire.resolve('@silvia-odwyer/photon/photon_rs_bg.wasm'),
  resolve(root, 'dist/photon_rs_bg.wasm'),
);
