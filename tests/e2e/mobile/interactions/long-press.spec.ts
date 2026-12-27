/**
 * E2E: long-press primitive — holding a row for ~500ms opens its action
 * sheet, and a sheet action actually runs.
 *
 * Target surface: the mobile workflow library (/workflows), whose rows wrap
 * <LongPress onLongPress={openActionsSheet}>. Two earlier incarnations of
 * this spec could never fail: the first probed `[data-testid^=long-press-]`
 * (a testid no product code renders) and skipped when it matched nothing;
 * a rewrite targeted /me rows, where the connection badge/transport
 * indicator polling keeps shifting layout mid-hold — the row slides out
 * from under the stationary pointer, pointerleave cancels the gesture, and
 * the outcome was a coin flip. The workflow list is static once mounted.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenMobileWorkflowRow } from "../../helpers/seed-workflow"

test.describe("mobile interactions — long-press", () => {
  test("long-pressing a workflow row opens the actions sheet; pin persists", async ({ page }) => {
    const { wfId, row } = await seedAndOpenMobileWorkflowRow(page)
    const badge = row.getByTestId(`workflow-pinned-${wfId}`)
    await expect(badge).toBeHidden()

    const sheet = page.getByTestId("workflow-row-actions-sheet")
    await expect(sheet).toBeHidden()
    await row.hover()
    await page.mouse.down()
    try {
      // The sheet must open while the pointer is still down.
      await expect(sheet).toBeVisible({ timeout: 10_000 })
    } finally {
      await page.mouse.up()
    }
    await sheet.getByTestId("workflow-action-pin").click()
    await expect(sheet).toBeHidden()
    await expect(badge).toBeVisible({ timeout: 10_000 })
  })
})
