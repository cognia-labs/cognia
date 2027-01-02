/**
 * E2E: pick a document through the mobile composer’s file tile.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../../helpers/db-reset"

test.describe("mobile composer plus — file", () => {
  test("picking a file attaches it to the composer", async ({ page }) => {
    await bootstrapStandaloneMobile(page)
    await page.getByTestId("composer-plus-toggle").click()
    const { jsPDF } = await import("jspdf")
    const pdf = new jsPDF()
    pdf.text("E2E uploaded document", 10, 12)
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 10_000 }),
      page.getByTestId("composer-plus-file").click(),
    ])
    expect(await chooser.element().getAttribute("data-testid")).toBe("composer-plus-file-input")
    await chooser.setFiles({
      name: "sample.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from(pdf.output("arraybuffer")),
    })
    await expect(page.getByTestId("composer-plus-menu")).toBeHidden()
    const chip = page.getByTestId("composer-attachment-chip")
    await expect(chip).toBeVisible({ timeout: 10_000 })
    await expect(chip).toContainText("sample.pdf")
  })
})
