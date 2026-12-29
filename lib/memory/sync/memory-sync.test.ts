/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"

import type { Transport } from "@/lib/tauri/transport-types"
import type { Memory } from "@cognia/plugin-contract/types/memory/memory"
import { getDb } from "@/lib/db/schema"
import {
  createMemorySyncRowV1,
  type EncryptedMemorySyncRowV1,
} from "@/lib/sync/memory-content-protocol"

import { saveSettings } from "@/lib/db/settings"
import {
  applyCurrentMemories,
  ensurePairedMemoryDek,
  pruneMobileMemoryCache,
  readCurrentMemories,
  readMemoriesDelta,
  syncMemories,
} from "./memory-sync"

const mockPending = jest.fn(async (): Promise<unknown[]> => [])
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  listByStatus: () => mockPending(),
}))

function makeTransport(
  rows: EncryptedMemorySyncRowV1[],
  deleted_ids: string[] = [],
  next_since = 1
): Transport {
  return {
    call: jest.fn(async () => ({ rows, deleted_ids, next_since })) as unknown as Transport["call"],
    subscribe: jest.fn(() => () => {}) as unknown as Transport["subscribe"],
  }
}

describe("syncMemories", () => {
  beforeEach(async () => {
    await getDb().memories.clear()
  })

  it("calls sync_pull with table=memories + the given cursor", async () => {
    const tx = makeTransport([], [], 5)
    const out = await syncMemories(tx, { since: 42 })

    expect(tx.call).toHaveBeenCalledWith("sync_pull", {
      table: "memories",
      since: 42,
      content_protocol_version: 1,
    })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.result.nextSince).toBe(5)
  })

  it("persists memory upserts into Dexie", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ])
    const memory = (id: string): Memory => ({
      id,
      scope: "global",
      type: "semantic",
      text: `private ${id}`,
      tags: [],
      importance: 5,
      createdAt: 1,
      updatedAt: 2,
      lastAccessedAt: 2,
      accessCount: 0,
      version: 1,
      status: "active",
      pinned: false,
      provenance: "user",
      vectorDocId: `host-${id}`,
      vectorTextHash: `host-receipt-${id}`,
    })
    const rows = await Promise.all(
      ["m1", "m2"].map((id) =>
        createMemorySyncRowV1(memory(id), {
          profileId: "memory-shared",
          keyId: "dek-1",
          key,
        })
      )
    )
    await getDb().memories.put({
      ...memory("m1"),
      text: "older local text",
      vectorDocId: "local-doc",
      vectorTextHash: "local-receipt",
    })
    const loadDek = jest.fn(async () => key)
    const out = await syncMemories(makeTransport(rows), { since: 0 }, { loadDek })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.result.applied).toBe(2)
    // Per-(profileId, keyId) DEK cache avoids reloading the same key for every row.
    expect(loadDek).toHaveBeenCalledTimes(1)
    expect(await getDb().memories.get("m1")).toMatchObject({ text: "private m1" })
    for (const id of ["m1", "m2"]) {
      expect(await getDb().memories.get(id)).not.toHaveProperty("vectorTextHash")
      expect(await getDb().memories.get(id)).not.toHaveProperty("vectorDocId")
    }
  })

  it("isolates individual rows with a missing rotated DEK instead of aborting readable rows", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ])
    const base = (id: string): Memory => ({
      id,
      scope: "global",
      type: "semantic",
      text: `text ${id}`,
      tags: [],
      importance: 5,
      createdAt: 1,
      updatedAt: 2,
      lastAccessedAt: 2,
      accessCount: 0,
      version: 1,
      status: "active",
      pinned: false,
      provenance: "user",
    })
    const goodRow = await createMemorySyncRowV1(base("m-good"), {
      profileId: "memory-shared",
      keyId: "dek-known",
      key,
    })
    const missingRow = await createMemorySyncRowV1(base("m-missing"), {
      profileId: "memory-shared",
      keyId: "dek-rotated-away",
      key,
    })
    const out = await syncMemories(
      makeTransport([goodRow, missingRow]),
      { since: 0 },
      { loadDek: async (_profileId, keyId) => (keyId === "dek-known" ? key : null) }
    )
    expect(out.ok).toBe(true)
    expect(await getDb().memories.get("m-good")).toMatchObject({ text: "text m-good" })
    expect(await getDb().memories.get("m-missing")).toBeUndefined()
  })

  it("fails closed without the paired profile DEK", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ])
    const row = await createMemorySyncRowV1(
      {
        id: "m1",
        scope: "global",
        type: "semantic",
        text: "private",
        tags: [],
        importance: 5,
        createdAt: 1,
        updatedAt: 2,
        lastAccessedAt: 2,
        accessCount: 0,
        version: 1,
        status: "active",
        pinned: false,
        provenance: "user",
      },
      { profileId: "memory-shared", keyId: "dek-1", key }
    )
    const out = await syncMemories(
      makeTransport([row]),
      { since: 0 },
      { loadDek: async () => null }
    )
    expect(out).toMatchObject({ ok: false, failure: { reason: "schema" } })
    expect(await getDb().memories.count()).toBe(0)
  })
})

