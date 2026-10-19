// Test layout (ARCH §9.1): one vitest run, three projects.
//   shared — pure TS contracts and helpers, Node environment
//   server — core unit + integration tests (startTestServer, real HTTP/WS on port 0), Node environment
//   web    — React components and front-end logic under happy-dom
// `npm test -- --project server` runs one of them.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const fromRoot = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Optional per-project setup files. They belong to the package owners (WP0 web/server parts and later
// WPs), so they are only wired in once they exist; a missing file would otherwise abort the whole run.
const optional = (p: string) => (existsSync(fromRoot(p)) ? [fromRoot(p)] : []);

export default defineConfig({
  test: {
    // Playwright specs live in e2e/ and use their own runner; never let vitest pick them up.
    exclude: ['**/node_modules/**', '**/dist/**', 'e2e/**'],
    projects: [
      {
        test: {
          name: 'shared',
          environment: 'node',
          include: ['packages/shared/src/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'server',
          environment: 'node',
          include: ['packages/server/src/**/*.test.ts'],
          setupFiles: optional('./packages/server/src/testing/setup.ts'),
          // Integration tests boot a real core (SQLite, Hocuspocus, SSE) per file.
          testTimeout: 20_000,
          hookTimeout: 20_000,
        },
      },
      {
        plugins: [react()],
        test: {
          name: 'web',
          environment: 'happy-dom',
          include: ['packages/web/src/**/*.test.{ts,tsx}'],
          setupFiles: optional('./packages/web/src/app/testing/setup.ts'),
        },
      },
    ],
  },
});
