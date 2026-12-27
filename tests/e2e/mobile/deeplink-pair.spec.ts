/**
 * E2E: Capacitor deep-link routing.
 *
 * The Capacitor mobile shell receives `cognia://share?...` / `cognia://pair?...`
 * URLs via `App.addListener("appUrlOpen", ...)`; the dispatch table in
 * `lib/capacitor/deeplink-router.ts` routes them to specific Next.js paths.
 * Exercise both direct navigation and dispatch through the app's listener.
 *
 * Coverage:
 *   - Share-target deeplink → /share-target?text=&url= renders preview
 *   - Pair deeplink → /pair?payload= renders the pair onboarding shell
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../helpers/db-reset"

test.describe("mobile — deep-link routing", () => {
  test.beforeEach(async ({ page }) => {
    await bootstrapStandaloneMobile(page)
  })

  test("share deeplink lands on /share-target with the captured payload", async ({ page }) => {
    await page.goto("/share-target?text=hello%20world&url=https%3A%2F%2Fexample.com")
    await expect(page.getByTestId("share-target-page")).toBeVisible()
    await expect(page.getByTestId("share-target-preview")).toBeVisible()
    await expect(page.getByTestId("share-target-preview")).toContainText(/hello world/)
    await expect(page.getByTestId("share-target-preview")).toContainText(/example\.com/)
  })

  test("pair deeplink lands on /pair (payload param doesn't crash the page)", async ({ page }) => {
    const payload = encodeURIComponent(
      JSON.stringify({ b: "https://192.168.1.42:7891", j: "pair.jwt.payload", f: "fp" })
    )
    await page.goto(`/pair?payload=${payload}`)
    await expect(page.getByTestId("pair-onboarding")).toBeVisible({ timeout: 8_000 })
  })

  test("Capacitor App.appUrlOpen listener is wired and receives events without errors", async ({
    page,
  }) => {
    const errors: string[] = []
    page.on("pageerror", (err) => errors.push(err.message))
    await page.waitForFunction(
      () =>
        (
          window as unknown as { __cogniaCapMock: { getAppUrlOpenListenerCount: () => number } }
        ).__cogniaCapMock.getAppUrlOpenListenerCount() > 0
    )
    const text = "Shared from Android & received"
    await page.evaluate((payload) => {
      ;(
        window as unknown as { __cogniaCapMock: { pushAppUrlOpen: (u: string) => void } }
      ).__cogniaCapMock.pushAppUrlOpen("cognia://share?text=" + encodeURIComponent(payload))
    }, text)
    await expect(page).toHaveURL((url) => url.pathname === "/share-target")
    const preview = page.getByTestId("share-target-preview")
    await expect(preview).toBeVisible()
    await expect(preview).toContainText(text)
    expect(errors).toEqual([])
  })
})
