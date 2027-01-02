/**
 * E2E: composer plus menu — the chat composer mounts it with `showVoice=false`
 * (voice input there is the transcription bridge, speech → text, not an
 * attachment), so the sheet's record tile must be absent and the grid
 * three-across. The VoiceRecorder plugin path itself is exercised by the
 * component's jsdom suite.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../../helpers/db-reset"

test.describe("mobile composer plus — voice", () => {
  test("the chat composer's sheet hides the record tile", async ({ page }) => {
    await bootstrapStandaloneMobile(page)
    await page.getByTestId("composer-plus-toggle").click()
    const sheet = page.getByTestId("composer-plus-menu")
    await expect(sheet).toBeVisible()
    await expect(sheet.getByTestId("composer-plus-voice")).toHaveCount(0)
    // Camera / album / file remain — the three real producers.
    await expect(sheet.getByTestId("composer-plus-camera")).toBeVisible()
    await expect(sheet.getByTestId("composer-plus-album")).toBeVisible()
    await expect(sheet.getByTestId("composer-plus-file")).toBeVisible()
  })
})
