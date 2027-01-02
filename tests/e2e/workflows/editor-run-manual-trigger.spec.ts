/**
 * E2E: clicking Run executes the workflow + a workflowRuns row appears.
 *
 * A manual trigger writes a variable with flow.set. The real orchestrator
 * and run-status bridge execute without a provider or mocked run outcome.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  prepareWorkflowLibrary,
  readStepOutput,
} from "../helpers/workflow-spec-helpers"

test.describe("workflow editor — manual trigger run", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test(
    "@critical Run drives the orchestrator and persists a run row",
    { annotation: { type: "playground-case", description: "workflows.manual-trigger" } },
    async ({ page }) => {
      const id = await seedAndOpenWorkflow(page, "flow-set", { variable: "result", value: "ok" })
      await expect(page.getByTestId("workflow-canvas")).toBeVisible()
      await expect(page.getByTestId("wf-node-flow.set").first()).toBeVisible()

      await page.getByTestId("workflow-run").click()
      await assertLatestRunStatus(page, id, "succeeded", 15_000)
      expect(await readStepOutput(page, id, "n_set")).toEqual({ variable: "result", value: "ok" })
    }
  )
})
