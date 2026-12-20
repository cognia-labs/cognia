/**
 * E2E: mobile /me About & Updates hub (G01, G04, G07, G09).
 *
 * Verifies:
 *   - /me About group lists `about` and `updates` (retiring redundant `help`)
 *   - Legacy /me/help redirects cleanly to /me/about
 *   - /me/about renders the mobile store update card whose "Open Update Center"
 *     action navigates directly to /me/updates
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb, setCogniaSettings } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"

test.describe("mobile — about & updates hub", () => {
  test.beforeEach(async ({ page }) => {
    await injectCapacitor(page, { platform: "android" })
    await page.goto("/")
    await resetCogniaDb(page)
    await setCogniaSettings(page, {
      mobileRuntimeMode: "standalone",
      onboardingProgress: {
        version: 2,
        path: "completed",
        completedAt: "2026-01-01T00:00:00.000Z",
      },
    })
  })

  test("exposes /me/updates and retires the redundant /me/help row on /me", async ({ page }) => {
    await page.goto("/me")
    await expect(page.getByTestId("me-page")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("me-row-about")).toBeVisible()
    await expect(page.getByTestId("me-row-updates")).toBeVisible()
    await expect(page.getByTestId("me-row-help")).toHaveCount(0)
  })

  test("redirects legacy /me/help to /me/about and navigates from /me/about to /me/updates", async ({
    page,
  }) => {
    await page.goto("/me/help")
    await expect.poll(() => new URL(page.url()).pathname).toBe("/me/about")
    await expect(page.getByTestId("mobile-about-page")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("updates-mobile-store-notice")).toBeVisible()

    await page.getByTestId("open-update-center").click()
    await expect.poll(() => new URL(page.url()).pathname).toBe("/me/updates")
    await expect(page.getByTestId("mobile-updates-page")).toBeVisible({ timeout: 15_000 })
  })
})
