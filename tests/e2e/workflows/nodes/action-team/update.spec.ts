/**
 * E2E: action.team.update — editor renders + teamId + patch field persists.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — action.team.update", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded team update renders + teamId fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-team-update")
    await assertNodeOnCanvas(page, { kind: "action.team.update", label: "Update" })
    await openNodeInspector(page, "action.team.update")
    await expect(page.locator("#ins-teamId, [data-field=teamId]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "action.team.update", {
      fields: { patchJson: '{"name":"Renamed team"}' },
      params: { patch: { name: "Renamed team" } },
    })
  })
})
