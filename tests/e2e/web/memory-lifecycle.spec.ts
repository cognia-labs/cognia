import { expect, test } from "@/tests/e2e/fixtures/test"
import { ensureAppMounted } from "../helpers/db-reset"

test("@critical memory edits are reversible and only the current version is searchable after reload", async ({
  page,
}) => {
  await ensureAppMounted(page, { entry: "/memory", onboarding: "completed" })

  const initial = "Use vellum for the project notes"
  const revision = "Use parchment for the project notes"
  const rows = page.getByTestId("memory-row")
  const original = rows.filter({ hasText: initial })
  const edited = rows.filter({ hasText: revision })
  await page.getByTestId("memory-add-button").click()
  const dialog = page.getByRole("dialog")
  const add = dialog.getByRole("button", { name: "Add memory", exact: true })
  await expect(add).toBeDisabled()
  await dialog.getByRole("textbox", { name: "Memory", exact: true }).fill(initial)
  await add.click()
  await expect(dialog).toBeHidden()
  await expect(original).toBeVisible()

  await original.hover()
  await original.getByRole("button", { name: "Edit", exact: true }).click()
  const editing = rows.filter({ has: page.getByRole("textbox", { name: "Edit memory text" }) })
  await editing.getByRole("textbox").fill(revision)
  await editing.getByRole("button", { name: "Save", exact: true }).click()
  await expect(edited).toBeVisible()
  await expect(original).toHaveCount(0)

  await page.reload({ waitUntil: "domcontentloaded" })
  await edited.click()
  const history = page.getByTestId("memory-revision-history")
  const prior = history.getByTestId("memory-revision").filter({ hasText: initial })
  await expect(prior).toBeVisible()
  await prior.getByTestId("memory-revision-restore").click()
  const confirmation = page.getByRole("alertdialog")
  await confirmation.getByRole("button", { name: "Restore", exact: true }).click()
  await expect(original).toBeVisible()
  await expect(edited).toHaveCount(0)
  await expect(history).toContainText(revision)

  await page.reload({ waitUntil: "domcontentloaded" })
  const search = page.getByRole("searchbox", { name: "Search memories" })
  await expect(original).toBeVisible()
  await search.fill("parchment")
  await expect(rows).toHaveCount(0)
  await search.fill("vellum")
  await expect(original).toBeVisible()
  await original.hover()
  await original.getByTestId("memory-row-more").click()
  await page.getByTestId("memory-row-delete").click()
  await confirmation.getByRole("button", { name: "Delete", exact: true }).click()
  await expect(page.getByText("Deleted 1 memory", { exact: true })).toBeVisible()
  await expect(rows).toHaveCount(0)
  await page.reload({ waitUntil: "domcontentloaded" })
  await expect(page.getByTestId("memory-add-button")).toBeVisible()
  await expect(rows).toHaveCount(0)
})
