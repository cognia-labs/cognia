/**
 * Tests for lib/db/connector-drafts.ts — outbound draft approval queue.
 */

import {
  closeDraftsOfConnection,
  createDraft,
  listApprovedWithFollowUp,
  listPendingForConversation,
  approveDraft,
  rejectDraft,
  sweepExpired,
} from "./connector-drafts"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const segments: MessageSegment[] = [{ type: "text", text: "Hello!" }]

function baseInput() {
  return {
    conversationKey: "telegram:adp_1:chat_1",
    sessionId: "sess_abc",
    segments,
  }
}

const followUp = (conversationKey: string, over: object = {}) => ({
  id: `follow-${conversationKey}`,
  conversationKey,
  sessionId: "s",
  segments,
  status: "approved" as const,
  createdAt: 1,
  updatedAt: 100,
  postApprovalAction: {
    kind: "dispatch_task" as const,
    conversationKey,
    sessionId: "s",
    adapterId: "a",
    overridePatch: {},
    status: "failed" as const,
  },
  ...over,
})

it("lists approved drafts that set off more than their message, since a moment", async () => {
  await getDb().connectorDrafts.bulkPut([
    followUp("telegram:a:1", { id: "old", updatedAt: 9 }),
    followUp("telegram:a:1", { id: "first" }),
    followUp("telegram:a:1", { id: "newest", createdAt: 2 }),
    followUp("telegram:a:1", { id: "plain", postApprovalAction: undefined }),
    followUp("telegram:a:1", { id: "open", status: "pending" }),
  ])
  expect((await listApprovedWithFollowUp(10)).map(({ id }) => id)).toEqual(["newest", "first"])
})

it("ends what a removed connection can no longer send and keeps the rows (A10)", async () => {
  const open = await createDraft(baseInput())
  const other = await createDraft({ ...baseInput(), conversationKey: "telegram:adp_10:chat_1" })
  const rejected = await createDraft(baseInput())
  await rejectDraft(rejected.id)
  await getDb().connectorDrafts.put(followUp("telegram:adp_1:chat_2"))

  expect(await closeDraftsOfConnection("telegram:adp_1:")).toBe(2)

  const db = getDb()
  expect(await db.connectorDrafts.get(open.id)).toMatchObject({ status: "expired", segments })
  expect((await db.connectorDrafts.get(other.id))?.status).toBe("pending")
  expect((await db.connectorDrafts.get(rejected.id))?.status).toBe("rejected")
  const left = await db.connectorDrafts.get("follow-telegram:adp_1:chat_2")
  expect(left?.postApprovalAction?.dismissedAt).toEqual(expect.any(Number))
  expect(await approveDraft(open.id)).toBe(false)
  expect(await closeDraftsOfConnection("telegram:adp_1:")).toBe(0)
})

