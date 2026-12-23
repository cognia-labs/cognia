/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import type { Transport } from "@/lib/tauri/transport-types"
import { syncMessages } from "./messages"

it("preserves portable marks and cannot erase known marks with an older paired row", async () => {
  const db = getDb()
  const personalMarks = [{ person: { kind: "local-person" }, source: "google-docs", markedAt: 10 }]
  const row = {
    id: "paired-marked",
    sessionId: "paired-session",
    role: "assistant" as const,
    parts: [],
    createdAt: 1,
  }
  const call = jest
    .fn()
    .mockResolvedValueOnce({
      rows: [{ ...row, metadata: { personalMarks, personalMarkVersion: 1 } }],
      deleted_ids: [],
      next_since: 1,
    })
    .mockResolvedValueOnce({ rows: [row], deleted_ids: [], next_since: 2 })
  const transport = { call, subscribe: () => () => {} } as Transport
  try {
    expect((await syncMessages(transport, { since: 0 })).ok).toBe(true)
    expect((await db.messages.get(row.id))?.metadata).toEqual({
      personalMarks,
      personalMarkVersion: 1,
    })
    expect((await syncMessages(transport, { since: 1 })).ok).toBe(true)
    expect((await db.messages.get(row.id))?.metadata).toEqual({
      personalMarks,
      personalMarkVersion: 1,
    })
  } finally {
    await db.messages.delete(row.id)
  }
})

it.each([undefined, { note: "legacy" }])(
  "cannot promote an existing paired legacy row (%j)",
  async (metadata) => {
    const db = getDb()
    const row = {
      id: "paired-legacy-version",
      sessionId: "paired-session",
      role: "assistant" as const,
      parts: [],
      createdAt: 1,
    }
    await db.messages.put({ ...row, metadata })
    const call = jest.fn().mockResolvedValue({
      rows: [{ ...row, metadata: { personalMarkVersion: 1 } }],
      deleted_ids: [],
      next_since: 1,
    })
    try {
      expect(
        (await syncMessages({ call, subscribe: () => () => {} } as Transport, { since: 0 })).ok
      ).toBe(true)
      expect((await db.messages.get(row.id))?.metadata ?? {}).not.toHaveProperty(
        "personalMarkVersion"
      )
    } finally {
      await db.messages.delete(row.id)
    }
  }
)

it("hands synced additions and tombstones to the search index once committed (A09)", async () => {
  const { drainSearchIndex, __resetSearchIndexerForTesting } =
    await import("@/lib/chat/search/indexer")
  const db = getDb()
  __resetSearchIndexerForTesting()
  const text = (id: string, words: string) => ({
    id,
    sessionId: "paired-index",
    role: "user" as const,
    parts: [{ type: "text", text: words }],
    createdAt: 10,
  })
  const gone = [text("gone-1", "kestrel gone one"), text("gone-2", "kestrel gone two")]
  await db.messages.bulkPut(gone as never)
  await db.chatSearchText.bulkPut(
    gone.map((m) => ({
      messageId: m.id,
      sessionId: m.sessionId,
      projectId: "",
      role: m.role,
      createdAt: m.createdAt,
      text: m.parts[0]!.text,
    }))
  )
  const call = jest.fn().mockResolvedValue({
    rows: [text("new-1", "kestrel arrived one"), text("new-2", "kestrel arrived two")],
    deleted_ids: gone.map((m) => m.id),
    next_since: 11,
  })
  try {
    expect(
      (await syncMessages({ call, subscribe: () => () => {} } as Transport, { since: 10 })).ok
    ).toBe(true)
    await drainSearchIndex(undefined, { backfill: false })
    const indexed = await db.chatSearchText.where("sessionId").equals("paired-index").toArray()
    expect(indexed.map((row) => row.messageId).sort()).toEqual(["new-1", "new-2"])
  } finally {
    await db.messages.where("sessionId").equals("paired-index").delete()
    await db.chatSearchText.where("sessionId").equals("paired-index").delete()
    __resetSearchIndexerForTesting()
  }
})

it("leaves nothing searchable of a deleted message when the process ends right after (S03)", async () => {
  const { __resetSearchIndexerForTesting } = await import("@/lib/chat/search/indexer")
  const { reprojectMessages } = await import("@/lib/db/chat-search-text")
  const db = getDb()
  await db.messages.put({
    id: "crash-1",
    sessionId: "paired-crash",
    role: "user",
    parts: [{ type: "text", text: "kestrel" }],
    createdAt: 10,
    metadata: { mentions: [{ kind: "entity", id: "issue:1", label: "One" }] },
  } as never)
  await reprojectMessages(["crash-1"])
  expect(await db.chatSearchText.get("crash-1")).toBeDefined()
  expect(await db.mentionLinks.where("messageId").equals("crash-1").count()).toBe(1)
  const call = jest.fn().mockResolvedValue({ rows: [], deleted_ids: ["crash-1"], next_since: 11 })
  try {
    expect(
      (await syncMessages({ call, subscribe: () => () => {} } as Transport, { since: 10 })).ok
    ).toBe(true)
    // The in-memory queue dies with the process; the cursor is already past the deletion.
    __resetSearchIndexerForTesting()
    expect(await db.messages.get("crash-1")).toBeUndefined()
    expect(await db.chatSearchText.get("crash-1")).toBeUndefined()
    expect(await db.mentionLinks.where("messageId").equals("crash-1").count()).toBe(0)
  } finally {
    __resetSearchIndexerForTesting()
  }
})
