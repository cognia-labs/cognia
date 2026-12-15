/**
 * @jest-environment jsdom
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { renderHook, waitFor } from "@testing-library/react"
import { getDb } from "@/lib/db/schema"
import type { OutboundJobRow } from "@/lib/db/connector-types"
import { useLatestOutboundJob } from "./use-latest-outbound-job"

const NOW = 1_750_000_000_000

function job(overrides: Partial<OutboundJobRow> & { id: string }): OutboundJobRow {
  return {
    adapterId: "a1",
    conversationKey: "telegram:a1:123",
    request: {
      conversationRef: { platform: "telegram", adapterId: "a1", chatId: 123 },
      segments: [{ type: "text", text: "hi" }],
      metadata: { idempotencyKey: overrides.id },
    },
    status: "sent",
    attempts: 1,
    createdAt: NOW,
    nextAttemptAt: NOW,
    idempotencyKey: overrides.id,
    source: "ai-run",
    ...overrides,
  }
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

describe("useLatestOutboundJob", () => {
  it("returns null when the conversation has no outbound job", async () => {
    const { result } = renderHook(() => useLatestOutboundJob("telegram:a1:nonexistent"))
    await waitFor(() => {
      expect(result.current).toBeNull()
    })
  })

  it("returns the newest job by createdAt for the matching conversationKey", async () => {
    await getDb().outboundQueue.bulkPut([
      job({ id: "old", createdAt: NOW - 60_000, status: "sent" }),
      job({ id: "new", createdAt: NOW - 5_000, status: "failed", lastError: "boom" }),
      job({ id: "mid", createdAt: NOW - 30_000, status: "sent" }),
    ])
    const { result } = renderHook(() => useLatestOutboundJob("telegram:a1:123"))
    await waitFor(() => {
      expect(result.current?.id).toBe("new")
    })
    expect(result.current).toMatchObject({ status: "failed", lastError: "boom" })
  })

  it("tracks a paired relay over the previous success until its own Host job arrives", async () => {
    const db = getDb()
    await db.outboundQueue.put(job({ id: "old" }))
    await db.messages.put({
      id: "local",
      sessionId: "s1",
      role: "user",
      parts: [],
      createdAt: NOW + 1,
      metadata: { relayIdempotencyKey: "new", relayState: "pending" },
    })
    const { result } = renderHook(() => useLatestOutboundJob("telegram:a1:123", "s1"))
    await waitFor(() =>
      expect(result.current).toMatchObject({ id: "local", relayState: "pending" })
    )
    for (const relayState of ["failed", "discarded", "uncertain", "accepted"]) {
      await db.messages.update("local", {
        metadata: { relayIdempotencyKey: "new", relayState },
      })
      await waitFor(() => expect(result.current).toMatchObject({ id: "local", relayState }))
    }
    // The Host job can predate the phone's local clock. Correlate it by key.
    await db.outboundQueue.put(job({ id: "new", status: "sending", createdAt: NOW + 1 }))
    await waitFor(() => expect(result.current).toMatchObject({ id: "new", status: "sending" }))
  })

  it("keeps Host acceptance visible when the transcript syncs before the referenced job", async () => {
    const db = getDb()
    await db.outboundQueue.put(job({ id: "prior" }))
    await db.messages.put({
      id: "authoritative",
      sessionId: "s1",
      role: "user",
      parts: [],
      createdAt: NOW + 2,
      metadata: { outboundJobId: "host-id" },
    })
    const { result } = renderHook(() => useLatestOutboundJob("telegram:a1:123", "s1"))
    await waitFor(() =>
      expect(result.current).toMatchObject({ id: "authoritative", relayState: "accepted" })
    )
    await db.outboundQueue.put(job({ id: "host-id", status: "failed", createdAt: NOW + 1 }))
    await waitFor(() => expect(result.current).toMatchObject({ id: "host-id", status: "failed" }))
  })

  it("ignores other conversations", async () => {
    await getDb().outboundQueue.put(
      job({ id: "other", conversationKey: "telegram:a1:other", createdAt: NOW })
    )
    const { result } = renderHook(() => useLatestOutboundJob("telegram:a1:target"))
    await waitFor(() => {
      expect(result.current).toBeNull()
    })
  })

  it("re-runs reactively when the runner mutates the newest row", async () => {
    await getDb().outboundQueue.put(job({ id: "j1", createdAt: NOW, status: "pending" }))
    const { result } = renderHook(() => useLatestOutboundJob("telegram:a1:123"))
    await waitFor(() => {
      expect(result.current?.status).toBe("pending")
    })
    await getDb().outboundQueue.update("j1", { status: "sent", platformMessageId: "p1" })
    await waitFor(() => {
      expect(result.current?.status).toBe("sent")
    })
    await getDb().outboundQueue.put(job({ id: "j2", createdAt: NOW + 1, status: "deadlettered" }))
    await waitFor(() => {
      expect(result.current?.id).toBe("j2")
    })
  })

  it("returns null for an empty / undefined conversationKey", async () => {
    await getDb().outboundQueue.put(job({ id: "j1" }))
    const empty = renderHook(() => useLatestOutboundJob(""))
    const undef = renderHook(() => useLatestOutboundJob(undefined))
    await waitFor(() => {
      expect(empty.result.current).toBeNull()
      expect(undef.result.current).toBeNull()
    })
  })
})
