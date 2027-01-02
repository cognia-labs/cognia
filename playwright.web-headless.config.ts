import { defineConfig, devices } from "@playwright/test"
import { failureCapture, failureVideo, prioritySetup } from "./scripts/e2e/playwright-options"

const baseURL = process.env.COGNIA_REAL_WEB_URL ?? "https://cognia.localhost"
const hostname = new URL(baseURL).hostname

export default defineConfig({
  globalSetup: prioritySetup,
  testDir: "./tests/real-e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 300_000,
  expect: { timeout: 30_000 },
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report-web-headless" }]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL,
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
    ignoreHTTPSErrors: true,
    // A real installed PWA may keep the previous static bundle's IndexedDB
    // connection alive while the freshly built page registers plugin tables.
    // This lane validates the current Web ↔ Headless protocol, so keep one
    // renderer realm and prevent a stale service worker from blocking Dexie
    // schema upgrades before pairing can begin.
    serviceWorkers: "block",
    ...failureCapture,
    video: failureVideo,
    launchOptions: {
      args: [
        `--host-resolver-rules=MAP ${hostname} 127.0.0.1,MAP oidc-fixture.localhost 127.0.0.1`,
      ],
    },
  },
})