describe("ensurePairedMemoryDek", () => {
  it("imports a missing DEK from the authenticated companion RPC", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ])
    let imported = false
    const importPaired = jest.fn(async () => {
      imported = true
    })
    const store = {
      load: jest.fn(async () =>
        imported ? { profileId: "memory-shared", keyId: "dek-1", key } : null
      ),
      importPaired,
    }
    const raw = Uint8Array.from({ length: 32 }, (_, index) => index)
    const rawKey = btoa(String.fromCharCode(...raw))
    const transport = {
      call: jest.fn(async () => ({
        protocolVersion: 1,
        profileId: "memory-shared",
        keyId: "dek-1",
        rawKey,
      })) as unknown as Transport["call"],
      subscribe: jest.fn(() => () => {}) as unknown as Transport["subscribe"],
    }

    await expect(ensurePairedMemoryDek(transport, "memory-shared", "dek-1", store)).resolves.toBe(
      key
    )
    expect(transport.call).toHaveBeenCalledWith("retrieval_profile_dek_export", {
      profileId: "memory-shared",
      contentProtocolVersion: 1,
    })
    expect(importPaired).toHaveBeenCalledWith("memory-shared", "dek-1", expect.any(Uint8Array), {
      authenticated: true,
      protocolVersion: 1,
    })
  })

  it("rejects a mismatched pairing response", async () => {
    const store = { load: jest.fn(async () => null), importPaired: jest.fn() }
    const transport = {
      call: jest.fn(async () => ({
        protocolVersion: 1,
        profileId: "other",
        keyId: "dek-1",
        rawKey: btoa("x".repeat(32)),
      })) as unknown as Transport["call"],
      subscribe: jest.fn(() => () => {}) as unknown as Transport["subscribe"],
    }

    await expect(
      ensurePairedMemoryDek(transport, "memory-shared", "dek-1", store)
    ).rejects.toMatchObject({ code: "upgrade_required" })
    expect(store.importPaired).not.toHaveBeenCalled()
  })
})

describe("pruneMobileMemoryCache", () => {
  it("keeps a hard bound while preferring pinned and recently hit memories", async () => {
    const row = (id: string, pinned: boolean, lastAccessedAt: number): Memory => ({
      id,
      scope: "global",
      type: "semantic",
      text: id,
      tags: [],
      importance: 5,
      createdAt: 1,
      updatedAt: 1,
      lastAccessedAt,
      accessCount: 0,
      version: 1,
      status: "active",
      pinned,
      provenance: "user",
    })
    await getDb().memories.bulkPut([
      row("old", false, 1),
      row("recent", false, 10),
      row("pinned", true, 0),
    ])

    await expect(pruneMobileMemoryCache(2)).resolves.toBe(1)
    expect((await getDb().memories.toArray()).map(({ id }) => id).sort()).toEqual([
      "pinned",
      "recent",
    ])
  })
})

it("does not import a paired DEK returned after cancellation", async () => {
  let current = true
  const store = { load: jest.fn(async () => null), importPaired: jest.fn() }
  const transport = makeTransport([])
  ;(transport.call as jest.Mock).mockImplementation(async () => {
    current = false
    return { protocolVersion: 1, profileId: "p", keyId: "k", rawKey: "YWJj" }
  })
  await expect(
    ensurePairedMemoryDek(transport, "p", "k", store as never, () => {
      if (!current) throw new Error("cancelled")
    })
  ).rejects.toThrow("cancelled")
  expect(store.importPaired).not.toHaveBeenCalled()
})

