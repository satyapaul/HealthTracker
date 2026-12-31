import { defineConfig, devices } from '@playwright/test';

const PORT = 8099;
// Remote mode: run against a deployed demo (behind the Caddy gate) instead of
// starting the local stack. Playwright request fixtures send Bearer tokens, so
// the gate is passed via the X-Demo-Gate header (see docs/aws-demo.md).
const REMOTE_URL = process.env.E2E_BASE_URL;

export default defineConfig({
  testDir: './tests',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 120_000,
  reporter: [['list']],
  use: {
    baseURL: REMOTE_URL ?? `http://localhost:${PORT}`,
    ...(REMOTE_URL
      ? {
          httpCredentials: { username: 'demo', password: process.env.E2E_BASIC_PASSWORD ?? '' },
          extraHTTPHeaders: { 'X-Demo-Gate': process.env.E2E_GATE_TOKEN ?? '' },
        }
      : {}),
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: REMOTE_URL
    ? undefined
    : {
        command: 'npm run stack',
        cwd: '..',
        url: `http://localhost:${PORT}/`,
        reuseExistingServer: false,
        timeout: 300_000,
        env: {
          PORT: String(PORT),
          // Several role logins per run against the same seeded phones.
          OTP_SEND_MAX_PER_HOUR: '1000',
          // Several new accounts per run (self sign-up journeys).
          SIGNUP_MAX_PER_HOUR: '1000',
        },
      },
});
