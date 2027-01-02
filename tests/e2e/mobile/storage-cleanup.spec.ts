/**
 * Mobile E2E: targeted storage cleanup.
 *
 * The storage page must report real account-scoped Dexie content and delete
 * only the category the user confirms. This contract uses a durable skill row
 * and verifies the runtime-mode settings singleton survives the cleanup.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"

import {
  bootstrapStandaloneMobile,
  readDexieRow,
  readDexieRows,
  seedDexieRows,
  waitForTestGlobals,
} from "../helpers/db-reset"

test.describe("mobile — Storage cleanup", () => {
  test("clears the selected skill category without deleting settings", async ({ page }) => {
    await bootstrapStandaloneMobile(page, undefined, "/me/storage")

    const skillId = await page.evaluate(async () => {
      const seed = (
        window as unknown as {
          __cogniaSeedSkill?: (draft: { name: string; body?: string }) => Promise<string>
        }
      ).__cogniaSeedSkill
      if (!seed) throw new Error("__cogniaSeedSkill is unavailable")
      return seed({
        name: "E2E removable storage skill",
        body: "Temporary content used to verify category-scoped cleanup.",
      })
    })

    await page.reload({ waitUntil: "domcontentloaded" })
    await waitForTestGlobals(page, 30_000, true)
    await expect(page.getByTestId("mobile-storage-page")).toBeVisible()
    await expect(page.getByTestId("storage-category-skill")).toBeVisible()

    await page.getByTestId("storage-clear-skill").click()
    const confirm = page.getByRole("alertdialog", { name: "Clear Skills?" })
    await confirm.getByRole("button", { name: "Confirm cleanup" }).click()
    await expect(confirm).toHaveCount(0)

    await expect
      .poll(() => readDexieRow(page, { table: "skills", key: skillId }))
      .toBeUndefined()
    // The built-in skills stay, so the category does too.
    await expect(page.getByTestId("storage-category-skill")).toBeVisible()

    await expect
      .poll(() => readDexieRow(page, { table: "settings", key: "singleton" }))
      .toMatchObject({ mobileRuntimeMode: "standalone" })
  })

  test("quick cleanup preserves backup history and deep cleanup observes the seven-day cutoff", async ({
    page,
  }) => {
    await bootstrapStandaloneMobile(page, undefined, "/me/storage")
    const now = Date.now()
    const cutoff = now - 7 * 24 * 60 * 60 * 1000
    const backup = { type: "manual", success: true, encryption: "none" }
    const history = [
      { ...backup, id: "before", completedAt: cutoff - 1 },
      { ...backup, id: "boundary", completedAt: cutoff },
      { ...backup, id: "recent", completedAt: cutoff + 1 },
      { ...backup, id: "undated" },
    ]
    await seedDexieRows(page, { backupHistory: history })
    const ids = async () =>
      (await readDexieRows<{ id: string }>(page, { table: "backupHistory" }))
        .map((row) => row.id)
        .sort()
    const clean = async (title: RegExp) => {
      await page.getByRole("button", { name: /Clean up storage/ }).tap()
      const sheet = page.getByRole("dialog", { name: "Clean up storage" })
      await sheet.getByRole("button", { name: title }).tap()
      await expect(sheet).toBeHidden()
    }
    await page.clock.setFixedTime(now)
    await clean(/^Quick clean/)
    expect(await ids()).toEqual(["before", "boundary", "recent", "undated"])
    await clean(/^Deep clean/)
    await page.reload({ waitUntil: "domcontentloaded" })
    await waitForTestGlobals(page, 30_000, true)
    expect(await ids()).toEqual(["recent", "undated"])
    expect(await readDexieRow(page, { table: "settings", key: "singleton" })).toMatchObject({
      mobileRuntimeMode: "standalone",
    })
  })
})
