/**
 * E2E: a longer chain runs end-to-end.
 *
 * Uses flow.set + data.transform (which both run without AI provider
 * credentials). Asserts step status badges + final run row.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"
import { seedRawWorkflow } from "../helpers/seed-workflow"
import { assertLatestRunStatus, readLatestRun } from "../helpers/workflow-spec-helpers"

test.describe("workflow editor — multi-step orchestration", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("manual → flow.set → data.transform → flow.branch chain runs", async ({ page }) => {
    const id = await seedRawWorkflow(page, {
      name: "E2E multi-step",
      nodes: [
        {
          id: "n_trigger",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 60, y: 80 },
          data: { label: "Manual", params: {} },
        },
        {
          id: "n_seed",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 280, y: 80 },
          data: { label: "Seed", params: { variable: "count", value: 2 } },
        },
        {
          id: "n_transform",
          type: "data.transform",
          typeVersion: 1,
          position: { x: 520, y: 80 },
          data: { label: "Pass on", params: { operation: "map", expression: "item" } },
        },
        {
          id: "n_branch",
          type: "flow.branch",
          typeVersion: 2,
          position: { x: 760, y: 80 },
          data: {
            label: "Decide",
            params: {
              conditions: {
                combinator: "all",
                conditions: [
                  { left: "{{ $node['n_transform'].value }}", operator: "eq", right: "2" },
                ],
              },
            },
          },
        },
        {
          id: "n_true",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 1000, y: 20 },
          data: { label: "Yes", params: { variable: "branch", value: "yes" } },
        },
        {
          id: "n_false",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 1000, y: 180 },
          data: { label: "No", params: { variable: "branch", value: "no" } },
        },
      ],
      edges: [
        { id: "e1", source: "n_trigger", target: "n_seed" },
        { id: "e2", source: "n_seed", target: "n_transform" },
        { id: "e3", source: "n_transform", target: "n_branch" },
        { id: "e4", source: "n_branch", sourceHandle: "true", target: "n_true" },
        { id: "e5", source: "n_branch", sourceHandle: "false", target: "n_false" },
      ],
    })
    await page.goto(`/workflows/editor?id=${id}`)
    await expect(page.getByTestId("workflow-canvas")).toBeVisible()
    await page.getByTestId("workflow-run").click()
    await assertLatestRunStatus(page, id, "succeeded")

    // Every step of the chain completed, down the one arm the branch chose.
    const run = await readLatestRun(page, id)
    const completed = run?.events
      .filter((event) => event.type === "step_completed")
      .map((event) => event.stepId)
    expect(completed).toEqual(["n_trigger", "n_seed", "n_transform", "n_branch", "n_true"])
  })
})
