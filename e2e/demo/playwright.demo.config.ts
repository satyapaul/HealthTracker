import { defineConfig, devices } from '@playwright/test';
/**
 * Demo-video recording config (`npm run demo:videos`). Separate from the
 * regression suite in ../playwright.config.ts, which it does not affect.
 * Runs the same real stack; videos are recorded per role in demo.spec.ts.
 */
const PORT = 8099;
export default defineConfig({
  testDir: '.',
  testMatch: 'demo.spec.ts',
  outputDir: '../test-results/demo',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 300_000,
  reporter: [['list']],
  expect: { timeout: 10_000 },
  use: { baseURL: `http://localhost:${PORT}`, actionTimeout: 15_000, navigationTimeout: 30_000 },
  // Headless shell for every clip. At phone width reports open in a new tab (ReportViewer),
  // so no clip needs the full-Chromium PDF viewer.
  projects: [
    { name: 'chromium', use: { ...devices['iPhone 13'], defaultBrowserType: 'chromium' } },
  ],
  webServer: {
    command: 'npm run stack',
    cwd: '../..',
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: false,
    timeout: 300_000,
    env: {
      PORT: String(PORT),
      // Several role logins per run against the same seeded phones.
      OTP_SEND_MAX_PER_HOUR: '1000',
      // Self sign-up journeys create several new accounts per run.
      SIGNUP_MAX_PER_HOUR: '1000',
    },
  },
});
