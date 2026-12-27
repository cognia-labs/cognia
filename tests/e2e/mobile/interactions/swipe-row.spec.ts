/**
 * E2E: swipe-row primitive — sliding a list row exposes action buttons, and
 * the action actually runs.
 *
 * Target surface: the mobile workflow library (/workflows), whose rows are
 * wrapped in <SwipeRow rightActions={[run, pin]}>. An earlier version of
 * this spec looked for swipeable rows inside the inbox sidebar — which never
 * wraps rows in SwipeRow — and skipped every run when the locator (naturally)
 * matched nothing.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { touchDrag } from "../../helpers/gestures"
import { seedAndOpenMobileWorkflowRow } from "../../helpers/seed-workflow"

test.describe("mobile interactions — swipe-row", () => {
  test("sliding a workflow row left reveals actions and pin actually pins", async ({ page }) => {
    const { wfId, row } = await seedAndOpenMobileWorkflowRow(page)
    const badge = row.getByTestId(`workflow-pinned-${wfId}`)
    await expect(badge).toBeHidden()

    const swipeRow = page.getByTestId("swipe-row").filter({ has: row })
    await expect(swipeRow).toHaveAttribute("data-open", "closed")
    // Stay on the foreground link, clear of the Run button at the right edge.
    const box = await row.boundingBox()
    if (!box) throw new Error("Workflow row disappeared before the swipe")
    const y = box.y + box.height / 2
    await touchDrag(page, { x: box.x + box.width * 0.6, y }, { x: box.x + 10, y })
    await expect(swipeRow).toHaveAttribute("data-open", "right")

    const pinAction = swipeRow.getByTestId("swipe-action-pin")
    await expect(pinAction).toBeVisible()
    await pinAction.click()
    await expect(swipeRow).toHaveAttribute("data-open", "closed")
    await expect(badge).toBeVisible({ timeout: 10_000 })
  })
})
