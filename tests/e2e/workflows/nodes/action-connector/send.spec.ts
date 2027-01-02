/**
 * E2E: action.connector.send — a message to another person passes two checks.
 * The risk gate asks before the step runs (ADR-0070), and because nobody
 * watches a workflow step, the message is then held as a draft until a person
 * allows its recipient (ADR-0239).
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { readDexieRows } from "../../../helpers/db-reset"
import { configureMockBaseUrls, seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
  readLatestRun,
  readStepOutput,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"

const conversationKey = "lark:adapter_fixture:chat_fixture"

async function expectNoDelivery(page: Page) {
  await expect(readDexieRows(page, { table: "outboundQueue" })).resolves.toEqual([])
}

async function requestSend(page: Page) {
  const wfId = await seedAndOpenWorkflow(page, "action-connector-send")
  await triggerRun(page, { waitForStatus: false })
  await page.getByRole("button", { name: "Notifications", exact: true }).click()
  const inbox = page.getByRole("dialog")
  await expect(inbox.getByText("Approve action.connector.send?")).toBeVisible()
  expect((await readLatestRun(page, wfId))?.status).toBe("running")
  await expect(readDexieRows(page, { table: "connectorDrafts" })).resolves.toEqual([])
  await expectNoDelivery(page)
  return { wfId, inbox }
}

test.describe("workflow node — action.connector.send", () => {
  test.beforeEach(async ({ page }) => {
    await prepareWorkflowLibrary({ page })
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
    await expectNodeEditSurvivesReload(page, wfId, "action.connector.send", {
      fields: { conversationKey: "chat-edited", content: "Review this message" },
    })
  })

  test("@critical a manual run asks first, then holds the message as a draft", async ({ page }) => {
    const { wfId, inbox } = await requestSend(page)
    await inbox.getByRole("button", { name: "Approve", exact: true }).click()
    await assertLatestRunStatus(page, wfId, "succeeded")
    const output = (await readStepOutput(page, wfId, "n_cs")) as { draftId: string }
    expect(output).toMatchObject({
      conversationKey,
      adapterId: "adapter_fixture",
      draftId: expect.any(String),
      idempotencyKey: expect.any(String),
      heldAsDraft: true,
      delivered: false,
    })
    const drafts = await readDexieRows(page, { table: "connectorDrafts" })
    expect(drafts).toMatchObject([
      {
        id: output.draftId,
        conversationKey,
        status: "pending",
        __cogniaEncryptedContent: expect.any(Object),
      },
    ])
    expect(drafts[0]).not.toHaveProperty("segments")
    await expectNoDelivery(page)
  })

  test("@critical rejecting the send stops the run before the draft or delivery", async ({
    page,
  }) => {
    const { wfId, inbox } = await requestSend(page)
    await inbox.getByRole("button", { name: "Reject", exact: true }).click()
    await assertLatestRunStatus(page, wfId, "failed")
    const run = await readLatestRun(page, wfId)
    expect(run?.error).toMatchObject({
      nodeId: "n_cs",
      message: expect.stringContaining("rejected by"),
    })
    expect(run?.events).not.toContainEqual(
      expect.objectContaining({ type: "step_completed", stepId: "n_cs" })
    )
    await expect(readDexieRows(page, { table: "connectorDrafts" })).resolves.toEqual([])
    await expectNoDelivery(page)
  })
})
