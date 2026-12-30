/**
 * E2E: safe-area insets — the tab bar grows by the inset below it.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"

test.describe("mobile — safe area", () => {
  test.beforeEach(async ({ page }) => {
    await injectCapacitor(page, { platform: "ios" })
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("the tab bar keeps its height above the safe-area inset", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "only Chromium can emulate a safe-area inset")
    await page.goto("/")
    const tabBar = page.getByTestId("mobile-tab-bar")
    await expect(tabBar).toBeVisible({ timeout: 15_000 })
    const box = () =>
      tabBar.evaluate((element) => {
        const style = getComputedStyle(element)
        return { height: parseFloat(style.height), bottom: parseFloat(style.paddingBottom) }
      })
    const flat = await box()
    expect(flat.bottom).toBe(0)

    // A desktop browser reports no inset, so the gesture bar has to be emulated.
    const client = await page.context().newCDPSession(page)
    await client.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 34 } })
    await expect.poll(box).toEqual({ height: flat.height + 34, bottom: 34 })
  })
})
