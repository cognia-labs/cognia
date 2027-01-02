import { test } from "@/tests/e2e/fixtures/test"
import { ensureAppMounted } from "../helpers/db-reset"
import { openOcrSidebar, probeOcr } from "../helpers/ocr-mock"

test("OCR setup → denied probe → successful retry on the selected provider", async ({ page }) => {
  await ensureAppMounted(page, { entry: "/settings?section=ocr", onboarding: "completed" })
  await openOcrSidebar(page)
  await page.getByTestId("ocr-sidebar-item-mistral-ocr").filter({ visible: true }).click()
  await probeOcr(page, "missing_credentials")
  await probeOcr(page)
})
