import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      { find: '@', replacement: fileURLToPath(new URL('../apps/web/src', import.meta.url)) },
      {
        find: /^cn$/,
        replacement: fileURLToPath(new URL('../apps/web/src/lib/cn.ts', import.meta.url)),
      },
    ],
  },
});
