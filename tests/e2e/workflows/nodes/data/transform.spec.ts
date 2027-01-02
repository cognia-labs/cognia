/**
 * E2E: data.transform — editor + runtime (in-memory expression eval).
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import {
  openWorkflowEditor,
  seedAndOpenWorkflow,
  seedRawWorkflow,
} from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
  readStepOutput,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — data.transform", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded data.transform node renders + expression field is editable", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "data-transform")
    await assertNodeOnCanvas(page, { kind: "data.transform", label: "Transform" })
    await openNodeInspector(page, "data.transform")
    await expect(page.locator("#ins-expression, [data-field=expression]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "data.transform", {
      fields: { expression: "$item.name" },
    })
  })

  test("maps each upstream item and keeps the array order", async ({ page }) => {
    const wfId = await seedRawWorkflow(page, {
      name: "Map names",
      nodes: [
        {
          id: "start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 60, y: 80 },
          data: { label: "Manual", params: {} },
        },
        {
          id: "rows",
          type: "data.code",
          typeVersion: 1,
          position: { x: 320, y: 80 },
          data: { label: "Rows", params: { code: "return [{name:'Kai'}, {name:'Ada'}]" } },
        },
        {
          id: "names",
          type: "data.transform",
          typeVersion: 1,
          position: { x: 580, y: 80 },
          data: { label: "Names", params: { operation: "map", expression: "$item.name" } },
        },
      ],
      edges: [
        { id: "e1", source: "start", target: "rows" },
        { id: "e2", source: "rows", target: "names" },
      ],
    })
    await openWorkflowEditor(page, wfId)
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    expect(await readStepOutput(page, wfId, "names")).toEqual(["Kai", "Ada"])
  })
})
