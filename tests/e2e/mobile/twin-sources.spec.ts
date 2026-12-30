/**
 * E2E: mobile twin sources panel — listing + add-source affordance.
 */

import type { Page } from "@playwright/test"
import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"

/** Put a twin into every account database that has the table, as a sync would. */
async function seedTwin(page: Page): Promise<void> {
  const seeded = await page.evaluate(async () => {
    let count = 0
    for (const { name } of await indexedDB.databases()) {
      if (!name?.startsWith("cognia-account-")) continue
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(name)
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const database = open.result
          if (!database.objectStoreNames.contains("twins")) {
            database.close()
            resolve()
            return
          }
          const now = Date.now()
          const write = database.transaction("twins", "readwrite")
          write
            .objectStore("twins")
            .put({ id: "twn_e2e", name: "E2E Twin", createdAt: now, updatedAt: now })
          write.oncomplete = () => {
            count += 1
            database.close()
            resolve()
          }
          write.onerror = () => {
            database.close()
            reject(write.error)
          }
        }
      })
    }
    return count
  })
  expect(seeded).toBeGreaterThan(0)
}

test.describe("mobile — twin sources", () => {
  test.beforeEach(async ({ page }) => {
    await injectCapacitor(page, { platform: "android" })
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("twin sources tab renders empty state + add-source button", async ({ page }) => {
    // A twin is made on the desktop; the phone only adds to one it was given.
    await page.goto("/discover?category=twinIngest")
    await expect(page.getByText("No Digital Twin selected")).toBeVisible({ timeout: 15_000 })
    await seedTwin(page)
    await page.goto("about:blank")
    await page.goto("/discover?category=twinIngest")
    await expect(page.getByTestId("mobile-twin-select")).toHaveValue("twn_e2e")
    await expect(page.getByRole("button", { name: /add source|添加来源/i }).first()).toBeVisible({
      timeout: 15_000,
    })
  })
})
