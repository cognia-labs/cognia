import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapCogniaMobile } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"

test("denied camera permission explains the failure and preserves the draft", async ({ page }) => {
  await page.goto("/")
  await injectCapacitor(page, { cameraPermission: "denied", persistSecureStorage: true })
  await bootstrapCogniaMobile(page, "standalone")
  const draft = page.getByRole("textbox", { name: /message/i }).first()
  await draft.fill("Keep this draft")
  await page.getByTestId("composer-plus-toggle").click()
  await page.getByTestId("composer-plus-camera").click()
  await expect(page.getByText(/camera permission required|需要相机权限/i).first()).toBeVisible()
  await expect(draft).toHaveValue("Keep this draft")
  await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(0)
})