describe("memory cache pruning without loading payloads", () => {
  const row = (id: string, patch: Partial<Memory> = {}): Memory => ({
    id,
    scope: "global",
    type: "semantic",
    text: `private ${id}`,
    tags: [],
    importance: 5,
    createdAt: 1,
    updatedAt: 1,
    lastAccessedAt: 1,
    accessCount: 0,
    version: 1,
    status: "active",
    pinned: false,
    provenance: "user",
    ...patch,
  })

  beforeEach(async () => {
    await getDb().memories.clear()
  })

  it.each([0, 1, 2])(
    "does not load or delete payloads for %i rows within the limit",
    async (size) => {
      const table = getDb().memories
      await table.bulkPut(Array.from({ length: size }, (_, index) => row(String(index))))
      const read = jest.spyOn(table, "toArray")
      const remove = jest.spyOn(table, "bulkDelete")
      try {
        await expect(pruneMobileMemoryCache(2)).resolves.toBe(0)
        expect(read).not.toHaveBeenCalled()
        expect(remove).not.toHaveBeenCalled()
        expect(await table.count()).toBe(size)
      } finally {
        read.mockRestore()
        remove.mockRestore()
      }
    }
  )

  it("retains pinned, accessed, updated, and identifier ordering on overflow", async () => {
    const table = getDb().memories
    await table.bulkPut([
      row("pin", { pinned: true, lastAccessedAt: 0 }),
      row("recent", { lastAccessedAt: 20 }),
      row("b", { lastAccessedAt: 10, updatedAt: 2 }),
      row("a", { lastAccessedAt: 10, updatedAt: 2 }),
      row("older-update", { lastAccessedAt: 10, updatedAt: 1 }),
    ])
    await expect(pruneMobileMemoryCache(3)).resolves.toBe(2)
    expect((await table.toArray()).map(({ id }) => id).sort()).toEqual(["a", "pin", "recent"])
  })

  it("propagates a rejected count without reading or deleting payloads", async () => {
    const table = getDb().memories
    const count = jest.spyOn(table, "count").mockRejectedValue(new Error("count unavailable"))
    const read = jest.spyOn(table, "toArray")
    const remove = jest.spyOn(table, "bulkDelete")
    try {
      await expect(pruneMobileMemoryCache(2)).rejects.toThrow("count unavailable")
      expect(read).not.toHaveBeenCalled()
      expect(remove).not.toHaveBeenCalled()
    } finally {
      count.mockRestore()
      read.mockRestore()
      remove.mockRestore()
    }
  })
})

function storedMemory(id: string, fields: Partial<Memory> = {}): Memory {
  return {
    id,
    scope: "global",
    type: "semantic",
    text: `fact ${id}`,
    tags: [],
    importance: 5,
    createdAt: 1,
    updatedAt: 1,
    lastAccessedAt: 1,
    accessCount: 0,
    version: 1,
    status: "active",
    pinned: false,
    provenance: "user",
    ...fields,
  }
}

const newKey = () =>
  crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
const queuedCommand = (command: unknown) => ({ command: "memory_mutate", payload: { command } })

describe("what a paired device may see changes without any memory changing", () => {
  let key: CryptoKey
  const memorySettings = (memory: Record<string, unknown>) =>
    saveSettings({ memory: { enabled: true, temporary: false, ...memory } } as never, {
      mirrorToHost: false,
    })
  const pull = async (since: number, cursor?: string, limit?: number) => {
    const delta = await readMemoriesDelta(since, {
      cursor,
      pairedReader: "owner",
      callerDeviceId: "phone",
      deps: {
        getMemoryDek: async () => ({ profileId: "memory-shared", keyId: "dek", key }),
        ...(limit ? { memoryColdStartLimit: limit } : {}),
      },
    })
    return { ...delta, ids: delta.rows.map((row) => (row as { id: string }).id).sort() }
  }

  beforeEach(async () => {
    key = await newKey()
    await getDb().memories.clear()
    await getDb().syncTombstones.clear()
    await memorySettings({ principalGrants: {} })
  })
  afterAll(() => memorySettings({ principalGrants: {} }))

  it("clears the mirror for a temporary mode and fills it again when the mode ends", async () => {
    await getDb().memories.bulkPut([storedMemory("a"), storedMemory("b", { updatedAt: 2 })])
    const first = await pull(0)
    expect(first.ids).toEqual(["a", "b"])

    await memorySettings({ temporary: true })
    const hidden = await pull(first.next_since, first.next_cursor)
    expect(hidden).toMatchObject({ rows: [], deleted_ids: ["a", "b"] })
    // The mirror is already empty: nothing to purge again.
    expect(await pull(hidden.next_since, hidden.next_cursor)).toMatchObject({ deleted_ids: [] })

    await memorySettings({})
    const back = await pull(hidden.next_since, hidden.next_cursor)
    expect(back.ids).toEqual(["a", "b"])
    expect(back.deleted_ids).toEqual([])
    // And then it is a plain delta again.
    expect(await pull(back.next_since, back.next_cursor)).toMatchObject({ rows: [] })
  })

  it("adds and removes what a changed grant opens and closes, however old the rows", async () => {
    await getDb().memories.bulkPut([
      storedMemory("p1", { scope: "workspace", projectId: "one" }),
      storedMemory("p2", { scope: "workspace", projectId: "two" }),
    ])
    const grant = (projects: string[]) =>
      memorySettings({ principalGrants: { "companion:phone": { projects } } })
    await grant(["one"])
    const first = await pull(0)
    expect(first.ids).toEqual(["p1"])
    await grant(["two"])
    const swapped = await pull(first.next_since, first.next_cursor)
    expect(swapped.ids).toEqual(["p2"])
    expect(swapped.deleted_ids).toEqual(["p1"])
  })

  it("sends the newest rows again to a client that cannot say what it holds", async () => {
    await getDb().memories.bulkPut([
      storedMemory("old"),
      storedMemory("changed", { updatedAt: 5 }),
      storedMemory("newest", { updatedAt: 9 }),
    ])
    expect((await pull(8, undefined, 2)).ids).toEqual(["changed", "newest"])
    // Every change since its last pull comes too, past the size of the window.
    expect((await pull(4, undefined, 1)).ids).toEqual(["changed", "newest"])
  })
})

