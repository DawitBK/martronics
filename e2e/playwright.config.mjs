import { defineConfig, devices } from '@playwright/test';
import { WEB } from './people.mjs';

/**
 * The purchase in a real browser, with a stand-in for the payment provider. Needs a build first:
 *
 *   pnpm build && pnpm exec playwright install chromium
 *   DATABASE_URL=postgres://user:pass@localhost:5432/martronics_e2e pnpm test:e2e
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.mjs',
  // One at a time: the tests share one shop.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  outputDir: './results',
  use: { baseURL: WEB, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node stack.mjs',
    cwd: import.meta.dirname,
    url: `${WEB}/login`,
    timeout: 120_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
    stdout: 'pipe',
  },
});
