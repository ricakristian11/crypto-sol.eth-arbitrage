import { defineConfig } from '@playwright/test';

const API_PORT = 8787;
const WEB_PORT = 5173;

/**
 * Every spec drives one shared API process (simulated feeds, mock LLM, fixed seed) whose state is
 * global (active chain, paper settings, selected model), so specs run serially in one worker.
 * HISTORY_DIR / PATTERNS_FILE are empty (= off) so nothing is written under apps/api/data and every API
 * start has a fresh pattern registry. Chromium comes from PLAYWRIGHT_BROWSERS_PATH (pre-installed
 * revision); never run `playwright install`.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  fullyParallel: false,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: `APP_ENV=dev FEEDS=simulated LLM_PROVIDER=mock PORT=${API_PORT} SIM_SEED=7 HISTORY_DIR= PATTERNS_FILE= pnpm --filter @arb/api run start:dev`,
      url: `http://127.0.0.1:${API_PORT}/api/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      // No `--` before the flags: pnpm would hand it to Vite, which then ignores what follows.
      // The host is explicit: in a container `localhost` can be ::1 only, and `url` below is IPv4.
      command: `VITE_API_PORT=${API_PORT} pnpm --filter @arb/web run dev --host 127.0.0.1 --port ${WEB_PORT} --strictPort`,
      url: `http://127.0.0.1:${WEB_PORT}`,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  ],
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
