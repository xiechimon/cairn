import { build } from 'esbuild';
import { acquireSlot } from '../../scripts/heavy-slots.mjs';
import { buildTrayHelpers } from './scripts/build-tray-helper.mjs';

await acquireSlot({ label: 'desktop:build' });

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  external: ['electron'],
  sourcemap: true,
  logLevel: 'info',
};

await build({
  ...shared,
  entryPoints: ['src/main.ts', 'src/credential-login-worker.ts', 'src/background-updater.ts'],
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  format: 'esm',
  banner: {
    js: [
      "import { createRequire as __cairnCreateRequire } from 'node:module';",
      'const require = __cairnCreateRequire(import.meta.url);',
    ].join('\n'),
  },
});
await build({
  ...shared,
  entryPoints: ['src/preload.ts'],
  outfile: 'dist/preload.cjs',
  format: 'cjs',
});

if (process.platform === 'darwin') await buildTrayHelpers();
