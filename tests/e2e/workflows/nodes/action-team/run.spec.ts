import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectInspectorFieldValue,
  fillInspectorField,
  openNodeInspector,
  prepareWorkflowLibrary,
  readLatestRun,
  reopenAndAssertNode,
  saveWorkflow,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — action.team.run — editor persistence & runtime execution", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("@critical a saved goal survives reload and identifies a missing Squad on run", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-team-run")
    await assertNodeOnCanvas(page, { kind: "action.team.run", label: "Run" })
    await openNodeInspector(page, "action.team.run")
    await expect(page.locator("#ins-teamId, [data-field=teamId]").first()).toBeVisible()
    await expect(page.locator("#ins-goal, [data-field=goal]").first()).toBeVisible()
    await fillInspectorField(page, "goal", "e2e round-trip goal")
    await saveWorkflow(page)
    await reopenAndAssertNode(page, wfId, { kind: "action.team.run" })
    await openNodeInspector(page, "action.team.run")
    await expectInspectorFieldValue(page, "goal", "e2e round-trip goal")

    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "failed")
    const settled = await readLatestRun(page, wfId)
    expect(settled?.error).toMatchObject({
      nodeId: "n_run",
      message: expect.stringContaining("team team_fixture not found"),
    })
    expect(settled?.events.filter((event) => event.type === "step_failed")).toMatchObject([
      { stepId: "n_run" },
    ])
  })
})
