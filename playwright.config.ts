import { defineConfig, devices } from "@playwright/test"
import { failureCapture, failureVideo, testServerPort } from "./scripts/e2e/playwright-options"

const tauriEnabled =
  process.env.PLAYWRIGHT_TAURI === "1" || process.env.PLAYWRIGHT_TAURI_DRIVER === "1"
const iosEnabled = process.env.PLAYWRIGHT_MOBILE_IOS === "1"
const crossBrowserEnabled = process.env.PLAYWRIGHT_CROSS_BROWSER === "1"
const staticMode = process.env.PLAYWRIGHT_STATIC === "1"
const externalServer = process.env.PLAYWRIGHT_NO_SERVER === "1"
const expectTimeout = Number(process.env.PLAYWRIGHT_EXPECT_TIMEOUT ?? 20_000)
const isCI = Boolean(process.env.CI)
const serverPort = testServerPort()
const defaultBaseUrl = `http://localhost:${serverPort}`
const reuseExistingServer = !isCI && process.env.PLAYWRIGHT_REUSE_SERVER === "1"
const htmlOutputFolder = process.env.PLAYWRIGHT_HTML_OUTPUT_DIR ?? "playwright-report"
// CI keeps failure video. CDP-attached native pages rely on trace screenshots.
const browserTrace = {
  mode: failureCapture.trace,
  screenshots: false,
  snapshots: process.env.PLAYWRIGHT_FULL_TRACE === "1" ? true : { dom: false, aria: true },
} as const

// Native, mobile and component-workshop specs have their own configurations.
const WEB_PROJECT_IGNORE = [
  "**/tests/e2e/tauri/**",
  "**/tests/e2e/mobile/**",
  "**/tests/e2e/storybook/**",
  "**/tests/e2e/playground/**",
  ...(!staticMode && !externalServer
    ? ["**/tests/e2e/web/pwa-{offline,cross-origin,script-cache}.spec.ts"]
    : []),
]
const NON_CHROMIUM_IGNORE = [
  ...WEB_PROJECT_IGNORE,
  "**/tests/e2e/web/pwa-script-cache.spec.ts",
  "**/tests/e2e/workflows/large-canvas-perf.spec.ts",
]

// Shared with the dual-host lane: global setup owns the mock fleet and the
// Tauri CDP launcher, and both native projects reuse the existing fixture.
export const tauriHarness = {
  globalSetup: "./tests/e2e/global-setup.ts",
  project: { fullyParallel: false, workers: 1 },
}

export default defineConfig({
  testDir: "./tests/e2e",
  // Helpers have co-located Jest unit tests; only browser specs belong here.
  testMatch: "**/*.spec.ts",
  // Visual baselines are generated from the same checked-in web fonts and
  // fixed Chromium project in CI. Keeping the path OS-neutral makes the
  // baseline reviewable once instead of silently creating per-runner copies.
  snapshotPathTemplate: "{testDir}/{testFilePath}-snapshots/{arg}{ext}",
  fullyParallel: true,
  timeout: Number(process.env.PLAYWRIGHT_TEST_TIMEOUT ?? 60_000),
  expect: { timeout: expectTimeout },
  forbidOnly: isCI,
  // A retry is diagnostic evidence, not permission to merge an unstable test.
  retries: isCI ? 1 : 0,
  failOnFlakyTests: isCI,
  workers: isCI ? 4 : 1,
  maxFailures: isCI ? 10 : 0,
  globalTimeout: isCI ? 30 * 60_000 : 0,
  reporter: isCI
    ? [["list"], ["html", { open: "never", outputFolder: htmlOutputFolder }], ["github"]]
    : [["list"], ["html", { open: "never", outputFolder: htmlOutputFolder }]],

  globalSetup: process.env.PLAYWRIGHT_NO_GLOBAL_SETUP ? undefined : tauriHarness.globalSetup,

  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? defaultBaseUrl,
    actionTimeout: Number(process.env.PLAYWRIGHT_ACTION_TIMEOUT ?? expectTimeout),
    navigationTimeout: Number(process.env.PLAYWRIGHT_NAVIGATION_TIMEOUT ?? 45_000),
    ...failureCapture,
    video: failureVideo,
    locale: process.env.E2E_LOCALE ?? "en-US",
    timezoneId: process.env.E2E_TIMEZONE ?? "UTC",
  },

  webServer: externalServer
    ? undefined
    : staticMode
      ? {
          // Serves the prebuilt `out/` export — binds in well under a second,
          // so a short startup budget fails fast on a missing/stale build.
          command: `node scripts/e2e/serve-out.mjs --port ${serverPort} --host 127.0.0.1`,
          env: { COGNIA_E2E_OWNER_PID: String(process.pid) },
          url: defaultBaseUrl,
          reuseExistingServer,
          timeout: Number(process.env.PLAYWRIGHT_WEBSERVER_TIMEOUT ?? 30_000),
          stdout: "ignore",
          stderr: "pipe",
        }
      : {
          command: serverPort === 3000 ? "pnpm dev" : `pnpm dev --port ${serverPort}`,
          url: defaultBaseUrl,
          reuseExistingServer,
          gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
          timeout: Number(process.env.PLAYWRIGHT_WEBSERVER_TIMEOUT ?? 300_000),
          stdout: "ignore",
          stderr: "pipe",
          env: {
            COGNIA_DEV_LAUNCHER_PID: String(process.pid),
            NEXT_PUBLIC_E2E: "1",
          },
        },

  projects: [
    ...(process.env.CHAT_PERF_SHELL === "web"
      ? [
          {
            name: "web-chat-perf",
            testDir: "./tests/e2e/mobile",
            testMatch: ["chat-render-perf.spec.ts", "remote-session-control.spec.ts"],
            grep: /@perf/,
            use: { ...devices["Desktop Chrome"], trace: "off" as const, video: "off" as const },
          },
        ]
      : []),
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], trace: browserTrace },
      testIgnore: WEB_PROJECT_IGNORE,
    },
    ...(crossBrowserEnabled
      ? [
          {
            name: "firefox",
            // Firefox can hang on shutdown with a registered worker. PWA specs opt in.
            use: {
              ...devices["Desktop Firefox"],
              trace: browserTrace,
              serviceWorkers: "block" as const,
            },
            testIgnore: NON_CHROMIUM_IGNORE,
          },
          {
            name: "webkit",
            use: { ...devices["Desktop Safari"], trace: browserTrace },
            testIgnore: NON_CHROMIUM_IGNORE,
          },
        ]
      : []),
    {
      name: "mobile-pixel-7",
      testDir: "./tests/e2e/mobile",
      timeout: 90_000,
      use: { ...devices["Pixel 7"], trace: browserTrace, serviceWorkers: "block" },
    },
    ...(iosEnabled
      ? [
          {
            name: "mobile-iphone-13",
            testDir: "./tests/e2e/mobile",
            timeout: 90_000,
            grepInvert: /@cdp\b/,
            use: { ...devices["iPhone 13"], trace: browserTrace, serviceWorkers: "block" as const },
          },
        ]
      : []),
    ...(tauriEnabled
      ? [
          {
            name: "tauri",
            testDir: "./tests/e2e/tauri",
            ...tauriHarness.project,
          },
        ]
      : []),
  ],
})
