/**
 * Editor contract for action.twin.ingest: form fields and durable graph state.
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

test.describe("workflow node — action.twin.ingest — editor persistence", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded twin ingest renders + twinId + sourceUrl fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-twin-ingest")
    await assertNodeOnCanvas(page, { kind: "action.twin.ingest", label: "Ingest" })
    await openNodeInspector(page, "action.twin.ingest")
    await expect(page.locator("#ins-twinId, [data-field=twinId]").first()).toBeVisible()
    await expect(page.locator("#ins-url, [data-field=url]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "action.twin.ingest", {
      fields: { url: "https://example.test/review" },
    })
  })
})
