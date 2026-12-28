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

import {
  applyConversationOverrideMutation,
  type ConversationOverrideMutation,
} from "@/lib/connectors/inbox-writes/override-mutation"
import { mutateOverrideRemotely } from "@/lib/connectors/inbox-writes/remote"
import { deleteByConversationKey } from "@/lib/db/conversation-overrides"
import { markSent } from "@/lib/db/mobile-outbound-queue"
import { readTableDelta } from "@/lib/sync/delta"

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

/**
 * Both sides of a pairing on one test database: `onHost` swaps the Host's
 * rows and tombstones in for the client's, and what crosses is what the Host's
 * own reader answers.
 */
describe("a paired client and its Host", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  const KEY = "telegram:tg-1:555"
  const manual: ConversationOverrideMutation = {
    kind: "patch",
    conversationKey: KEY,
    sessionId: "s1",
    patch: { mode: "manual" },
  }

  type Side = { rows: ConversationOverrideRow[]; tombstones: unknown[] }
  let hostSide: Side
  let since: number
  let offline: boolean

  const load = async (): Promise<Side> => ({
    rows: await getDb().conversationOverrides.toArray(),
    tombstones: await getDb().syncTombstones.toArray(),
  })
  const swap = async (side: Side) => {
    await getDb().conversationOverrides.clear()
    await getDb().syncTombstones.clear()
    await getDb().conversationOverrides.bulkAdd(side.rows)
    await getDb().syncTombstones.bulkAdd(side.tombstones as never[])
  }
  async function onHost<T>(work: () => Promise<T>): Promise<T> {
    const client = await load()
    await swap(hostSide)
    try {
      return await work()
    } finally {
      hostSide = await load()
      await swap(client)
    }
  }
  const pull = async (from = since) => {
    const outcome = await syncConversationOverrides(
      {
        call: async (_command: string, args: { since: number }) => {
          if (offline) throw new Error("network down")
          return onHost(() =>
            readTableDelta<ConversationOverrideRow>("conversationOverrides", args.since, {
              read: (db) => db.conversationOverrides.where("updatedAt").above(args.since).toArray(),
            })
          )
        },
      } as never,
      { since: from }
    )
    if (outcome.ok) since = outcome.result.nextSince
    return outcome
  }
  const clientRows = () => getDb().conversationOverrides.toArray()
  const expectBothSidesEqual = async () => {
    const mirrored = (await clientRows()).map((mirrored) => {
      const { syncedFromHostAt: _stamp, ...own } = mirrored as ConversationOverrideRow & {
        syncedFromHostAt?: number
      }
      return own
    })
    expect(mirrored).toEqual(hostSide.rows)
  }
  /** The relay reaches the Host and is acknowledged. */
  const deliver = async (queueId: string, mutation: ConversationOverrideMutation) => {
    const applied = await onHost(() => applyConversationOverrideMutation(mutation))
    await markSent(queueId)
    return applied
  }

  beforeEach(async () => {
    __resetPendingOverridesForTests()
    await restoreDb()
    setActiveRuntimeTargetContext("acct-test", "mobile-companion")
    hostSide = { rows: [], tombstones: [] }
    since = 0
    offline = false
  })

  it.each([
    ["no earlier settings", false],
    ["settings from before", true],
  ])("a first change over %s ends as one row, the Host's", async (_name, prior) => {
    if (prior) {
      await onHost(() =>
        applyConversationOverrideMutation({
          kind: "patch",
          conversationKey: KEY,
          sessionId: "s1",
          patch: { mode: "auto", muted: true },
        })
      )
      await pull()
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    const queued = await mutateOverrideRemotely(manual)
    const optimistic = (await clientRows())[0]!

    // Offline the change stays on screen, and one that has not been
    // acknowledged is not overwritten by a pull that comes first.
    offline = true
    expect((await pull()).ok).toBe(false)
    offline = false
    const applied = (await onHost(() => applyConversationOverrideMutation(manual)))!
    expect(applied.id === optimistic.id).toBe(prior)
    expect(await pull()).toMatchObject({ ok: true, result: { held: true } })
    expect(await clientRows()).toEqual([optimistic])

    await markSent(queued.id)
    expect((await pull()).ok).toBe(true)
    await expectBothSidesEqual()
    expect(await clientRows()).toEqual([
      expect.objectContaining({
        id: applied.id,
        mode: "manual",
        ...(prior ? { muted: true } : {}),
      }),
    ])
    // Again from where it stands, and once more from the beginning.
    expect((await pull()).ok).toBe(true)
    expect((await pull(0)).ok).toBe(true)
    await expectBothSidesEqual()
  })

  it("follows the Host when it deleted the settings and made them anew", async () => {
    await onHost(() => applyConversationOverrideMutation(manual))
    await pull()
    await onHost(async () => {
      await deleteByConversationKey(KEY)
      await new Promise((resolve) => setTimeout(resolve, 3))
      await applyConversationOverrideMutation({ ...manual, patch: { mode: "draft" } })
    })
    expect((await pull()).ok).toBe(true)
    await expectBothSidesEqual()
    expect(await clientRows()).toEqual([expect.objectContaining({ mode: "draft" })])
  })

  it("drops its own first row when the Host's was deleted before a pull saw it", async () => {
    const queued = await mutateOverrideRemotely(manual)
    await deliver(queued.id, manual)
    await onHost(() => deleteByConversationKey(KEY))
    expect((await pull()).ok).toBe(true)
    expect(hostSide.rows).toEqual([])
    expect(await clientRows()).toEqual([])
  })

  it("keeps a change made after the deletion while it is still being relayed", async () => {
    await onHost(() => applyConversationOverrideMutation(manual))
    await pull()
    const remove: ConversationOverrideMutation = { kind: "delete", conversationKey: KEY }
    const removal = await mutateOverrideRemotely(remove)
    const queued = await mutateOverrideRemotely(manual)
    await deliver(removal.id, remove)

    expect((await pull()).ok).toBe(true)
    expect(await clientRows()).toEqual([expect.objectContaining({ mode: "manual" })])

    await new Promise((resolve) => setTimeout(resolve, 3))
    await deliver(queued.id, manual)
    expect((await pull()).ok).toBe(true)
    await expectBothSidesEqual()
    expect(await clientRows()).toHaveLength(1)
  })

  it("evicts a mirrored row the Host no longer has when the mirror is rebuilt", async () => {
    await onHost(() => applyConversationOverrideMutation(manual))
    await pull()
    hostSide = { rows: [], tombstones: [] }
    const outcome = await syncConversationOverrides(
      { call: async () => ({ rows: [], deleted_ids: [], next_since: since }) } as never,
      { since: 0, rebuild: new Set() }
    )
    expect(outcome.ok).toBe(true)
    expect(await clientRows()).toEqual([])
  })
})
