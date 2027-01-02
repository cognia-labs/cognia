/**
 * Tauri E2E: Anthropic OAuth PKCE — paste-code exchange path.
 *
 * Flow under test:
 *   1. User opens Settings → Subscription → Account Center and clicks "Add account".
 *   2. The PKCE dialog assembles `https://claude.ai/oauth/authorize?...` and
 *      hands it to `openUrl`. Under E2E the URL is captured into
 *      `window.__cogniaE2EOpenUrlCalls` instead of opening the system browser.
 *   3. User pastes the authorization code back into the dialog and clicks
 *      "Sign in".
 *   4. The dialog POSTs to `${mockBaseUrl}/v1/oauth/token` (the renderer
 *      published the mock URL via `__cogniaMockBaseUrls.anthropic`).
 *   5. The account row appears in the native account list.
 *
 * Happy path: paste the bare code → account saved.
 * Edge case: paste `code#wrong-state` → state-mismatch error, no save.
 */

import { expect, subscriptionTest } from "./fixtures"
import { gotoTauri } from "../../helpers/tauri-page"
import { tauriAnthropicMockUrl } from "../../helpers/tauri-cdp-launch"
import { configureMockBaseUrls } from "../../helpers/seed-workflow"
import {
  clearOpenUrlCalls,
  listAccountsForProvider,
  readOpenUrlCalls,
} from "../../helpers/subscription"

const test = subscriptionTest("anthropic")

test.describe("tauri: Anthropic OAuth PKCE", () => {
  test.beforeEach(async ({ page }) => {
    const endpoint = tauriAnthropicMockUrl()
    await configureMockBaseUrls(page, { anthropic: endpoint })
    await gotoTauri(page, "/settings?section=subscription&subTab=accounts")
    await expect
      .poll(() =>
        page.evaluate(() => ({
          endpoint: window.__cogniaMockBaseUrls?.anthropic,
          capturesUrl: typeof window.__cogniaE2EOpenUrl === "function",
        }))
      )
      .toEqual({ endpoint, capturesUrl: true })
    await clearOpenUrlCalls(page)
  })

  test("@critical paste code → exchange → account saved", async ({ page }) => {
    // Open the add-account dialog.
    await page.getByRole("button", { name: "Add account", exact: true }).click()
    await page.getByRole("menuitem", { name: "Anthropic", exact: true }).click()

    // Step 1: choose mode — Subscription is the default. Click "Open authorization page".
    const dialog = page.getByRole("dialog", { name: /Sign in with Claude/i })
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await dialog.getByRole("button", { name: /Open authorization page/i }).click()

    // The renderer should have asked the OS to open the authorize URL; our
    // E2E hook captured it instead.
    await expect
      .poll(() => readOpenUrlCalls(page))
      .toEqual([
        {
          origin: "https://claude.ai",
          pathname: "/oauth/authorize",
          challengeMethod: "S256",
          hasChallenge: true,
          hasState: true,
        },
      ])

    // Step 2: paste the authorization code and submit.
    const codeBox = dialog.getByLabel(/Authorization code/i)
    await expect(codeBox).toBeVisible()
    await codeBox.fill("e2e-test-authcode-happy")
    await dialog.getByRole("button", { name: /^Sign in$/i }).click()

    // Dialog auto-closes ~800ms after success.
    await expect(dialog).toBeHidden({ timeout: 10_000 })

    // The Account Center now has one persisted Claude account.
    const accounts = await listAccountsForProvider(page, "anthropic")
    expect(accounts).toMatchObject([{ email: "mock-user@example.com" }])
  })

  test("state mismatch surfaces error and does not persist account", async ({ page }) => {
    await page.getByRole("button", { name: "Add account", exact: true }).click()
    await page.getByRole("menuitem", { name: "Anthropic", exact: true }).click()

    const dialog = page.getByRole("dialog", { name: /Sign in with Claude/i })
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await dialog.getByRole("button", { name: /Open authorization page/i }).click()

    // Paste a code with a `#state` suffix that won't match the freshly-rolled
    // PKCE state — the dialog must reject before hitting the mock.
    const codeBox = dialog.getByLabel(/Authorization code/i)
    await expect(codeBox).toBeVisible()
    await codeBox.fill("e2e-test-authcode#deliberately-wrong-state")
    await dialog.getByRole("button", { name: /^Sign in$/i }).click()

    // Error banner appears; dialog stays open; no account written.
    await expect(dialog.getByText(/OAuth state mismatch/i)).toBeVisible({ timeout: 5_000 })
    await expect(dialog).toBeVisible()

    const accounts = await listAccountsForProvider(page, "anthropic")
    expect(accounts).toHaveLength(0)
  })
})
