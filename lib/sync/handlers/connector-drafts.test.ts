/**
 * @jest-environment jsdom
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import Dexie from "dexie"

import type { Transport } from "@/lib/tauri/transport-types"
import type { ConnectorDraftRow } from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"

import { applyConnectorDraftRows, syncConnectorDrafts } from "./connector-drafts"

function makeTransport(rows: ConnectorDraftRow[] = []): Transport {
  return {
    call: jest.fn(async () => ({
      rows,
      deleted_ids: [],
      next_since: 21,
    })) as unknown as Transport["call"],
    subscribe: jest.fn(() => () => {}) as unknown as Transport["subscribe"],
  }
}

function draft(id: string, over: Partial<ConnectorDraftRow> = {}): ConnectorDraftRow {
  return {
    id,
    conversationKey: "telegram:a:1",
    sessionId: "s1",
    segments: [{ type: "text", text: "hi" }],
    status: "pending",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

describe("syncConnectorDrafts", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  it("pulls connectorDrafts and mirrors full rows (segments included)", async () => {
    const tx = makeTransport([draft("d1")])
    const out = await syncConnectorDrafts(tx, { since: 0 })
    expect(tx.call).toHaveBeenCalledWith("sync_pull", {
      table: "connectorDrafts",
      since: 0,
      content_protocol_version: 1,
    })
    expect(out.ok).toBe(true)
    expect(await getDb().connectorDrafts.get("d1")).toMatchObject({
      status: "pending",
      segments: [{ type: "text", text: "hi" }],
    })
  })

  it.each(["approved", "rejected"] as const)(
    "restores the Host's pending draft over an untracked local %s, however recent (F04)",
    async (status) => {
      // A decision no relay tracks (an optimistic flip from before relay
      // tracking) has nothing that will ever deliver it to the Host.
      await getDb().connectorDrafts.put(draft("d2", { status, updatedAt: 10 }))
      await applyConnectorDraftRows([draft("d2", { status: "pending", updatedAt: 5 })])
      expect((await getDb().connectorDrafts.get("d2"))?.status).toBe("pending")
    }
  )

  it("keeps a local expiry while the pulled row's own TTL has elapsed", async () => {
    const expiresAt = Date.now() - 1_000
    await getDb().connectorDrafts.put(
      draft("d-exp", { status: "expired", expiresAt, updatedAt: 9 })
    )
    await applyConnectorDraftRows([draft("d-exp", { status: "pending", expiresAt, updatedAt: 5 })])
    expect((await getDb().connectorDrafts.get("d-exp"))?.status).toBe("expired")
  })

  it("lets the Host's pending row replace a local expiry its TTL does not support", async () => {
    await getDb().connectorDrafts.put(
      draft("d-live", { status: "expired", expiresAt: Date.now() - 1_000, updatedAt: 9 })
    )
    const hostRow = draft("d-live", { status: "pending", expiresAt: Date.now() + 60_000 })
    await applyConnectorDraftRows([hostRow])
    expect((await getDb().connectorDrafts.get("d-live"))?.status).toBe("pending")
  })

  it("restores the Host's pending draft when the optimistic relay deadlettered or was withdrawn, while keeping accepted relays (F04)", async () => {
    const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
      await import("@/lib/runtime/runtime-target-context")
    const { approveDraftRemotely } = await import("@/lib/connectors/inbox-writes/remote")
    const { markSent, withdrawQueuedAction } = await import("@/lib/db/mobile-outbound-queue")
    setActiveRuntimeTargetContext("acct-f04", "host-f04")
    try {
      // 1. Deadlettered queue row: Host pending row restores pending work.
      const hostDead = draft("d-dead", { status: "pending", createdAt: 1, updatedAt: 1 })
      await getDb().connectorDrafts.put(hostDead)
      const qDead = await approveDraftRemotely(hostDead.id, undefined)
      await getDb().mobileOutboundQueue.update(qDead.id, {
        status: "deadlettered",
        attempts: 5,
        lastError: "permission denied",
      })
      await applyConnectorDraftRows([hostDead])
      expect((await getDb().connectorDrafts.get(hostDead.id))?.status).toBe("pending")

      // 2. Confirmed unsent withdraw: restores pending and survives Host sync.
      const hostWithdrawn = draft("d-withdrawn", { status: "pending", createdAt: 1, updatedAt: 1 })
      await getDb().connectorDrafts.put(hostWithdrawn)
      const qWithdrawn = await approveDraftRemotely(hostWithdrawn.id, undefined)
      expect(await withdrawQueuedAction(qWithdrawn.id)).toBe("withdrawn")
      await applyConnectorDraftRows([hostWithdrawn])
      expect((await getDb().connectorDrafts.get(hostWithdrawn.id))?.status).toBe("pending")

      // 3. Accepted (`markSent`) relay: stale pre-RPC pending pull must NOT regress it.
      const hostAccepted = draft("d-accepted", { status: "pending", createdAt: 1, updatedAt: 1 })
      await getDb().connectorDrafts.put(hostAccepted)
      const qAccepted = await approveDraftRemotely(hostAccepted.id, undefined)
      await markSent(qAccepted.id)
      await getDb().mobileOutboundQueue.delete(qAccepted.id) // even after 24h vacuum
      await applyConnectorDraftRows([hostAccepted])
      expect((await getDb().connectorDrafts.get(hostAccepted.id))?.status).toBe("approved")
    } finally {
      clearActiveRuntimeTargetContext()
    }
  })

  it("lets a newer host row replace the optimistic status", async () => {
    await getDb().connectorDrafts.put(draft("d3", { status: "approved", updatedAt: 10 }))
    await applyConnectorDraftRows([draft("d3", { status: "expired", updatedAt: 11 })])
    expect((await getDb().connectorDrafts.get("d3"))?.status).toBe("expired")
    // A newer *pending* from the host also wins (host re-opened the draft).
    await applyConnectorDraftRows([draft("d3", { status: "pending", updatedAt: 12 })])
    expect((await getDb().connectorDrafts.get("d3"))?.status).toBe("pending")
  })

  it("applies deletions", async () => {
    await getDb().connectorDrafts.put(draft("d4"))
    const tx: Transport = {
      call: jest.fn(async () => ({
        rows: [],
        deleted_ids: ["d4"],
        next_since: 3,
      })) as unknown as Transport["call"],
      subscribe: jest.fn(() => () => {}) as unknown as Transport["subscribe"],
    }
    await syncConnectorDrafts(tx, { since: 0 })
    expect(await getDb().connectorDrafts.get("d4")).toBeUndefined()
  })

  it("merges inside a single rw transaction so local decisions are not clobbered (F14)", async () => {
    await getDb().connectorDrafts.put(draft("d5", { status: "pending", updatedAt: 1 }))
    const applyPromise = applyConnectorDraftRows([draft("d5", { status: "pending", updatedAt: 5 })])
    // A thin client's rejection is always relay-tracked (`rejectDraftRemotely`);
    // this one the Host has already accepted.
    const localReject = getDb().connectorDrafts.put(
      draft("d5", {
        status: "rejected",
        updatedAt: 10,
        relayDecision: {
          queueId: "q-d5",
          action: "reject",
          state: "accepted",
          previousUpdatedAt: 1,
        },
      })
    )
    await Promise.all([applyPromise, localReject])
    // Whichever transaction ran second saw the other's committed state: if localReject
    // ran first, applyConnectorDraftRows kept `rejected` (10 >= 5); if apply ran first,
    // localReject wrote `rejected` after it.
    expect((await getDb().connectorDrafts.get("d5"))?.status).toBe("rejected")
  })
})

it("rejects cancellation after asynchronous merge preparation", async () => {
  const table = getDb().connectorDrafts
  let current = true
  const read = jest.spyOn(table, "bulkGet").mockImplementation(() =>
    Dexie.Promise.resolve().then(() => {
      current = false
      return []
    })
  )
  const write = jest.spyOn(table, "bulkPut")
  const assertCurrent = () => {
    if (!current) throw new Error("scope cancelled")
  }
  try {
    expect(
      (await syncConnectorDrafts(makeTransport([draft("cancelled")]), { since: 0, assertCurrent }))
        .ok
    ).toBe(false)
    expect(read).toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  } finally {
    read.mockRestore()
    write.mockRestore()
  }
})
