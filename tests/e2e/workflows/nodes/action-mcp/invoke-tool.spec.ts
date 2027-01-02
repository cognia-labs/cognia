/**
 * Editor contract for action.mcp.invokeTool: form fields and durable graph state.
 * The executor is implemented in lib/workflow/nodes/integrations/index.ts.
 * These assertions do not claim runtime or real-provider acceptance.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — action.mcp.invokeTool — editor persistence", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded mcp invoke renders + serverId + tool + args fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-mcp-invoke")
    await assertNodeOnCanvas(page, { kind: "action.mcp.invokeTool", label: "MCP" })
    await openNodeInspector(page, "action.mcp.invokeTool")
    await expect(page.locator("#ins-serverId, [data-field=serverId]").first()).toBeVisible()
    await expect(page.locator("#ins-toolName, [data-field=toolName]").first()).toBeVisible()
    await expect(page.locator("#ins-argsJson, [data-field=argsJson]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "action.mcp.invokeTool", {
      fields: { argsJson: '{"query":"saved search"}' },
      params: { args: { query: "saved search" } },
    })
  })
})
