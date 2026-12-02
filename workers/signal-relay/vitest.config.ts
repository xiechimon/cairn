import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { assertLocalTestRunAllowed, testRunWorkers } from '../../scripts/test-admission.mjs';

assertLocalTestRunAllowed('vitest');
const workers = await testRunWorkers();

export default defineConfig({
  resolve: {
    alias: [
      {
        find: 'cloudflare:workers',
        replacement: fileURLToPath(new URL('./test-cloudflare-shim.ts', import.meta.url)),
      },
    ],
  },
  test: {
    fsModuleCache: true,
    maxWorkers: workers,
    include: ['./signal-relay.test.ts'],
  },
});
