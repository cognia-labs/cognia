import { test } from "../fixtures"
import { gotoTauri } from "../../helpers/tauri-page"
import { resetCogniaDb } from "../../helpers/db-reset"
import { openOcrSidebar, probeOcr } from "../../helpers/ocr-mock"

test.describe("tauri: OCR probe round-trip", () => {
  test.beforeEach(async ({ page }) => {
    await resetCogniaDb(page)
    await gotoTauri(page, "/settings?section=ocr")
    await openOcrSidebar(page)
    await page.getByTestId("ocr-sidebar-item-mistral-ocr").filter({ visible: true }).click()
  })

  test("mock provider returns a result → success alert", async ({ page }) => {
    await probeOcr(page)
  })

  test("mock provider denies credentials → retry clears the error", async ({ page }) => {
    await probeOcr(page, "missing_credentials")
    await probeOcr(page)
  })
})
