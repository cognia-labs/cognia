/**
 * E2E: ai.classify — editor + runtime through mock Anthropic.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
  readStepOutput,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"
import { createMockAnthropicServer } from "../../../mocks/anthropic/server"

test.describe("workflow node — ai.classify", () => {
  // Own instance: the shared one answers every spec that runs beside this one.
  const model = createMockAnthropicServer()
  test.beforeAll(() => model.start())
  test.afterAll(() => model.stop())

  test.beforeEach(async ({ page }) => {
    model.reset()
    await prepareWorkflowLibrary({ page })
  })

  test("seeded ai.classify node renders + categories field is editable", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "ai-classify")
    await assertNodeOnCanvas(page, { kind: "ai.classify", label: "Classify" })
    await openNodeInspector(page, "ai.classify")
    await expect(page.locator("#ins-labelsRaw, [data-field=labelsRaw]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "ai.classify", {
      fields: { labelsRaw: "review, done" },
      params: { labels: ["review", "done"] },
    })
  })

  test("manual run resolves a classification through the mock Anthropic", async ({ page }) => {
    model.setMessagesScenario({ kind: "canned", text: "complaint" })
    const wfId = await seedAndOpenWorkflow(page, "ai-classify", { baseURL: `${model.baseUrl}/v1` })
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    expect(await readStepOutput(page, wfId, "n_classify")).toMatchObject({
      label: "complaint",
      confident: true,
    })
    expect(model.messagesCalls).toHaveLength(1)
  })
})
