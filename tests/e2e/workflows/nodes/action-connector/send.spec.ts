/**
 * E2E: action.connector.send — a message to another person passes two checks.
 * The risk gate asks before the step runs (ADR-0070), and because nobody
 * watches a workflow step, the message is then held as a draft until a person
 * allows its recipient (ADR-0239).
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../../helpers/db-reset"
import { configureMockBaseUrls, seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  readLatestRun,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — action.connector.send", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
    await configureMockBaseUrls(page, { lark: process.env.E2E_LARK_BASE_URL! })
  })

  test("seeded connector send renders + adapter + conversation + content fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-connector-send")
    await assertNodeOnCanvas(page, { kind: "action.connector.send", label: "Send" })
    await openNodeInspector(page, "action.connector.send")
    await expect(page.locator("#ins-adapterId, [data-field=adapterId]").first()).toBeVisible()
    await expect(
      page.locator("#ins-conversationKey, [data-field=conversationKey]").first()
    ).toBeVisible()
    await expect(page.locator("#ins-content, [data-field=content]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "action.connector.send")
  })

  test("a manual run asks first, then holds the message as a draft", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-connector-send")
    await triggerRun(page, { waitForStatus: false })

    await page.getByRole("button", { name: "Notifications", exact: true }).click()
    const inbox = page.getByRole("dialog")
    await expect(inbox.getByText("Approve action.connector.send?")).toBeVisible()
    expect((await readLatestRun(page, wfId))?.status).toBe("running")

    await inbox.getByRole("button", { name: "Approve", exact: true }).click()
    await assertLatestRunStatus(page, wfId, "succeeded")
    const sent = (await readLatestRun(page, wfId))?.events.find(
      (event) => event.type === "step_completed" && event.stepId !== "n_trigger"
    )
    expect(sent?.payload).toMatchObject({ output: { heldAsDraft: true, delivered: false } })
  })
})
