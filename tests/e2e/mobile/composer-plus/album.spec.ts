/**
 * E2E: composer plus menu — pick photo from album.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../../helpers/db-reset"
import type { CameraPhoto } from "../../helpers/inject-capacitor"

test.describe("mobile composer plus — album", () => {
  test("tapping album surfaces a chosen photo into the composer", async ({ page }) => {
    await bootstrapStandaloneMobile(page)
    await page.evaluate(() => {
      const mock = (
        window as unknown as { __cogniaCapMock: { setCameraResult(photo: CameraPhoto): void } }
      ).__cogniaCapMock
      mock.setCameraResult({ format: "png", saved: true, webPath: "/apple-icon.png" })
    })
    await page.getByTestId("composer-plus-toggle").click()
    await page.getByTestId("composer-plus-album").click()
    const chip = page.getByTestId("composer-attachment-chip")
    await expect(chip).toBeVisible({ timeout: 10_000 })
    const preview = chip.getByRole("img")
    await expect(preview).toBeVisible()
    await expect
      .poll(() => preview.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBeGreaterThan(0)
  })
})
