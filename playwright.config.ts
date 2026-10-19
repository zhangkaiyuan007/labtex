// Browser e2e (ARCH §9.6). The settings are the §9.6 block, with two values taken from e2e/harness/env.ts
// (docs/contract-changes.md "WP10 · playwright.config.ts"): the port (default 4310, LABTEX_E2E_PORT) and the
// webServer command (default `npm run build:web && node e2e/harness/server.mjs`; a private LABTEX_E2E_WEB_DIST is
// built there instead, LABTEX_E2E_SKIP_BUILD=1 reuses a build). Both exist for scripts/ci.sh, which builds once
// and runs the suite under two runners, and for machines where 4310 or packages/web/dist belong to someone else.
//
// - Chrome is the machine's own /usr/bin/google-chrome-stable: Playwright's browser downloads are not used.
// - webServer starts a throwaway core (e2e/harness/server.mjs; LABTEX_E2E_RUNNER = fake | worker | tectonic);
//   global setup then seeds alice (admin), bob, carol and a guest with `labtex user:create` and writes one
//   storageState per user (see e2e/harness/env.ts for storageStatePath() and seededUsers()).
// - Work-package specs carry the @integration tag (§11.0); `npx playwright test --grep-invert @integration`
//   runs only the harness checks. `--grep @latency` runs the latency regressions.
import { defineConfig } from '@playwright/test';
import { BASE_URL, webServerCommand } from './e2e/harness/env.ts';

export default defineConfig({
  testDir: 'e2e', timeout: 30_000, workers: 1, fullyParallel: false, retries: 0,
  use: { baseURL: BASE_URL, headless: true, trace: 'retain-on-failure',
         launchOptions: { executablePath: '/usr/bin/google-chrome-stable' } },
  webServer: { command: webServerCommand(), url: `${BASE_URL}/healthz`,
               timeout: 180_000, reuseExistingServer: false },
  globalSetup: './e2e/harness/global-setup.ts',
});
