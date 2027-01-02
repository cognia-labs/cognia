import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../helpers/db-reset"
import { bootstrapMirroredPhone, expectDeliveredCommands } from "./companion-fixture"

test.describe("mobile — twin sources", () => {
  test("a phone without a Digital Twin cannot add a source", async ({ page }) => {
    await bootstrapStandaloneMobile(page, undefined, "/discover?category=twinIngest")
    await expect(page.getByText("No Digital Twin selected")).toBeVisible()
    await expect(page.getByTestId("twin-sources-add")).toHaveCount(0)
  })

  test("@critical uploads a document to the selected Host Twin", async ({ page }) => {
    const now = Date.now()
    const twinId = "twn_e2e"
    await bootstrapMirroredPhone(
      page,
      {
        twins: [{ id: twinId, name: "E2E Twin", createdAt: now, updatedAt: now }],
      },
      "/discover?category=twinIngest"
    )
    await expect(page.getByTestId("mobile-twin-select")).toHaveValue(twinId)
    const add = page.getByRole("button", { name: "Add source" })
    await expect(add).toBeVisible()
    await add.click()
    const buffer = Buffer.from("# Notes\nRelease checklist")
    await page.getByTestId("twin-sources-file-input").setInputFiles({
      name: "notes.md",
      mimeType: "text/markdown",
      buffer,
    })
    await expect(page.getByTestId("twin-sources-menu")).toBeHidden()
    await expectDeliveredCommands(page, "twin_source_create", [
      {
        twinId,
        kind: "document",
        format: "md",
        filename: "notes.md",
        mime: "text/markdown",
        base64: buffer.toString("base64"),
      },
    ])
  })
})
