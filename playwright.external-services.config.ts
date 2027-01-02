import { defineConfig, devices } from "@playwright/test"
import { failureCapture, prioritySetup } from "./scripts/e2e/playwright-options"

export default defineConfig({
  globalSetup: prioritySetup,
  testDir: "./tests/e2e/external-services",
  testIgnore: "**/connected-website.spec.ts",
  fullyParallel: false,
  workers: 1,
  reporter: [["line"]],
  use: failureCapture,
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
})
