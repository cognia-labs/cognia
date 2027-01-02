/**
 * E2E: a run that waits for an approval outlives the tab that started it.
 *
 * The browser drives its own workflow runs, so a reload or a closed tab ends
 * the code that waits for the answer. The approvals page used to confirm the
 * answer all the same, and the run stayed `running` for good.
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { seedRawWorkflow } from "../helpers/seed-workflow"
import { prepareWorkflowPage, readRuns, triggerRun } from "../helpers/workflow-spec-helpers"

const node = (id: string, type: string, y: number, params: Record<string, unknown> = {}) => ({
  id,
  type,
  typeVersion: 1,
  position: { x: 80, y },
  data: { label: id, params },
})

/** Start a run with a step on each side of its approval, and wait until it asks. */
async function startRunThatAsks(page: Page): Promise<{ workflowId: string; runId: string }> {
  const workflowId = await seedRawWorkflow(page, {
    name: "Approval after reload",
    nodes: [
      node("start", "trigger.manual", 0),
      node("before", "flow.set", 140, { variable: "before", value: "done" }),
      node("gate", "action.approval.request", 280, { title: "Go on?" }),
      node("after", "flow.set", 420, { variable: "after", value: "done" }),
      node("refused", "flow.set", 560, { variable: "refused", value: "done" }),
    ],
    edges: [
      { id: "e1", source: "start", target: "before" },
      { id: "e2", source: "before", target: "gate" },
      { id: "e3", source: "gate", target: "after", sourceHandle: "approved" },
      { id: "e4", source: "gate", target: "refused", sourceHandle: "rejected" },
    ],
  })
  await page.goto(`/workflows/editor?id=${workflowId}`)
  await triggerRun(page)
  await expect
    .poll(async () =>
      (await readRuns(page, workflowId))[0]?.events.some(
        (event) => event.type === "step.long_running.checkpoint" && event.stepId === "gate"
      )
    )
    .toBe(true)
  const [run] = await readRuns(page, workflowId)
  expect(run.status).toBe("running")
  return { workflowId, runId: run.id }
}

async function approve(page: Page, runId: string): Promise<void> {
  await page.getByTestId(`approval-approve-apr_${runId}_gate`).click()
  await expect(page.getByText("Approval recorded")).toBeVisible()
}

async function expectFinishedOnce(
  page: Page,
  workflowId: string,
  runId: string,
  decision: "approved" | "rejected" = "approved"
): Promise<void> {
  await expect
    .poll(async () =>
      (await readRuns(page, workflowId)).map((run) => ({
        id: run.id,
        status: run.status,
        completions: run.events.filter((event) => event.type === "run_completed").length,
      }))
    )
    .toEqual([{ id: runId, status: "succeeded", completions: 1 }])
  const [run] = await readRuns(page, workflowId)
  const chosen = decision === "approved" ? "after" : "refused"
  const skipped = decision === "approved" ? "refused" : "after"
  const gate = run.events.filter(
    (event) => event.stepId === "gate" && event.type === "step_completed"
  )
  expect(gate).toMatchObject([
    { payload: { output: { decision, approvalId: `apr_${runId}_gate` } } },
  ])
  expect(
    run.events.filter((event) => event.stepId === skipped && event.type === "step_started")
  ).toHaveLength(0)
  for (const stepId of ["before", chosen]) {
    for (const type of ["step_started", "step_completed"]) {
      const count = run.events.filter((e) => e.stepId === stepId && e.type === type).length
      expect(count, `${type} of ${stepId}`).toBe(1)
    }
  }
}

test.describe("approving a run whose tab is gone", () => {
  test.beforeEach(prepareWorkflowPage)

  test("@critical continues it after a reload", async ({ page }) => {
    const { workflowId, runId } = await startRunThatAsks(page)
    await page.reload()
    await page.goto("/workflows/approvals")
    await approve(page, runId)
    await expectFinishedOnce(page, workflowId, runId)
  })

  test("@critical a rejection after reload runs only the rejected branch", async ({ page }) => {
    const { workflowId, runId } = await startRunThatAsks(page)
    await page.reload()
    await page.goto("/workflows/approvals")
    await page.getByTestId(`approval-reject-apr_${runId}_gate`).click()
    await expect(page.getByText("Rejection recorded")).toBeVisible()
    await expectFinishedOnce(page, workflowId, runId, "rejected")
  })

  test("continues it in a tab that was open already when its own tab closed", async ({
    context,
    page,
  }) => {
    const other = await context.newPage()
    await other.goto("/workflows/approvals")
    await expect(other.getByTestId("workflow-approvals-ops")).toBeVisible()

    const { workflowId, runId } = await startRunThatAsks(page)
    await page.close()
    await approve(other, runId)
    await expectFinishedOnce(other, workflowId, runId)
  })

  test("leaves it to its own tab while that is open", async ({ context, page }) => {
    const { workflowId, runId } = await startRunThatAsks(page)
    const other = await context.newPage()
    await other.goto("/workflows/approvals")
    await approve(other, runId)
    await expectFinishedOnce(page, workflowId, runId)
    const [run] = await readRuns(page, workflowId)
    // A takeover would have been logged as a resumed attempt.
    expect(JSON.stringify(run.events)).not.toContain("Workflow run resumed")
  })
})
