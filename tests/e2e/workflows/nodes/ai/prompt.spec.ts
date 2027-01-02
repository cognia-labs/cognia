/**
 * E2E: ai.prompt — editor + runtime through mock Anthropic.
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

test.describe("workflow node — ai.prompt", () => {
  // Own instance: the shared one answers every spec that runs beside this one.
  const model = createMockAnthropicServer()
  test.beforeAll(() => model.start())
  test.afterAll(() => model.stop())

  test.beforeEach(async ({ page }) => {
    model.reset()
    await prepareWorkflowLibrary({ page })
  })

  test("seeded ai.prompt node renders on canvas + inspector exposes required fields", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "ai-prompt")
    await assertNodeOnCanvas(page, { kind: "ai.prompt", label: "Prompt" })
    await openNodeInspector(page, "ai.prompt")
    await expect(page.locator("#ins-userPrompt, [data-field=userPrompt]").first()).toBeVisible()
    await expect(page.locator("#ins-model, [data-field=model]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "ai.prompt", {
      fields: { userPrompt: "Summarize this workflow." },
    })
  })

  test("manual run lands a succeeded run row when the mock Anthropic responds", async ({
    page,
  }) => {
    model.setMessagesScenario({ kind: "canned", text: "Hello from the model" })
    const wfId = await seedAndOpenWorkflow(page, "ai-prompt", { baseURL: `${model.baseUrl}/v1` })
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    expect(await readStepOutput(page, wfId, "n_prompt")).toMatchObject({
      completion: "Hello from the model",
    })
    expect(model.messagesCalls).toHaveLength(1)
  })
})
