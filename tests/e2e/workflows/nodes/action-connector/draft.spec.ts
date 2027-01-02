/**
 * E2E: action.connector.draft — persists a draft for human approval.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { readDexieRow } from "../../../helpers/db-reset"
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

test.describe("workflow node — action.connector.draft", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded connector draft renders + sessionId + content fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-connector-draft")
    await assertNodeOnCanvas(page, { kind: "action.connector.draft", label: "Draft" })
    await openNodeInspector(page, "action.connector.draft")
    await expect(page.locator("#ins-sessionId, [data-field=sessionId]").first()).toBeVisible()
    await expect(page.locator("#ins-content, [data-field=content]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "action.connector.draft", {
      fields: { sessionId: "session_edited", content: "Review this draft before delivery" },
    })
  })

  test("manual run leaves an encrypted draft waiting for a host in the browser inbox", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-connector-draft")
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    const output = (await readStepOutput(page, wfId, "n_cd")) as { draftId: string }
    const target = {
      conversationKey: "lark:adapter_fixture:chat_fixture",
      sessionId: "sess_fixture",
    }
    expect(output).toMatchObject({ draftId: expect.any(String), ...target })
    const stored = { table: "connectorDrafts", key: output.draftId }
    const pending = await readDexieRow(page, stored)
    expect(pending).toMatchObject({
      ...target,
      status: "pending",
      __cogniaEncryptedContent: expect.any(Object),
    })
    expect(pending).not.toHaveProperty("segments")

    await page.goto("/inbox/needs-me")
    await expect(page.getByRole("button", { name: "Inbox, 1 waiting" })).toBeVisible()
    await expect(page.getByText("Connect a host to use the Inbox", { exact: true })).toBeVisible()
    await expect(page.getByRole("button", { name: "Pair a host" })).toBeEnabled()
    await expect(page.getByTestId("draft-approve-btn")).toHaveCount(0)
    expect(await readDexieRow(page, stored)).toMatchObject({ ...target, status: "pending" })
  })
})