describe("connector-drafts", () => {
  it("createDraft creates a pending row with generated id", async () => {
    const draft = await createDraft(baseInput())
    expect(draft.id).toMatch(/^cdr_/)
    expect(draft.status).toBe("pending")
    expect(draft.conversationKey).toBe("telegram:adp_1:chat_1")
    expect(draft.segments).toEqual(segments)
    expect(draft.createdAt).toBeGreaterThan(0)
  })

  it("retains the producing Host execution across approval", async () => {
    const draft = await createDraft({ ...baseInput(), personalExecutionRunId: "host-run" })
    await approveDraft(draft.id)
    expect((await getDb().connectorDrafts.get(draft.id))?.personalExecutionRunId).toBe("host-run")
  })

  it("createDraft stores optional fields (sourceMessageId, expiresAt)", async () => {
    const draft = await createDraft({
      ...baseInput(),
      sourceMessageId: "src_msg_1",
      expiresAt: Date.now() + 60_000,
    })
    expect(draft.sourceMessageId).toBe("src_msg_1")
    expect(draft.expiresAt).toBeGreaterThan(Date.now())
  })

  it("listPendingForConversation returns pending drafts in createdAt asc order", async () => {
    const d1 = await createDraft(baseInput())
    await new Promise((r) => setTimeout(r, 1))
    const d2 = await createDraft(baseInput())
    await new Promise((r) => setTimeout(r, 1))
    const d3 = await createDraft(baseInput())
    const pending = await listPendingForConversation("telegram:adp_1:chat_1")
    expect(pending.map((d) => d.id)).toEqual([d1.id, d2.id, d3.id])
  })

  it("listPendingForConversation excludes approved/rejected/expired drafts", async () => {
    const d1 = await createDraft(baseInput())
    const d2 = await createDraft(baseInput())
    await approveDraft(d1.id)
    const pending = await listPendingForConversation("telegram:adp_1:chat_1")
    expect(pending.map((d) => d.id)).toEqual([d2.id])
  })

  it("approveDraft sets status to approved", async () => {
    const draft = await createDraft(baseInput())
    await approveDraft(draft.id)
    const updated = await getDb().connectorDrafts.get(draft.id)
    expect(updated?.status).toBe("approved")
  })

  it("approveDraft expires a draft whose TTL elapsed by the time it commits (F02)", async () => {
    const draft = await createDraft({ ...baseInput(), expiresAt: Date.now() + 60_000 })
    const later = Date.now() + 120_000
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(later)
    try {
      expect(await approveDraft(draft.id, { approvedJobId: "job-1" })).toBe(false)
    } finally {
      nowSpy.mockRestore()
    }
    const updated = await getDb().connectorDrafts.get(draft.id)
    expect(updated?.status).toBe("expired")
    expect(updated?.approvedJobId).toBeUndefined()
    expect(updated?.updatedAt).toBe(later)
  })

  it("rejectDraft rejects a pending draft even past its TTL", async () => {
    const draft = await createDraft({ ...baseInput(), expiresAt: Date.now() - 1 })
    expect(await rejectDraft(draft.id)).toBe(true)
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("rejected")
  })

  it("rejectDraft sets status to rejected", async () => {
    const draft = await createDraft(baseInput())
    await rejectDraft(draft.id)
    const updated = await getDb().connectorDrafts.get(draft.id)
    expect(updated?.status).toBe("rejected")
  })

  it("sweepExpired sets status=expired for past-expiresAt pending rows and returns count", async () => {
    const pastAt = Date.now() - 1000
    const futureAt = Date.now() + 60_000
    const d1 = await createDraft({ ...baseInput(), expiresAt: pastAt })
    const d2 = await createDraft({ ...baseInput(), expiresAt: futureAt })
    const d3 = await createDraft(baseInput()) // no expiresAt
    const count = await sweepExpired()
    expect(count).toBe(1)
    const updated1 = await getDb().connectorDrafts.get(d1.id)
    const updated2 = await getDb().connectorDrafts.get(d2.id)
    const updated3 = await getDb().connectorDrafts.get(d3.id)
    expect(updated1?.status).toBe("expired")
    expect(updated2?.status).toBe("pending")
    expect(updated3?.status).toBe("pending")
  })

  it("sweepExpired returns 0 when nothing has expired", async () => {
    await createDraft(baseInput())
    const count = await sweepExpired()
    expect(count).toBe(0)
  })

  it("sweepExpired does not expire already-approved drafts", async () => {
    const expiresAt = Date.now() + 1_000
    const draft = await createDraft({ ...baseInput(), expiresAt })
    // Approved while live; the sweep runs after the TTL would have elapsed.
    await approveDraft(draft.id)
    const count = await sweepExpired(expiresAt + 5_000)
    expect(count).toBe(0)
    const updated = await getDb().connectorDrafts.get(draft.id)
    expect(updated?.status).toBe("approved")
  })

  it("approveDraft and rejectDraft enforce compare-and-set from pending (F14)", async () => {
    const d1 = await createDraft(baseInput())
    expect(await rejectDraft(d1.id)).toBe(true)
    expect(await approveDraft(d1.id, { approvedJobId: "job-late" })).toBe(false)
    expect((await getDb().connectorDrafts.get(d1.id))?.status).toBe("rejected")
    expect((await getDb().connectorDrafts.get(d1.id))?.approvedJobId).toBeUndefined()

    const d2 = await createDraft(baseInput())
    expect(await approveDraft(d2.id, { approvedJobId: "job-ok" })).toBe(true)
    expect(await rejectDraft(d2.id)).toBe(false)
    expect((await getDb().connectorDrafts.get(d2.id))?.status).toBe("approved")
    expect((await getDb().connectorDrafts.get(d2.id))?.approvedJobId).toBe("job-ok")
  })

  it("sweepExpired never overwrites a draft approved concurrently (F14)", async () => {
    const expiresAt = Date.now() + 60_000
    const draft = await createDraft({ ...baseInput(), expiresAt })
    // The approval decides on the real (pre-TTL) clock, the sweep on a later
    // one; whichever commits first wins and the other leaves it alone.
    const [approved, swept] = await Promise.all([
      approveDraft(draft.id, { approvedJobId: "job-1" }),
      sweepExpired(expiresAt + 5_000),
    ])
    const stored = await getDb().connectorDrafts.get(draft.id)
    if (approved) {
      expect(swept).toBe(0)
      expect(stored?.status).toBe("approved")
      expect(stored?.approvedJobId).toBe("job-1")
    } else {
      expect(swept).toBe(1)
      expect(stored?.status).toBe("expired")
    }
  })

  describe("workspace (project) scoping", () => {
    it("stamps a draft with the session's projectId", async () => {
      await getDb().sessions.put({
        id: "sess_abc",
        projectId: "proj-A",
        title: "a",
        updatedAt: 1,
        createdAt: 1,
      } as never)
      const draft = await createDraft(baseInput())
      expect(draft.projectId).toBe("proj-A")
    })
  })

  it("deduplicates repeated draft creation sharing an outboundPreview idempotencyKey (ADV08)", async () => {
    const preview = {
      conversationRef: { platform: "lark" as const, adapterId: "a1", channelId: "oc_1" },
      segments: [{ type: "text" as const, text: "Brief" }],
      metadata: { idempotencyKey: "dispatch-brief:stable-key" },
    }
    const first = await createDraft({ ...baseInput(), outboundPreview: preview })
    const second = await createDraft({ ...baseInput(), outboundPreview: preview })
    expect(second.id).toBe(first.id)
    expect(await getDb().connectorDrafts.count()).toBe(1)
  })
})
