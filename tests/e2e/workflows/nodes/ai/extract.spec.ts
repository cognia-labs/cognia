/**
 * E2E: ai.extract — editor + runtime through mock Anthropic.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../../helpers/db-reset"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  readStepOutput,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"
import { createMockAnthropicServer } from "../../../mocks/anthropic/server"

test.describe("workflow node — ai.extract", () => {
  // Own instance: the shared one answers every spec that runs beside this one.
  const model = createMockAnthropicServer()
  test.beforeAll(() => model.start())
  test.afterAll(() => model.stop())

  test.beforeEach(async ({ page }) => {
    model.reset()
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("seeded ai.extract node renders + schema field is editable", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "ai-extract")
    await assertNodeOnCanvas(page, { kind: "ai.extract", label: "Extract" })
    await openNodeInspector(page, "ai.extract")
    await expect(page.locator("#ins-schemaJson, [data-field=schemaJson]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "ai.extract")
  })

  test("manual run yields a succeeded row when the mock returns JSON", async ({ page }) => {
    const order = { orderId: "1234", customer: "John" }
    model.setMessagesScenario({ kind: "json", payload: order })
    const wfId = await seedAndOpenWorkflow(page, "ai-extract", { baseURL: `${model.baseUrl}/v1` })
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    expect(await readStepOutput(page, wfId, "n_extract")).toMatchObject({
      extracted: order,
      valid: true,
    })
    expect(model.messagesCalls).toHaveLength(1)
  })
})
