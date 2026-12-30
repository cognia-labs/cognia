/**
 * E2E: permissions UX — denied permission surfaces the rationale screen.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"

test.describe("mobile — permissions UX", () => {
  test.beforeEach(async ({ page }) => {
    await injectCapacitor(page, { platform: "android", cameraPermission: "denied" })
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("requesting a permission that's denied surfaces the rationale CTA", async ({ page }) => {
    await page.goto("/")
    await page.getByTestId("composer-plus-toggle").click()
    await page.getByTestId("composer-plus-camera").click()
    await expect(page.getByText(/camera permission required|需要相机权限/i).first()).toBeVisible({ timeout: 15_000 })
  })
})
