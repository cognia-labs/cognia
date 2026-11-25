/**
 * Editor contract for retrieval.search: form fields and durable graph state.
 * The executor is implemented in lib/workflow/nodes/retrieval/index.ts.
 * These assertions do not claim runtime or real-provider acceptance.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../../helpers/db-reset"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertNodeOnCanvas,
  openNodeInspector,
  reopenAndAssertNode,
  saveWorkflow,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — retrieval.search — editor persistence", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("seeded twin search renders query, domains and twin fields; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "retrieval-search")
    await assertNodeOnCanvas(page, { kind: "retrieval.search", label: "Search" })
    await openNodeInspector(page, "retrieval.search")
    await expect(page.locator("[data-field=query]").first()).toBeVisible()
    await expect(page.locator("[data-field=domains]").first()).toBeVisible()
    await expect(page.getByTestId("rs-domain-twin")).toBeChecked()
    await expect(page.locator("[data-field=twinId]").first()).toBeVisible()
    // Knowledge bases are asked for only once the kb domain is on.
    await expect(page.locator("[data-field=knowledgeBaseIds]")).toHaveCount(0)
    await page.getByTestId("rs-domain-kb").click()
    await expect(page.locator("[data-field=knowledgeBaseIds]").first()).toBeVisible()
    await saveWorkflow(page)
    await reopenAndAssertNode(page, wfId, { kind: "retrieval.search" })
  })
})
