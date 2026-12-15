/**
 * @jest-environment jsdom
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

import type { Transport } from "@/lib/tauri/transport-types"
import type { ConversationOverrideRow } from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"
import {
  __resetPendingOverridesForTests,
  markPendingOverrideMutation,
} from "@/lib/connectors/inbox-writes/pending-overrides"
import { setActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import { enqueue } from "@/lib/db/mobile-outbound-queue"

import { applyConversationOverrideRows, syncConversationOverrides } from "./conversation-overrides"

function makeTransport(rows: ConversationOverrideRow[] = []): Transport {
  return {
    call: jest.fn(async () => ({
      rows,
      deleted_ids: [],
      next_since: 21,
    })) as unknown as Transport["call"],
    subscribe: jest.fn(() => () => {}) as unknown as Transport["subscribe"],
  }
}

function row(
  conversationKey: string,
  over: Partial<ConversationOverrideRow> = {}
): ConversationOverrideRow {
  return {
    id: `cov-${conversationKey}`,
    conversationKey,
    sessionId: "s1",
    createdAt: 1,
    updatedAt: 2,
    ...over,
  }
}

describe("syncConversationOverrides", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    __resetPendingOverridesForTests()
    await restoreDb()
    setActiveRuntimeTargetContext("acct-test", "mobile-companion")
  })

  it("calls sync_pull with table=conversationOverrides", async () => {
    const tx = makeTransport()
    const out = await syncConversationOverrides(tx, { since: 0 })

    expect(tx.call).toHaveBeenCalledWith("sync_pull", {
      table: "conversationOverrides",
      since: 0,
      content_protocol_version: 1,
    })
    expect(out.ok).toBe(true)
  })

  it("applies pulled rows to Dexie", async () => {
    const tx = makeTransport([row("telegram:a:1", { mode: "auto" })])
    const out = await syncConversationOverrides(tx, { since: 0 })
    expect(out.ok).toBe(true)
    const stored = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("telegram:a:1")
      .first()
    expect(stored?.mode).toBe("auto")
  })

  it("skips rows whose conversation has an in-flight relayed mutation (memory marker)", async () => {
    await getDb().conversationOverrides.put(row("telegram:a:1", { mode: "manual", updatedAt: 5 }))
    const release = markPendingOverrideMutation("telegram:a:1")
    await applyConversationOverrideRows([
      row("telegram:a:1", { mode: "auto" }),
      row("telegram:a:2", { mode: "draft" }),
    ])
    const kept = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("telegram:a:1")
      .first()
    expect(kept?.mode).toBe("manual")
    const other = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("telegram:a:2")
      .first()
    expect(other?.mode).toBe("draft")
    release()
    // Marker released → the next pull lands the host's row.
    await applyConversationOverrideRows([row("telegram:a:1", { mode: "auto" })])
    const replaced = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("telegram:a:1")
      .first()
    expect(replaced?.mode).toBe("auto")
  })

  it("skips rows whose conversation has an unfinished conversation_overrides_update queue row", async () => {
    await getDb().conversationOverrides.put(row("telegram:a:9", { pinned: true, updatedAt: 5 }))
    await enqueue({
      command: "conversation_overrides_update",
      payload: { mutation: { kind: "setPinned", conversationKey: "telegram:a:9", pinned: true } },
    })
    await applyConversationOverrideRows([row("telegram:a:9", { pinned: false })])
    const kept = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("telegram:a:9")
      .first()
    expect(kept?.pinned).toBe(true)
  })

  it("holds the sync cursor below deferred rows so authoritative routing lands once the relay ACK settles (F14)", async () => {
    const { mutateOverrideRemotely } = await import("@/lib/connectors/inbox-writes/remote")
    const { applyConversationOverrideMutation } =
      await import("@/lib/connectors/inbox-writes/override-mutation")
    const { markSent } = await import("@/lib/db/mobile-outbound-queue")
    const { upsertByConversationKey, readForResolution } =
      await import("@/lib/db/conversation-overrides")

    const KEY = "telegram:a:f14"
    await upsertByConversationKey({ conversationKey: KEY, sessionId: "s1" })
    const mutation = {
      kind: "setAssignee" as const,
      conversationKey: KEY,
      sessionId: "s1",
      assignee: { kind: "character" as const, id: "char-target" },
    }
    const queued = await mutateOverrideRemotely(mutation)
    const optimistic = (await readForResolution(KEY))!
    expect(optimistic.characterId).toBeUndefined()

    const authoritative = (await applyConversationOverrideMutation(mutation))!
    expect(authoritative.characterId).toBe("char-target")
    expect(authoritative.routingSource).toBe("assignment")
    await getDb().conversationOverrides.put(optimistic)

    const call = jest.fn(async (_command: string, args: { since: number }) => ({
      rows: args.since < authoritative.updatedAt ? [authoritative] : [],
      deleted_ids: [],
      next_since: authoritative.updatedAt,
    }))
    const tx: Transport = {
      call: call as unknown as Transport["call"],
      subscribe: jest.fn(() => () => {}) as unknown as Transport["subscribe"],
    }

    const first = await syncConversationOverrides(tx, { since: 0 })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error("first sync failed")
    expect(first.result.nextSince).toBeLessThan(authoritative.updatedAt)
    expect((await readForResolution(KEY))?.characterId).toBeUndefined()

    await markSent(queued.id)
    const second = await syncConversationOverrides(tx, { since: first.result.nextSince })
    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error("second sync failed")
    expect(second.result.applied).toBe(1)
    expect(await readForResolution(KEY)).toMatchObject({
      characterId: "char-target",
      routingSource: "assignment",
    })
  })
})

it("checks cancellation after reading pending override mutations", async () => {
  const write = jest.spyOn(getDb().conversationOverrides, "bulkPut")
  try {
    await expect(
      applyConversationOverrideRows([row("cancelled")], () => {
        throw new Error("cancelled")
      })
    ).rejects.toThrow("cancelled")
    expect(write).not.toHaveBeenCalled()
  } finally {
    write.mockRestore()
  }
})
