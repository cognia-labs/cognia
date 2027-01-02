/**
 * Playwright `test` fixture for the Tauri E2E project. Connects to the
 * Tauri-spawned WebView2 over CDP using the websocket endpoint published
 * by `tests/e2e/global-setup.ts` into `process.env.PLAYWRIGHT_TAURI_CDP_WS`.
 *
 * Each Tauri spec should import `test` / `expect` from this file instead of
 * `@playwright/test`. The fixture is worker-scoped — one browser per worker —
 * and reuses WebView2's main page. The pet or a prewarmed overlay may
 * connect before the main renderer.
 *
 * Why a fixture instead of `connectOptions.wsEndpoint` in the project config:
 * the CDP ws is resolved by globalSetup at runtime, but Playwright evaluates
 * project `connectOptions` at config-load time — before globalSetup runs.
 * Reading the env inside the fixture defers resolution to when the fixture
 * is constructed, which happens AFTER globalSetup.
 */

import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test"
import { expect, test as base } from "../fixtures/test"
import { waitForTestGlobals } from "../helpers/db-reset"
import { requireTauriWindowOptIn } from "../helpers/tauri-cdp-launch"
import { configureTauriTimeouts, findTauriMainPage } from "../helpers/tauri-page"

type TauriWorkerFixtures = {
  browser: Browser
  // The ONE WebView2 context, shared across the worker's tests. Deliberately
  // NOT named `context`: Playwright's built-in `context` fixture is
  // test-scoped, and re-registering that name at worker scope is a
  // collection-time error ("Fixture "context" has already been registered as
  // a { scope: 'test' } fixture") that made the whole tauri project collect
  // 0 tests. The test-scoped `context` override below delegates here.
  tauriContext: BrowserContext
}

type TauriTestFixtures = {
  context: BrowserContext
  page: Page
}

// NOTE: Playwright's fixture-yield callback is conventionally named `use`,
// which collides with React's `use()` hook in eslint-plugin-react-hooks
// (react-hooks/rules-of-hooks). We rename it to `provide` here so the rule
// doesn't false-positive — the Playwright API is fully name-agnostic about
// this callback.
export const test = base.extend<TauriTestFixtures, TauriWorkerFixtures>({
  browser: [
    async ({}, provide) => {
      requireTauriWindowOptIn()
      const ws = process.env.PLAYWRIGHT_TAURI_CDP_WS
      if (!ws) {
        throw new Error(
          "PLAYWRIGHT_TAURI_CDP_WS not set — did global-setup boot the Tauri shell? " +
            "Make sure PLAYWRIGHT_TAURI=1 is exported before running playwright."
        )
      }
      const browser = await chromium.connectOverCDP(ws, { timeout: 15_000 })
      try {
        await provide(browser)
      } finally {
        await browser.close()
      }
    },
    { scope: "worker" },
  ],
  tauriContext: [
    async ({ browser }, provide) => {
      const ctx = browser.contexts()[0]
      if (!ctx) throw new Error("WebView2 did not expose its default browser context")
      await ctx.addInitScript(() => {
        if (location.hostname !== "tauri.localhost") return
        // Suppress CLI discovery before the account dialogs mount. An adopt
        // test can then opt in with a synthetic discovery on its own document.
        Object.assign(window, {
          __cogniaE2EAnthropicDiscovery: null,
          __cogniaE2ECodexDiscovery: null,
        })
      })
      await provide(ctx)
    },
    { scope: "worker" },
  ],
  // Test-scoped like the built-in it shadows — hands every test the shared
  // WebView2 context instead of a fresh incognito one (Tauri only ever has
  // one renderer context per window).
  context: async ({ tauriContext }, provide) => {
    await provide(tauriContext)
  },
  page: async ({ context }, provide, testInfo) => {
    let main: Page | undefined
    await expect
      .poll(
        async () => {
          main = await findTauriMainPage(context.pages())
          return Boolean(main)
        },
        {
          timeout: 30_000,
          message: "Waiting for the packaged Tauri main window and its IPC bridge",
        }
      )
      .toBe(true)
    configureTauriTimeouts(main!, testInfo.project.use)
    await waitForTestGlobals(main!, 45_000, true)
    await provide(main!)
  },
})

export { expect }
