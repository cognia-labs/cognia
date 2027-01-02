import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../helpers/db-reset"
import { touchDrag } from "../helpers/gestures"
import { bootstrapMirroredPhone, expectDeliveredCommands } from "./companion-fixture"

test.describe("mobile — twin drafts", () => {
  test("a phone without a Twin explains why the review panel is empty", async ({ page }) => {
    await bootstrapStandaloneMobile(page, undefined, "/discover?category=twinDrafts")
    await expect(page.getByText("No Digital Twin selected")).toBeVisible()
    await expect(page.getByTestId("twin-drafts-panel")).toHaveCount(0)
  })

  test("@critical syncs pending drafts and delivers both swipe decisions to the Host", async ({
    page,
  }) => {
    const now = Date.now()
    const twinId = "twn_e2e"
    const decisions = [
      { id: "draft_a", name: "Release guide", action: "accept" },
      { id: "draft_b", name: "Support guide", action: "reject" },
    ] as const
    await bootstrapMirroredPhone(
      page,
      {
        twins: [{ id: twinId, name: "E2E Twin", createdAt: now, updatedAt: now }],
        twinDrafts: decisions.map(({ id, name }) => ({
          id,
          twinId,
          jobId: "job_a",
          kind: "character",
          payload: { kind: "character", data: { name, description: "Draft for review" } },
          provenance: { chunkIds: [], rationale: "E2E example" },
          status: "pending",
          createdAt: now,
          updatedAt: now,
        })),
      },
      "/discover?category=twinDrafts"
    )
    const drafts = page.getByTestId("twin-drafts-panel")
    await expect(drafts.getByRole("listitem")).toHaveCount(2)
    for (const { id, name, action } of decisions) {
      await test.step(`${action} ${name}`, async () => {
        const card = page.getByTestId(`twin-draft-card-${id}`)
        await expect(card.getByRole("heading", { name })).toBeVisible()
        await card.click({ trial: true })
        const box = await card.boundingBox()
        if (!box) throw new Error(`Draft ${id} disappeared before review`)
        const row = drafts.getByTestId("swipe-row").filter({ has: card })
        const x = box.x + box.width / 2
        const y = box.y + box.height / 2
        const accept = action === "accept"
        await touchDrag(page, { x, y }, { x: x + (accept ? -120 : 120), y })
        await expect(row).toHaveAttribute("data-open", accept ? "right" : "left")
        await row.getByTestId(`swipe-action-${action}`).click()
        await expect(row).toHaveAttribute("data-open", "closed")
      })
    }
    await expectDeliveredCommands(
      page,
      "twin_draft_review",
      decisions.map(({ id, action }) => ({ twinId, draftId: id, action }))
    )
  })
})
