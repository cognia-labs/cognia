/**
 * E2E: JSON export → import round-trip.
 *
 * Exercise both toolbar menu actions and verify the restored graph.
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../helpers/seed-workflow"
import {
  exportWorkflowJson,
  openNodeInspector,
  pickToolbarMenuItem,
  prepareWorkflowLibrary,
} from "../helpers/workflow-spec-helpers"

async function exportGraph(page: Page) {
  const {
    buffer,
    workflow: { nodes, edges },
  } = await exportWorkflowJson(page)
  return {
    buffer,
    graph: {
      nodes: nodes.map(({ id, type }) => ({ id, type })),
      edges: edges.map(({ source, target }) => ({ source, target })),
    },
  }
}

test.describe("workflow editor — JSON import / export", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("exporting then re-importing preserves nodes + edges", async ({ page }) => {
    await seedAndOpenWorkflow(page, "multi-step")
    await expect(page.getByTestId("workflow-canvas")).toBeVisible()
    const nodes = page.getByTestId("workflow-canvas").locator(".react-flow__node")
    const target = page.getByTestId("wf-node-flow.set")
    await expect(nodes).toHaveCount(5)
    const original = await exportGraph(page)
    expect(original.graph.nodes).toHaveLength(5)
    expect(original.graph.edges).toHaveLength(4)

    await openNodeInspector(page, "flow.set")
    await page.getByRole("button", { name: /delete node/i }).click()
    await expect(target).toHaveCount(0)
    await expect(nodes).toHaveCount(4)

    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      pickToolbarMenuItem(page, "workflow-import-json"),
    ])
    await chooser.setFiles({
      name: "workflow.json",
      mimeType: "application/json",
      buffer: original.buffer,
    })

    await expect(target).toHaveCount(1)
    await expect(nodes).toHaveCount(5)
    expect((await exportGraph(page)).graph).toEqual(original.graph)
  })
})
