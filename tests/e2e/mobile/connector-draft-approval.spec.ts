/**
 * E2E: connector draft approval — prove UI intent reaches the paired desktop
 * command boundary, including transport retry, instead of only disappearing
 * from the local list.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapCogniaMobile, readDexieRow, readDexieRows } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"
import {
  companionConfigSecureStorage,
  expectDeliveredCommands,
  expectDraftDecision,
  mockV2BaseUrl,
  hostCalls,
  openPairedDrafts,
  setPairedPhoneOnline,
  provisionMockCompanionConfig,
  seedConnectorDraft,
  waitForPairedHost,
} from "./companion-fixture"

interface DraftRowView {
  status: string
}

interface QueueRowView {
  id: string
  command: string
  payload: { draftId?: string }
  status: string
  attempts: number
  lastError?: string
}

test.use({ serviceWorkers: "block" })

test.describe("mobile — connector draft approval", () => {
  test.beforeEach(async ({ page }) => {
    const companionConfig = await provisionMockCompanionConfig(
      mockV2BaseUrl(),
      `e2e-draft-approval-${crypto.randomUUID()}`
    )
    await injectCapacitor(page, {
      network: { connected: false, connectionType: "none" },
      secureStorage: companionConfigSecureStorage(companionConfig),
    })
    await page.goto("/onboarding")
    await bootstrapCogniaMobile(page, "paired")
    await waitForPairedHost(page)
  })

  test("approve retries a transient RPC failure and reaches the desktop boundary", async ({
    page,
  }) => {
    const draftId = await seedConnectorDraft(page, {
      adapterId: "adapter-e2e",
      conversationKey: "lark:adapter-e2e:chat-approve",
      content: "Pending reply",
    })

    const rpcUrl = `${mockV2BaseUrl()}/api/_rpc/connector_approve_draft`
    const idempotencyKeys: string[] = []
    let attempts = 0
    await page.route(rpcUrl, async (route) => {
      attempts += 1
      idempotencyKeys.push(route.request().headers()["idempotency-key"] ?? "")
      if (attempts === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ message: "transient E2E failure" }),
        })
        return
      }
      await route.continue()
    })

    await openPairedDrafts(page)
    // The confirm step quotes the reply too, so look at the row itself.
    const draftRow = page.getByTestId(`draft-row-${draftId}`)
    await expect(draftRow).toContainText("Pending reply", { timeout: 15_000 })
    await page.getByTestId(`draft-approve-${draftId}`).click()
    await page.getByTestId("draft-approve-cancel").click()
    await expect(draftRow).toBeVisible()
    expect((await readDexieRow<DraftRowView>(page, { table: "connectorDrafts", key: draftId }))?.status).toBe("pending")
    const jobs = await readDexieRows<QueueRowView>(page, { table: "mobileOutboundQueue" })
    expect(jobs.filter(({ payload }) => payload.draftId === draftId)).toEqual([])
    expect(attempts).toBe(0)
    await page.getByTestId(`draft-approve-${draftId}`).click()
    await page.getByTestId("draft-approve-confirm").click()
    await expect(draftRow).toBeHidden()

    await expect
      .poll(async () => {
        const row = await readDexieRow<DraftRowView>(page, {
          table: "connectorDrafts",
          key: draftId,
        })
        return row?.status
      })
      .toBe("approved")

    await setPairedPhoneOnline(page, true)

    await expect.poll(() => attempts, { timeout: 15_000 }).toBe(2)
    expect(idempotencyKeys[0]).toBeTruthy()
    expect(idempotencyKeys[1]).toBe(idempotencyKeys[0])

    await expect
      .poll(async () => {
        const rows = await readDexieRows<QueueRowView>(page, { table: "mobileOutboundQueue" })
        const row = rows.find(
          (candidate) =>
            candidate.command === "connector_approve_draft" &&
            candidate.payload.draftId === draftId
        )
        return row ? `${row.status}:${row.attempts}:${row.lastError ?? ""}` : "missing"
      })
      .toBe("sent:0:")

    const calls = await hostCalls()
    expect(calls).toContainEqual(
      expect.objectContaining({
        command: "connector_approve_draft",
        body: { draftId, segments: [{ type: "text", text: "Pending reply" }] },
      })
    )
  })

  test("reject persists locally and sends the matching desktop command", async ({ page }) => {
    const draftId = await seedConnectorDraft(page, {
      adapterId: "adapter-e2e",
      conversationKey: "lark:adapter-e2e:chat-reject",
      content: "Discard this reply",
    })

    await openPairedDrafts(page)
    await expect(page.getByText("Discard this reply")).toBeVisible({ timeout: 15_000 })
    await setPairedPhoneOnline(page, false)
    await page.getByTestId(`draft-reject-${draftId}`).click()
    await expect(page.getByText("Discard this reply")).toBeHidden()
    const queued = async () =>
      (await readDexieRows<QueueRowView>(page, { table: "mobileOutboundQueue" })).filter(
        ({ payload }) => payload.draftId === draftId
      )
    await expect.poll(queued).toMatchObject([
      { command: "connector_reject_draft", status: "pending" },
    ])

    const [job] = await queued()
    await expectDraftDecision(page, draftId, job.id, "reject", "awaiting_host")
    await setPairedPhoneOnline(page, true)
    await expectDeliveredCommands(page, "connector_reject_draft", [{ draftId }])
    await expectDraftDecision(page, draftId, job.id, "reject", "accepted")

    const calls = await hostCalls()
    expect(calls).toContainEqual(
      expect.objectContaining({
        command: "connector_reject_draft",
        body: { draftId },
      })
    )
  })
})
