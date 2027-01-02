/**
 * E2E: composer plus menu — capture photo via the Camera plugin.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../../helpers/db-reset"
import type { CameraPhoto } from "../../helpers/inject-capacitor"

test.describe("mobile composer plus — camera", () => {
  test("tapping camera in the plus menu attaches a photo to the composer", async ({ page }) => {
    await bootstrapStandaloneMobile(page)
    await page.evaluate(() => {
      const mock = (
        window as unknown as { __cogniaCapMock: { setCameraResult(photo: CameraPhoto): void } }
      ).__cogniaCapMock
      const photo = document.createElement("canvas")
      photo.width = 32
      photo.height = 24
      const context = photo.getContext("2d")!
      context.fillStyle = "#164bc2"
      context.fillRect(0, 0, photo.width, photo.height)
      mock.setCameraResult({
        format: "jpeg",
        saved: false,
        base64String: photo.toDataURL("image/jpeg").split(",")[1],
      })
    })
    await page.getByTestId("composer-plus-toggle").click()
    await page.getByTestId("composer-plus-camera").click()
    const chip = page.getByTestId("composer-attachment-chip")
    await expect(chip).toBeVisible({ timeout: 10_000 })
    const preview = chip.getByRole("img")
    await expect(preview).toBeVisible()
    await expect(preview).toHaveJSProperty("naturalWidth", 32)
    await expect(preview).toHaveJSProperty("naturalHeight", 24)
  })
})
