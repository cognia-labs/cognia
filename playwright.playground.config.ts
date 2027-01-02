import { defineConfig, devices } from "@playwright/test"
import { failureCapture, prioritySetup } from "./scripts/e2e/playwright-options"

export default defineConfig({
  globalSetup: prioritySetup,
  testDir: "./tests/e2e/playground",
  testMatch: "**/*.spec.ts",
  outputDir: ".cache/playground-e2e-results",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    viewport: { width: 1280, height: 800 },
    timezoneId: "UTC",
    ...failureCapture,
  },
})
