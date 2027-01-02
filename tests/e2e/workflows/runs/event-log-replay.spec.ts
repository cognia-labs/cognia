/**
 * E2E: durable workflowRunEvents log replays correctly across page reload.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  prepareWorkflowLibrary,
  readRuns,
  triggerRun,
} from "../../helpers/workflow-spec-helpers"

test.describe("workflow run-detail — event log replay", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("the executed branches and their join survive a hard reload", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "flow-split-join")
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId)
    const [run] = await readRuns(page, wfId)
    const steps = ["n_trigger", "n_split", "n_a", "n_b", "n_join"]
    const completed = run.events.filter((event) => event.type === "step_completed")
    expect(completed.map((event) => event.stepId).sort()).toEqual([...steps].sort())
    await page.goto(`/workflows/run?id=${wfId}&runId=${run.id}`)
    const timeline = page.locator("[aria-label='Run timeline']")
    const rows = timeline.getByTestId(/^timeline-row-/)
    await expect(rows).toHaveCount(steps.length, { timeout: 15_000 })

    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(rows).toHaveCount(steps.length, { timeout: 15_000 })
    for (const step of steps) {
      await expect(timeline.getByTestId(`timeline-row-${step}`)).toBeVisible()
    }
    await timeline.getByTestId("timeline-row-n_join").click()
    await expect(page.getByTestId("run-detail-rerun-from-step")).toContainText("Join")
    const afterReload = await readRuns(page, wfId)
    expect(afterReload).toHaveLength(1)
    expect(afterReload[0].id).toBe(run.id)
    expect(afterReload[0].events.filter((event) => event.type === "step_completed")).toEqual(
      completed
    )
  })
})
