import { expect, test } from "../fixtures"
import { gotoTauri } from "../../helpers/tauri-page"
import { resetCogniaDb } from "../../helpers/db-reset"
import { openOcrSidebar } from "../../helpers/ocr-mock"

const ALWAYS_VISIBLE_PROVIDER_IDS = [
  "mistral-ocr",
  "google-vision",
  "aws-textract",
  "anthropic-vision",
  "openai-vision",
  "gemini-vision",
  "tesseract-wasm",
  "ocr-space",
  "mathpix",
  "lark-basic",
  "ocrs",
  "paddle-ocr",
  "tesseract-native",
  "windows-media-ocr",
  "local-http",
]

test.describe("tauri: OCR settings sidebar", () => {
  test.beforeEach(async ({ page }) => {
    await resetCogniaDb(page)
    await gotoTauri(page, "/settings?section=ocr")
    await openOcrSidebar(page)
  })

  test("renders the auto-router + every always-visible provider", async ({ page }) => {
    await expect(page.getByTestId("ocr-section")).toBeVisible({ timeout: 10_000 })

    for (const id of ALWAYS_VISIBLE_PROVIDER_IDS) {
      await expect(
        page.getByTestId(`ocr-sidebar-item-${id}`).filter({ visible: true })
      ).toBeVisible({
        timeout: 5_000,
      })
    }
  })

  test("selecting auto-router shows the auto-router panel", async ({ page }) => {
    await page.getByTestId("ocr-auto-router-item").filter({ visible: true }).click()
    await expect(page.getByTestId("ocr-auto-router-panel")).toBeVisible({ timeout: 5_000 })
  })
})
