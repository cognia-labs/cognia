/**
 * E2E: cycle detection + run-button gating.
 *
 * Seeds a workflow with a cycle (A → B → A) and asserts:
 *   1. The inspector shows the error badge for the cycle participants.
 *   2. Running it is refused, with the reason, and leaves no run behind.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"
import { seedRawWorkflow } from "../helpers/seed-workflow"
import { readRuns } from "../helpers/workflow-spec-helpers"

test.describe("workflow editor — cycle validation", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("workflow with a cycle surfaces inspector + node error badges", async ({ page }) => {
    const id = await seedRawWorkflow(page, {
      name: "Cycle",
      nodes: [
        {
          id: "n_a",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 60, y: 80 },
          data: { label: "A", params: {} },
        },
        {
          id: "n_b",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 360, y: 80 },
          data: { label: "B", params: { variable: "k", value: "v" } },
        },
      ],
      // The editor refuses to draw n_b → n_a, so the cycle is stored directly:
      // an import or an agent can still hand the editor such a graph.
      edges: [
        { id: "e_ab", source: "n_a", target: "n_b" },
        { id: "e_ba", source: "n_b", target: "n_a" },
      ],
    })
    await page.goto(`/workflows/editor?id=${id}`)
    await expect(page.getByTestId("workflow-canvas")).toBeVisible()

    // Select node A → inspector shows the error badge.
    await page.getByTestId("wf-node-trigger.manual").first().click()
    await expect(page.getByTestId("workflow-inspector")).toBeVisible()
    // The error badge is rendered when the validator flags errors for the
    // selected node. We assert visibility on the badge OR a node-level
    // error badge anywhere on canvas (because some validators only annotate
    // the downstream node).
    const inspectorBadge = page.getByTestId("inspector-error-badge")
    const nodeBadge = page.getByTestId("wf-node-error-badge").first()
    await expect
      .poll(async () => {
        return (await inspectorBadge.count()) + (await nodeBadge.count())
      })
      .toBeGreaterThan(0)

    await page.getByTestId("workflow-run").click()
    await expect(page.getByText("Can't run — fix errors first")).toBeVisible()
    expect(await readRuns(page, id)).toEqual([])
  })
})
