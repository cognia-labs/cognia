/**
 * E2E: ai.embed — editor + runtime through the mock's OpenAI-style
 * `/v1/embeddings`.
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

// A page the service worker controls fetches through it, past `page.route`.
test.use({ serviceWorkers: "block" })

test.describe("workflow node — ai.embed", () => {
  // Own instance: the shared one answers every spec that runs beside this one.
  const model = createMockAnthropicServer()
  test.beforeAll(() => model.start())
  test.afterAll(() => model.stop())

  test.beforeEach(async ({ page }) => {
    model.reset()
    await prepareWorkflowLibrary({ page })
  })

  test("seeded ai.embed node renders + text field is editable", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "ai-embed")
    await assertNodeOnCanvas(page, { kind: "ai.embed", label: "Embed" })
    await openNodeInspector(page, "ai.embed")
    await expect(page.locator("#ins-input, [data-field=input]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "ai.embed", {
      fields: { input: "Compare the two saved drafts." },
    })
  })

  test("manual run produces a vector via the mock /v1/embeddings endpoint", async ({ page }) => {
    // The node takes a provider, not an address, so its cloud endpoint is what
    // gets answered here.
    await page.route("https://api.openai.com/v1/embeddings", async (route) =>
      route.fulfill({
        response: await route.fetch({ url: `${model.baseUrl}/v1/embeddings` }),
      })
    )
    const vector = Array.from({ length: 32 }, (_, i) => (i + 1) / 32)
    model.setEmbeddingVector(vector)
    const wfId = await seedAndOpenWorkflow(page, "ai-embed", { dimension: vector.length })
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    expect(await readStepOutput(page, wfId, "n_embed")).toMatchObject({ vector, kind: "semantic" })
    expect(model.embeddingsCalls).toHaveLength(1)
  })
})