describe("correcting a refused edit", () => {
  let key: CryptoKey
  const read = (ids: string[]) =>
    readCurrentMemories(ids, {
      pairedReader: "owner",
      callerDeviceId: "phone",
      deps: { getMemoryDek: async () => ({ profileId: "memory-shared", keyId: "dek", key }) },
    })
  const apply = (current: unknown) => applyCurrentMemories(current, async () => key)

  beforeEach(async () => {
    key = await newKey()
    mockPending.mockResolvedValue([])
    await getDb().memories.clear()
    await saveSettings({ memory: { enabled: true, principalGrants: {} } } as never, {
      mirrorToHost: false,
    })
  })

  it("brings back a row older than the newest 500, which pulling again would not", async () => {
    await getDb().memories.bulkPut(
      Array.from({ length: 501 }, (_, i) => storedMemory(`m${i}`, { updatedAt: i + 1 }))
    )
    const current = await read(["m0"])
    await getDb().memories.update("m0", { text: "optimistic" })
    expect(await apply(current)).toBe(true)
    expect((await getDb().memories.get("m0"))?.text).toBe("fact m0")
  })

  it("drops a row the host deleted or no longer shows, without saying which", async () => {
    await getDb().memories.put(storedMemory("secret", { scope: "workspace", projectId: "other" }))
    await saveSettings(
      {
        memory: { enabled: true, principalGrants: { "companion:phone": { projects: [] } } },
      } as never,
      { mirrorToHost: false }
    )
    const current = await read(["secret", "deleted"])
    expect(current).toEqual({ rows: [], gone: ["secret", "deleted"] })
    await getDb().memories.put(storedMemory("deleted", { text: "optimistic" }))
    expect(await apply(current)).toBe(true)
    expect(await getDb().memories.count()).toBe(0)
  })

  it("keeps the edits the host has not answered yet", async () => {
    await getDb().memories.put(storedMemory("a"))
    const current = await read(["a"])
    await getDb().memories.update("a", { text: "refused", pinned: true, version: 2 })
    mockPending.mockResolvedValue([
      queuedCommand({ kind: "pin", id: "a", pinned: true }),
      // Made on top of the refused text, so the host will refuse it as well.
      queuedCommand({ kind: "update", id: "a", expectedVersion: 2, patch: { text: "on top" } }),
      queuedCommand({ kind: "pin", id: "elsewhere", pinned: true }),
    ])
    expect(await apply(current)).toBe(true)
    expect(await getDb().memories.get("a")).toMatchObject({
      text: "fact a",
      pinned: true,
      version: 1,
    })
  })

  it("reports that it could not, for an answer without rows or a key it does not have", async () => {
    expect(await apply(undefined)).toBe(false)
    expect(await apply({ rows: [], gone: [] })).toBe(false)
    await getDb().memories.put(storedMemory("a"))
    expect(await applyCurrentMemories(await read(["a"]), async () => null)).toBe(false)
  })
})

it("does not let a pull hide an edit that is still queued", async () => {
  const key = await newKey()
  await getDb().memories.clear()
  mockPending.mockResolvedValue([
    queuedCommand({ kind: "update", id: "a", expectedVersion: 1, patch: { text: "queued" } }),
  ])
  const row = await createMemorySyncRowV1(storedMemory("a"), {
    profileId: "memory-shared",
    keyId: "dek",
    key,
  })
  await syncMemories(makeTransport([row]), { since: 0 }, { loadDek: async () => key })
  expect(await getDb().memories.get("a")).toMatchObject({ text: "queued", version: 2 })
})
