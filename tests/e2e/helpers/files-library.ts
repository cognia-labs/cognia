import type { FileChooser, Page } from "@playwright/test"
import { expect } from "@playwright/test"

export async function uploadLibraryFiles(
  page: Page,
  files: Parameters<FileChooser["setFiles"]>[0]
) {
  await page.getByRole("button", { name: "New", exact: true }).click()
  const upload = page.getByRole("menuitem", { name: "Upload files", exact: true })
  await expect(upload).toBeEnabled()
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 10_000 }),
    upload.click(),
  ])
  expect(await chooser.element().getAttribute("data-testid")).toBe("files-upload-input")
  await chooser.setFiles(files)
}
