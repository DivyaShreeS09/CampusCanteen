// End-to-end tests against a disposable local API (in-memory database, mocked
// payments and email). Nothing here can reach a deployed environment.
import { defineConfig, devices } from "@playwright/test";

const API = "http://127.0.0.1:5199";
const APP = "http://localhost:3100";

export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 120000,
  expect: { timeout: 20000 },
  // On GitHub, name each failing test in the run's public annotations.
  reporter: process.env.CI ? [["list"], ["github"]] : [["list"]],
  use: { baseURL: APP, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
  webServer: [
    {
      command: "node ../backend/scripts/local-stack.js",
      url: `${API}/health/ready`,
      env: { PORT: "5199", CONTROL_PORT: "5198", APP_ORIGINS: APP },
      reuseExistingServer: false,
      timeout: 180000,
    },
    {
      command: "npm run build && npm run start -- -p 3100",
      url: APP,
      // Rewrites are fixed at build time, so the local API is set here for both steps.
      env: { BACKEND_URL: API, NEXT_PUBLIC_API_URL: API, NEXT_TELEMETRY_DISABLED: "1" },
      reuseExistingServer: false,
      timeout: 300000,
    },
  ],
});
