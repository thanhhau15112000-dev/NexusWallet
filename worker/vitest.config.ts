import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@nexus/shared': resolve(import.meta.dirname, '../shared/src/index.ts'),
      '@nexus/mcp/remote': resolve(import.meta.dirname, '../mcp/src/remote.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
