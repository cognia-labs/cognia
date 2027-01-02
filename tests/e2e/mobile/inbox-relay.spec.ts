/**
 * E2E: cross-shell inbox relay (ADR-0131).
 *
 * The sibling `connector-draft-approval.spec.ts` proves a phone's approval
 * reaches the desktop command boundary at all. This suite proves the two
 * things ADR-0131 changed about that boundary:
 *
 *  1. the approval now carries the SEGMENTS the operator approved, so the
 *     host sends what was on screen rather than re-reading the draft; and
 *  2. a shell that can neither run connectors nor relay to a host says so,
 *     instead of rendering an empty conversation list with inert controls.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import {
  bootstrapCogniaMobile,
  completedOnboarding,
  ensureAppMounted,
  setCogniaSettings,
} from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"
import {
  companionConfigSecureStorage,
  expectDeliveredCommands,
  expectDraftDecision,
  hostCalls,
  mockV2BaseUrl,
  openPairedDrafts,
  setPairedPhoneOnline,
  provisionMockCompanionConfig,
  seedConnectorDraft,
  waitForPairedHost,
} from "./companion-fixture"

test.use({ serviceWorkers: "block" })

test.describe("mobile — inbox relay", () => {
  test.beforeEach(async ({ page }) => {
    const companionConfig = await provisionMockCompanionConfig(mockV2BaseUrl())
    await injectCapacitor(page, {
      network: { connected: false, connectionType: "none" },
      secureStorage: companionConfigSecureStorage(companionConfig),
    })
    await page.goto("/onboarding")
    await bootstrapCogniaMobile(page, "paired")
    await waitForPairedHost(page)
  })

  test("@critical an approval carries the approved segments and one stable idempotency key", async ({
    page,
  }) => {
    const content = "Ship it — relayed from the phone"
    const draftId = await seedConnectorDraft(page, {
      adapterId: "adapter-relay",
      conversationKey: "lark:adapter-relay:chat-relay",
      content,
    })

    await openPairedDrafts(page)
    // The confirm step quotes the reply too, so look at the row itself.
    const draftRow = page.getByTestId(`draft-row-${draftId}`)
    await expect(draftRow).toContainText(content, { timeout: 15_000 })
    await page.getByTestId(`draft-approve-${draftId}`).click()
    await setPairedPhoneOnline(page, false)
    await page.getByTestId("draft-approve-confirm").click()
    await expect(draftRow).toBeHidden()

    // The queue row is the relay's unit of durability. ADR-0131 added
    // `segments`, so the host delivers what the operator approved rather than
    // re-reading the draft it may no longer agree with.
    const findQueueRow = () =>
      page.evaluate(
        async (id) =>
          (await window.__cogniaReadMobileOutbound!()).find(
            (row) => row.command === "connector_approve_draft" && row.payload.draftId === id
          ),
        draftId
      )
    await expect.poll(async () => (await findQueueRow())?.status).toBe("pending")
    const queued = (await findQueueRow())!

    const payload = { draftId, segments: [{ type: "text", text: content }] }
    expect(queued.payload).toEqual(payload)
    await expectDraftDecision(page, draftId, queued.id, "approve", "awaiting_host")
    // The Host admits only UUID keys.
    expect(queued.idempotencyKey).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)

    expect(
      (await hostCalls()).filter((call) => call.idempotencyKey === queued.idempotencyKey)
    ).toEqual([])

    // Fail the first RPC so the retry path is exercised: a relayed write must
    // replay under the SAME key, or the host would send twice.
    const rpcUrl = `${mockV2BaseUrl()}/api/_rpc/connector_approve_draft`
    const idempotencyKeys: string[] = []
    await page.route(rpcUrl, async (route) => {
      idempotencyKeys.push(route.request().headers()["idempotency-key"] ?? "")
      if (idempotencyKeys.length === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ message: "transient E2E failure" }),
        })
        return
      }
      await route.continue()
    })

    await setPairedPhoneOnline(page, true)
    await expect.poll(async () => (await findQueueRow())?.status, { timeout: 15_000 }).toBe("sent")
    await expectDeliveredCommands(page, "connector_approve_draft", [payload])
    expect(idempotencyKeys).toEqual([queued.idempotencyKey, queued.idempotencyKey])
    await expectDraftDecision(page, draftId, queued.id, "approve", "accepted")
  })
})

test.describe("web — inbox without a host", () => {
  test("explains that the Inbox needs a paired host instead of showing an empty list", async ({
    page,
  }) => {
    // No Capacitor, no companion config: a plain browser tab. It can render
    // the Inbox's local mirror but can never write to it, because no adapter
    // runs in a browser. Before ADR-0131 this looked like "you have no
    // conversations" with reply controls that silently did nothing.
    await ensureAppMounted(page, { onboarding: "completed" })
    await setCogniaSettings(page, completedOnboarding)
    await page.goto("/inbox")

    await expect(page.getByTestId("inbox-requires-host")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("state-card-requires-host")).toBeVisible()
    await expect(page.getByTestId("inbox-conversation-list-pane")).toHaveCount(0)
    await expect(page.getByTestId("inbox-detail-pane")).toHaveCount(0)
  })
})
