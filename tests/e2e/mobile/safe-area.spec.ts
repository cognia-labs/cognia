/**
 * E2E: safe-area insets — the tab bar grows by the inset below it.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../helpers/db-reset"

test.describe("mobile — safe area", () => {
  test("@a11y the tab bar keeps its touch targets above the safe-area inset", async ({
    page,
    browserName,
  }) => {
    await bootstrapStandaloneMobile(page)
    const tabBar = page.getByRole("tablist", { name: "Main navigation" })
    await expect(tabBar).toBeVisible({ timeout: 15_000 })
    await expect(tabBar.getByRole("tab").first()).toBeVisible()
    const box = () =>
      tabBar.evaluate((element) => {
        const style = getComputedStyle(element)
        const bottom = parseFloat(style.paddingBottom)
        const rect = element.getBoundingClientRect()
        const tabs = Array.from(element.querySelectorAll('[role="tab"]'))
        return {
          height: rect.height,
          bottom,
          usable: rect.height - bottom,
          touchesInside:
            tabs.length > 0 &&
            tabs.every((tab) => {
              const target = tab.getBoundingClientRect()
              return (
                target.width >= 44 &&
                target.height >= 44 &&
                target.bottom <= window.innerHeight - bottom + 1
              )
            }),
        }
      })
    await expect.poll(box).toMatchObject({ usable: 56, touchesInside: true })
    if (browserName === "chromium") {
      await expect.poll(box).toMatchObject({ bottom: 0 })
      const client = await page.context().newCDPSession(page)
      try {
        await client.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 34 } })
        await expect.poll(box).toEqual({ height: 90, bottom: 34, usable: 56, touchesInside: true })
      } finally {
        await client.detach()
      }
    }
  })
})
