/**
 * @jest-environment jsdom
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { DEFAULT_LOCAL_ACCOUNT_ID } from "@/lib/accounts/active-account-id"
import { getDb } from "@/lib/db/schema"
import {
  recordFailure,
  retryDeadletter,
  withdrawQueuedAction,
} from "@/lib/db/mobile-outbound-queue"
import { createDraft } from "@/lib/db/connector-drafts"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import type { ConversationReference } from "@cognia/plugin-contract/types/connectors/event"
import { readForResolution, upsertByConversationKey } from "@/lib/db/conversation-overrides"

import { __resetPendingOverridesForTests, hasPendingOverrideMutation } from "./pending-overrides"
import {
  approveDraftRemotely,
  captureRelayScope,
  mutateOverrideRemotely,
  rejectDraftRemotely,
  sendManualReplyRemotely,
} from "./remote"

const ADAPTER = "tg-1"
const KEY = "telegram:tg-1:555"
const SESSION = "s-1"
const REF: ConversationReference = { platform: "telegram", adapterId: ADAPTER }

const manualInput = {
  adapterId: ADAPTER,
  conversationKey: KEY,
  sessionId: SESSION,
  conversationRef: REF,
  segments: [{ type: "text" as const, text: "on it" }],
  idempotencyKey: "idem-1",
  clientMessageId: "client-msg-1",
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  __resetPendingOverridesForTests()
  setActiveRuntimeTargetContext(DEFAULT_LOCAL_ACCOUNT_ID, "host-1")
  await restoreDb()
})

afterEach(() => clearActiveRuntimeTargetContext())

describe("sendManualReplyRemotely", () => {
  it("relays reply provenance as internal metadata and keeps it in the optimistic mirror", async () => {
    const messageMetadata = { replyTo: { messageId: "parent", preview: "quoted" } }
    const { queueRow, messageId } = await sendManualReplyRemotely({
      ...manualInput,
      messageMetadata,
    })
    expect(queueRow.payload.messageMetadata).toEqual(messageMetadata)
    expect((queueRow.payload.request as { metadata: unknown }).metadata).toEqual({
      idempotencyKey: "idem-1",
    })
    expect((await getDb().messages.get(messageId))?.metadata).toMatchObject(messageMetadata)
  })
  it("enqueues the relay RPC and mirrors the message optimistically", async () => {
    const { queueRow, messageId } = await sendManualReplyRemotely(manualInput)

    expect(queueRow.command).toBe("connector_enqueue_outbound")
    // The one key the whole stack dedupes on: the queue row's header, the
    // outbound request metadata, and the host arm's `outboundQueue` lookup.
    expect(queueRow.idempotencyKey).toBe("idem-1")
    expect(queueRow.payload).toMatchObject({
      adapterId: ADAPTER,
      conversationKey: KEY,
      sessionId: SESSION,
      clientMessageId: "client-msg-1",
      request: { metadata: { idempotencyKey: "idem-1" } },
    })

    expect(messageId).toBe("client-msg-1")
    const mirror = await getDb().messages.get("client-msg-1")
    expect(mirror?.role).toBe("user")
    expect(mirror?.parts).toEqual([{ type: "text", text: "on it" }])
    // The host stamps `outboundJobId`; until it syncs down the mirror only
    // carries relay state, separate from actual platform delivery.
    expect(mirror?.metadata?.relayState).toBe("pending")
    expect(mirror?.metadata?.relayIdempotencyKey).toBe("idem-1")
    expect(mirror?.metadata?.personalMarkVersion).toBe(1)
    expect(mirror?.metadata?.outboundJobId).toBeUndefined()
  })

  it("stamps the optimistic mirror as the session's last-message preview", async () => {
    await getDb().sessions.add({ id: SESSION, title: "t", createdAt: 1, updatedAt: 1 } as never)
    const { messageId } = await sendManualReplyRemotely(manualInput)

    // The stamp runs after the queue transaction (it does not cover
    // `sessions`), so the Inbox row on this device reflects the reply before
    // the host's authoritative copy syncs down.
    const mirror = await getDb().messages.get(messageId)
    const session = await getDb().sessions.get(SESSION)
    expect(session?.lastMessagePreview).toBe("on it")
    expect(session?.lastMessageAt).toBe(mirror?.createdAt)
  })

  it("restores the previous preview on failure, re-stamps on retry and never rewinds newer traffic", async () => {
    const db = getDb()
    await db.sessions.add({ id: SESSION, title: "t", createdAt: 1, updatedAt: 1 } as never)
    await db.messages.add({
      id: "prior",
      sessionId: SESSION,
      role: "user",
      parts: [{ type: "text", text: "previous" }],
      createdAt: 10,
    })
    const { queueRow, messageId } = await sendManualReplyRemotely(manualInput)
    const sentAt = (await db.messages.get(messageId))!.createdAt
    await recordFailure({
      id: queueRow.id,
      error: Object.assign(new Error("denied"), { retryable: false }),
    })
    expect(await db.sessions.get(SESSION)).toMatchObject({
      lastMessagePreview: "previous",
      lastMessageAt: 10,
    })
    await retryDeadletter(queueRow.id)
    expect((await db.sessions.get(SESSION))?.lastMessagePreview).toBe("on it")
    await db.sessions.update(SESSION, { lastMessageAt: sentAt + 1, lastMessagePreview: "newer" })
    await withdrawQueuedAction(queueRow.id)
    expect((await db.sessions.get(SESSION))?.lastMessagePreview).toBe("newer")
  })

  it("clears the preview when the only message is withdrawn", async () => {
    await getDb().sessions.add({ id: SESSION, title: "t", createdAt: 1, updatedAt: 1 } as never)
    const { queueRow } = await sendManualReplyRemotely(manualInput)
    await withdrawQueuedAction(queueRow.id)
    const session = await getDb().sessions.get(SESSION)
    expect(session?.lastMessageAt).toBeUndefined()
    expect(session?.lastMessagePreview).toBeUndefined()
  })

  it("carries replyTo / threadId through to the host", async () => {
    const { queueRow } = await sendManualReplyRemotely({
      ...manualInput,
      replyTo: { messageId: "m-remote" },
      threadId: "th-1",
    })
    expect(queueRow.payload.request).toMatchObject({
      replyTo: { messageId: "m-remote" },
      threadId: "th-1",
    })
  })

  it("labels the row for the offline-queue UI", async () => {
    const { queueRow } = await sendManualReplyRemotely(manualInput, { label: "Reply to Ada" })
    expect(queueRow.label).toBe("Reply to Ada")
  })
})

describe("approveDraftRemotely", () => {
  async function seedDraft() {
    return createDraft({
      sessionId: SESSION,
      conversationKey: KEY,
      segments: [{ type: "text", text: "draft text" }],
    })
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

  it("relays the approval under a deterministic draft-derived UUID and flips the local mirror (F08)", async () => {
    const draft = await seedDraft()
    const row = await approveDraftRemotely(draft.id, undefined)
    const repeat = await approveDraftRemotely(draft.id, undefined)

    expect(row.command).toBe("connector_approve_draft")
    expect(row.idempotencyKey).toMatch(UUID_RE)
    expect(repeat.idempotencyKey).toBe(row.idempotencyKey)
    expect(row.payload).toEqual({ draftId: draft.id })
    expect(await getDb().connectorDrafts.get(draft.id)).toMatchObject({
      status: "approved",
      relayDecision: { queueId: row.id, action: "approve", state: "awaiting_host" },
    })
  })

  it("restores pending work on terminal relay failure or confirmed unsent withdrawal (F04)", async () => {
    const { recordFailure, withdrawQueuedAction } = await import("@/lib/db/mobile-outbound-queue")
    const d1 = await seedDraft()
    const q1 = await approveDraftRemotely(d1.id, undefined)
    const status = await recordFailure({
      id: q1.id,
      error: Object.assign(new Error("forbidden"), { retryable: false }),
    })
    expect(status).toBe("deadlettered")
    expect((await getDb().connectorDrafts.get(d1.id))?.status).toBe("pending")

    const d2 = await seedDraft()
    const q2 = await approveDraftRemotely(d2.id, undefined)
    expect(await withdrawQueuedAction(q2.id)).toBe("withdrawn")
    expect((await getDb().connectorDrafts.get(d2.id))?.status).toBe("pending")
  })

  it("rejects an expired draft instead of queueing a remote approval (F02)", async () => {
    const draft = await createDraft({
      sessionId: SESSION,
      conversationKey: KEY,
      segments: [{ type: "text", text: "expired" }],
      expiresAt: Date.now() - 1_000,
    })
    await expect(approveDraftRemotely(draft.id, undefined)).rejects.toMatchObject({
      code: "draft_expired",
    })
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("expired")
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  })

  it("ships the edited segments the operator actually approved", async () => {
    const draft = await seedDraft()
    const edited = [{ type: "text" as const, text: "edited on phone" }]
    const row = await approveDraftRemotely(draft.id, edited)
    expect(row.payload).toEqual({ draftId: draft.id, segments: edited })
  })

  it("leaves a already-settled draft alone", async () => {
    const draft = await seedDraft()
    await getDb().connectorDrafts.update(draft.id, { status: "rejected" })
    await approveDraftRemotely(draft.id, undefined)
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("rejected")
  })
})

describe("rejectDraftRemotely", () => {
  it("relays the rejection under a deterministic UUID and flips the local mirror (F08)", async () => {
    const draft = await createDraft({
      sessionId: SESSION,
      conversationKey: KEY,
      segments: [{ type: "text", text: "draft" }],
    })
    const row = await rejectDraftRemotely(draft.id)
    const repeat = await rejectDraftRemotely(draft.id)
    expect(row.command).toBe("connector_reject_draft")
    expect(row.idempotencyKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    )
    expect(repeat.idempotencyKey).toBe(row.idempotencyKey)
    expect(await getDb().connectorDrafts.get(draft.id)).toMatchObject({
      status: "rejected",
      relayDecision: { queueId: row.id, action: "reject", state: "awaiting_host" },
    })
  })
})

describe("switching Host while a decision is on its way (E04)", () => {
  const switchHost = () => setActiveRuntimeTargetContext(DEFAULT_LOCAL_ACCOUNT_ID, "host-2")

  it.each([
    ["approval", (id: string) => approveDraftRemotely(id, undefined)],
    ["rejection", (id: string) => rejectDraftRemotely(id)],
  ])("refuses an %s instead of queueing it for the other Host", async (_name, decide) => {
    const draft = await createDraft({
      sessionId: SESSION,
      conversationKey: KEY,
      segments: [{ type: "text", text: "for host 1" }],
    })
    const decided = decide(draft.id)
    switchHost()
    await expect(decided).rejects.toThrow("outbound_queue_scope_changed")
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
    const kept = await getDb().connectorDrafts.get(draft.id)
    expect(kept?.status).toBe("pending")
    expect(kept?.relayDecision).toBeUndefined()
  })

  it("refuses a reply written for the Host that was open when it was sent", async () => {
    const scope = captureRelayScope()
    switchHost()
    await expect(sendManualReplyRemotely(manualInput, { scope })).rejects.toThrow(
      "outbound_queue_scope_changed"
    )
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
    expect(await getDb().messages.count()).toBe(0)
  })
})

describe("mutateOverrideRemotely", () => {
  it("enqueues the mutation verbatim and applies the optimistic mirror", async () => {
    await upsertByConversationKey({ conversationKey: KEY, sessionId: SESSION })
    const mutation = { kind: "setPinned", conversationKey: KEY, pinned: true } as const

    const row = await mutateOverrideRemotely(mutation)

    expect(row.command).toBe("conversation_overrides_update")
    expect(row.payload).toEqual({ mutation })
    expect((await readForResolution(KEY))?.pinned).toBe(true)
  })

  it("releases the memory marker but leaves the queue row holding the key pending", async () => {
    await upsertByConversationKey({ conversationKey: KEY, sessionId: SESSION })
    await mutateOverrideRemotely({ kind: "setPinned", conversationKey: KEY, pinned: true })

    // The in-memory marker only had to cover the window before the row was
    // persisted; from here the durable row is what keeps a sync pull from
    // clobbering the optimistic write.
    expect(hasPendingOverrideMutation(KEY)).toBe(false)
    const rows = await getDb().mobileOutboundQueue.toArray()
    expect(rows).toHaveLength(1)
    expect(rows[0].status).toBe("pending")
  })

  it("releases the marker even when the enqueue throws", async () => {
    clearActiveRuntimeTargetContext() // makes `enqueue` reject
    await expect(
      mutateOverrideRemotely({ kind: "setPinned", conversationKey: KEY, pinned: true })
    ).rejects.toThrow()
    // A leaked marker would permanently freeze this conversation's sync.
    expect(hasPendingOverrideMutation(KEY)).toBe(false)
  })

  it("rolls the mirror back when a fenced Undo cannot be queued (F10)", async () => {
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: SESSION,
      status: "resolved",
      statusOperationId: "op-resolve",
    })
    clearActiveRuntimeTargetContext() // makes `enqueue` reject after the mirror check passes
    await expect(
      mutateOverrideRemotely({
        kind: "setStatus",
        conversationKey: KEY,
        status: "snoozed",
        snoozeUntil: 99_999,
        expectedStatus: "resolved",
        expectedOperationId: "op-resolve",
      })
    ).rejects.toThrow("Outbound queue requires an active account and runtime target")

    const row = await readForResolution(KEY)
    expect(row?.status).toBe("resolved")
    expect(row?.snoozeUntil).toBeUndefined()
    expect(row?.statusOperationId).toBe("op-resolve")
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  })

  it("queues nothing for a stale fenced Undo and ships the fence to the Host (F10)", async () => {
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: SESSION,
      status: "resolved",
      statusOperationId: "op-newer",
    })
    await expect(
      mutateOverrideRemotely({
        kind: "setStatus",
        conversationKey: KEY,
        status: "open",
        expectedStatus: "resolved",
        expectedOperationId: "op-older",
      })
    ).rejects.toMatchObject({ code: "conversation_state_conflict" })
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)

    const fenced = {
      kind: "setStatus",
      conversationKey: KEY,
      status: "open",
      expectedStatus: "resolved",
      expectedOperationId: "op-newer",
    } as const
    const queued = await mutateOverrideRemotely(fenced)
    expect(queued.payload).toEqual({ mutation: fenced })
    expect((await readForResolution(KEY))?.status).toBe("open")
  })
})

it("rolls back the durable relay when its optimistic message cannot be stored", async () => {
  const fail = jest.spyOn(getDb().messages, "put").mockRejectedValueOnce(new Error("mirror failed"))
  try {
    await expect(sendManualReplyRemotely(manualInput)).rejects.toThrow("mirror failed")
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  } finally {
    fail.mockRestore()
  }
})

it("preserves the enqueue error when a malformed target has no pending marker to release", async () => {
  clearActiveRuntimeTargetContext()
  await expect(mutateOverrideRemotely({ kind: "delete", conversationKey: "" })).rejects.toThrow(
    "Outbound queue requires an active account and runtime target"
  )
  expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  expect(hasPendingOverrideMutation("")).toBe(false)
})
