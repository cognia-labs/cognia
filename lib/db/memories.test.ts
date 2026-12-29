import type { Memory, MemoryReaderContext } from "@cognia/plugin-contract/types/memory/memory"
import { createDbTestFixture } from "./test-fixture"
import { getDb } from "./schema"
import { hashContent } from "@/lib/project-knowledge/ingest/ingest-file"
import { onMemoryWritten } from "@/lib/memory/memory-event-bus"
import { wasLiveAt } from "@cognia/memory/lifecycle"
import { applyStableKeyPrecedence, isMemoryEligibleForRetrieval } from "@cognia/memory/retrieve"
import {
  ACCESS_BUMP_COOLDOWN_MS,
  countActive,
  createMemory,
  getMemory,
  hardDeleteMemories,
  hardDeleteMemory,
  invalidateMemory,
  listActiveForReader,
  listActiveProcedural,
  listHistoricalForReader,
  listMemories,
  listMemoriesBySourceMessageId,
  listMemoryRevisions,
  moveMemoryToNamespace,
  preserveRevisionIfTextChanges,
  recordMemoryVector,
  recordRetrievalFeedback,
  restoreArchivedMemory,
  restoreMemoryRevision,
  setMemoryPinned,
  touchMemories,
  updateMemory,
  type MemoryCreateInput,
  type ListMemoriesQuery,
} from "./memories"
import { listMessages, persistMessages } from "./messages"
import { mergeMemorySourcesIntoLastAssistant } from "@/lib/chat/sdk-message-adapter"

function buildInput(overrides: Partial<MemoryCreateInput> = {}): MemoryCreateInput {
  return {
    scope: "global",
    type: "semantic",
    text: "The user prefers pnpm",
    tags: [],
    importance: 5,
    pinned: false,
    provenance: "user",
    ...overrides,
  }
}

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

describe("memories CRUD", () => {
  it("does not publish a canonical write that its enclosing evidence transaction rolls back", async () => {
    const events: string[] = []
    let published!: () => void
    const committedEvent = new Promise<void>((resolve) => {
      published = resolve
    })
    const off = onMemoryWritten((event) => {
      events.push(event.memoryId)
      if (event.memoryId === "committed") published()
    })
    try {
      const db = getDb()
      await expect(
        db.transaction("rw", db.memories, async () => {
          await createMemory(buildInput({ id: "rolled-back" }))
          await db.memories.get("rolled-back")
          throw new Error("evidence failed")
        })
      ).rejects.toThrow("evidence failed")
      expect(events).toEqual([])
      expect(await getMemory("rolled-back")).toBeUndefined()
      await db.transaction("rw", db.memories, async () => {
        await createMemory(buildInput({ id: "committed" }))
        await db.memories.get("committed")
        expect(events).toEqual([])
      })
      await committedEvent
      expect(events).toEqual(["committed"])
    } finally {
      off()
    }
  })
  it("stores a non-indexed vector receipt without certifying later text edits", async () => {
    await createMemory(
      buildInput({
        id: "indexed",
        vectorDocId: "doc",
        vectorTextHash: hashContent("old text"),
        text: "old text",
      })
    )
    await updateMemory("indexed", { text: "new text" })
    expect(await getMemory("indexed")).toMatchObject({ text: "new text", vectorDocId: "doc" })
    expect(await getMemory("indexed")).not.toHaveProperty("vectorTextHash")
    await updateMemory("indexed", { vectorTextHash: hashContent("new text") })
    expect(await getMemory("indexed")).toMatchObject({ vectorTextHash: hashContent("new text") })
    expect(getDb().memories.schema.indexes.some((index) => index.name === "vectorTextHash")).toBe(
      false
    )
  })
  it("createMemory stamps defaults and timestamps", async () => {
    const before = Date.now()
    const row = await createMemory(buildInput({ id: "m1" }))
    const after = Date.now()
    expect(row.id).toBe("m1")
    expect(row.status).toBe("active")
    expect(row.version).toBe(1)
    expect(row.accessCount).toBe(0)
    expect(row.createdAt).toBeGreaterThanOrEqual(before)
    expect(row.createdAt).toBeLessThanOrEqual(after)
    expect(row.updatedAt).toBe(row.createdAt)
    expect(row.lastAccessedAt).toBe(row.createdAt)
  })

  it("createMemory generates an id when none is supplied", async () => {
    const row = await createMemory(buildInput())
    expect(row.id).toMatch(/^mem_[0-9a-z]+_[0-9a-z]{16}$/)
  })

  it("createMemory defaults tags and pinned when omitted", async () => {
    const row = await createMemory({
      scope: "global",
      type: "semantic",
      text: "x",
      importance: 1,
      provenance: "user",
    } as MemoryCreateInput)
    expect(row.tags).toEqual([])
    expect(row.pinned).toBe(false)
  })

  it("getMemory round-trips", async () => {
    await createMemory(buildInput({ id: "m1" }))
    const got = await getMemory("m1")
    expect(got?.text).toBe("The user prefers pnpm")
    expect(await getMemory("missing")).toBeUndefined()
  })

  it("updateMemory bumps updatedAt and applies the patch", async () => {
    const row = await createMemory(buildInput({ id: "m1" }))
    await new Promise((r) => setTimeout(r, 2))
    await updateMemory("m1", { text: "changed", tags: ["t"] })
    const got = await getMemory("m1")
    expect(got?.text).toBe("changed")
    expect(got?.tags).toEqual(["t"])
    expect(got?.updatedAt).toBeGreaterThan(row.updatedAt)
    expect(got?.version).toBe(1) // not bumped without bumpVersion
  })

  it("updateMemory bumps version when bumpVersion is set", async () => {
    await createMemory(buildInput({ id: "m1" }))
    await updateMemory("m1", { text: "v2", bumpVersion: true })
    expect((await getMemory("m1"))?.version).toBe(2)
    await updateMemory("m1", { text: "v3", bumpVersion: true })
    expect((await getMemory("m1"))?.version).toBe(3)
  })

  it("invalidateMemory soft-deletes and preserves the row", async () => {
    await createMemory(buildInput({ id: "m1" }))
    await invalidateMemory("m1", "m2")
    const got = await getMemory("m1")
    expect(got?.status).toBe("invalidated")
    expect(got?.invalidatedAt).toBeGreaterThan(0)
    expect(got?.supersededById).toBe("m2")
  })

  it("invalidateMemory without supersededById leaves it unset", async () => {
    await createMemory(buildInput({ id: "m1" }))
    await invalidateMemory("m1")
    expect((await getMemory("m1"))?.supersededById).toBeUndefined()
  })

  it("listMemoriesBySourceMessageId returns that message's rows newest-first, incl. invalidated", async () => {
    await createMemory(buildInput({ id: "m1", sourceMessageId: "msg-a", createdAt: 1000 }))
    await createMemory(buildInput({ id: "m2", sourceMessageId: "msg-a", createdAt: 2000 }))
    await createMemory(buildInput({ id: "m3", sourceMessageId: "msg-b" }))
    await createMemory(buildInput({ id: "m4" }))
    await invalidateMemory("m1")

    const rows = await listMemoriesBySourceMessageId("msg-a")
    expect(rows.map((m) => m.id)).toEqual(["m2", "m1"])
    expect(rows[1].status).toBe("invalidated")
    expect(await listMemoriesBySourceMessageId("")).toEqual([])
    expect(await listMemoriesBySourceMessageId("missing")).toEqual([])
  })
})

describe("touch / pin", () => {
  it("touchMemories bumps lastAccessedAt and accessCount", async () => {
    const row = await createMemory(buildInput({ id: "m1" }))
    await new Promise((r) => setTimeout(r, 2))
    await touchMemories(["m1", "missing"])
    const got = await getMemory("m1")
    expect(got?.accessCount).toBe(1)
    expect(got?.lastAccessedAt).toBeGreaterThan(row.lastAccessedAt)
  })

  it("touchMemories is a no-op on empty input", async () => {
    await expect(touchMemories([])).resolves.toBeUndefined()
  })

  it("setMemoryPinned toggles pinned", async () => {
    await createMemory(buildInput({ id: "m1" }))
    await setMemoryPinned("m1", true)
    expect((await getMemory("m1"))?.pinned).toBe(true)
    await setMemoryPinned("m1", false)
    expect((await getMemory("m1"))?.pinned).toBe(false)
  })
})

describe("listing & scope-union", () => {
  const listingCases: { query: ListMemoriesQuery; ids: string[] }[] = [
    { query: { projectId: "p1", status: "active" }, ids: ["a", "b", "branch"] },
    { query: { agentId: "agent1", status: "active" }, ids: ["agent"] },
    { query: { projectId: "p1", agentId: "agent1", status: "active" }, ids: [] },
    { query: { projectId: "p1", scope: "global", status: "active" }, ids: [] },
    { query: { scope: "global", status: "active" }, ids: ["global"] },
    { query: { type: "procedural", status: "active" }, ids: ["agent"] },
    { query: { characterId: "char1", status: "active" }, ids: ["character"] },
    { query: { projectId: "p1" }, ids: ["invalidated", "a", "b", "branch"] },
    { query: { agentId: "agent1" }, ids: ["agent"] },
    { query: { scope: "global" }, ids: ["global"] },
    { query: { type: "procedural" }, ids: ["agent"] },
    { query: { characterId: "char1" }, ids: ["character"] },
    { query: { status: "invalidated" }, ids: ["invalidated"] },
    {
      query: { projectId: "p1", status: "active", branch: "main", pathPattern: "src/**" },
      ids: ["branch"],
    },
    {
      query: { scope: "workspace", projectId: "p1", status: "active", exactNamespace: true },
      ids: ["a", "b"],
    },
    { query: { scope: "global", status: "active", exactNamespace: true }, ids: ["global"] },
    { query: { projectId: "", status: "active" }, ids: ["empty-project"] },
    { query: { projectId: "missing", status: "active" }, ids: [] },
    {
      query: { projectId: "p1", status: "active", includeRevisions: true },
      ids: ["revision", "a", "b", "branch"],
    },
  ]
  it.each(listingCases)(
    "preserves scoped results and stable timestamp ties for $query",
    async ({ query, ids }) => {
      const rows: MemoryCreateInput[] = [
        buildInput({ id: "b", scope: "workspace", projectId: "p1", createdAt: 20 }),
        buildInput({ id: "a", scope: "workspace", projectId: "p1", createdAt: 20 }),
        buildInput({
          id: "branch",
          scope: "workspace",
          projectId: "p1",
          branch: "main",
          pathPattern: "src/**",
          createdAt: 10,
        }),
        buildInput({
          id: "invalidated",
          scope: "workspace",
          projectId: "p1",
          status: "invalidated",
          createdAt: 30,
        }),
        buildInput({
          id: "revision",
          scope: "workspace",
          projectId: "p1",
          revisionOf: "a",
          createdAt: 40,
        }),
        buildInput({ id: "other", scope: "workspace", projectId: "p2", createdAt: 50 }),
        buildInput({
          id: "agent",
          scope: "agent",
          agentId: "agent1",
          type: "procedural",
          createdAt: 20,
        }),
        buildInput({ id: "character", scope: "character", characterId: "char1", createdAt: 20 }),
        buildInput({ id: "global", createdAt: 20 }),
        buildInput({ id: "empty-project", scope: "workspace", projectId: "", createdAt: 20 }),
      ]
      for (const row of rows) await createMemory(row)
      const result = await listMemories(query)
      expect(result.map((row) => row.id)).toEqual(ids)
      expect(result.every((row) => row.text === "The user prefers pnpm")).toBe(true)
    }
  )

  async function seed() {
    await createMemory(buildInput({ id: "g1", scope: "global", type: "semantic" }))
    await createMemory(buildInput({ id: "g2", scope: "global", type: "procedural" }))
    await createMemory(
      buildInput({ id: "cA", scope: "character", characterId: "charA", type: "semantic" })
    )
    await createMemory(
      buildInput({ id: "cB", scope: "character", characterId: "charB", type: "semantic" })
    )
    await invalidateMemory("g2")
  }

  it("listMemories filters by scope/type/status and sorts newest-first", async () => {
    await seed()
    const globals = await listMemories({ scope: "global" })
    expect(globals.map((m) => m.id).sort()).toEqual(["g1", "g2"])
    const active = await listMemories({ status: "active" })
    expect(active.find((m) => m.id === "g2")).toBeUndefined()
    const proc = await listMemories({ type: "procedural" })
    expect(proc.map((m) => m.id)).toEqual(["g2"])
    const charA = await listMemories({ scope: "character", characterId: "charA" })
    expect(charA.map((m) => m.id)).toEqual(["cA"])
  })

  it("listMemories can match a complete maintenance namespace", async () => {
    await createMemory(buildInput({ id: "p1-root", scope: "workspace", projectId: "p1" }))
    await createMemory(
      buildInput({ id: "p1-branch", scope: "workspace", projectId: "p1", branch: "main" })
    )
    await createMemory(buildInput({ id: "p2-root", scope: "workspace", projectId: "p2" }))

    const rows = await listMemories({
      scope: "workspace",
      status: "active",
      projectId: "p1",
      exactNamespace: true,
    })

    expect(rows.map((memory) => memory.id)).toEqual(["p1-root"])
  })

  it("listActiveForReader unions global with the character's own override layer", async () => {
    await seed()
    const forA = await listActiveForReader("charA")
    expect(forA.map((m) => m.id).sort()).toEqual(["cA", "g1"]) // g2 invalidated, cB other char
    const noChar = await listActiveForReader()
    expect(noChar.map((m) => m.id)).toEqual(["g1"])
  })

  const readerCases: { reader: MemoryReaderContext | string; ids: string[] }[] = [
    { reader: {}, ids: ["g0", "g2"] },
    { reader: { projectId: "", characterId: "", agentId: "" }, ids: ["g0", "g2"] },
    { reader: "c1", ids: ["c-unbound", "g0", "g2"] },
    {
      reader: {
        projectId: "p1",
        characterId: "c1",
        agentId: "a1",
        branch: "main",
        path: "src/a.ts",
      },
      // Both `same`-key agent rows: the loader does not narrow by key; the
      // consumers apply `applyStableKeyPrecedence` after their own filters.
      ids: [
        "Z-agent",
        "a-agent",
        "path-character",
        "a-character",
        "c-unbound",
        "b-workspace",
        "g0",
        "g1",
        "g2",
      ],
    },
  ]

  it.each(readerCases)(
    "preserves reader visibility, union deduplication and specificity order for $reader",
    async ({ reader, ids }) => {
      const rows: MemoryCreateInput[] = [
        buildInput({ id: "g0" }),
        buildInput({ id: "g1", projectId: "p1", characterId: "c1", agentId: "a1" }),
        buildInput({ id: "g2", revisionOf: "legacy-parent" }),
        buildInput({ id: "b-workspace", scope: "workspace", projectId: "p1" }),
        buildInput({ id: "a-character", scope: "character", characterId: "c1", projectId: "p1" }),
        buildInput({ id: "c-unbound", scope: "character", characterId: "c1" }),
        buildInput({
          id: "path-character",
          scope: "character",
          characterId: "c1",
          branch: "main",
          pathPattern: "src/**",
        }),
        buildInput({ id: "a-agent", scope: "agent", agentId: "a1", key: "same" }),
        buildInput({
          id: "Z-agent",
          scope: "agent",
          agentId: "a1",
          projectId: "p1",
          key: " SAME ",
        }),
        buildInput({ id: "foreign-project", projectId: "p2" }),
        buildInput({ id: "conflict", reviewStatus: "conflict" }),
        buildInput({ id: "missing-project", scope: "workspace" }),
        buildInput({ id: "foreign-agent", scope: "agent", agentId: "a2", projectId: "p1" }),
        buildInput({
          id: "inactive-character",
          scope: "character",
          characterId: "c1",
          status: "invalidated",
        }),
        buildInput({ id: "foreign-branch", branch: "other" }),
      ]
      for (const row of rows) await createMemory({ ...row, createdAt: 20 })
      const result = await listActiveForReader(reader)
      expect(result.map((row) => row.id)).toEqual(ids)
      expect(result.every((row) => row.text === "The user prefers pnpm")).toBe(true)
    }
  )

  it("layers workspace and character memories over global stable keys", async () => {
    await createMemory(buildInput({ id: "global", key: "package-manager", text: "Use npm" }))
    await createMemory(
      buildInput({
        id: "workspace",
        scope: "workspace",
        projectId: "project-a",
        key: "package-manager",
        text: "Use pnpm",
      })
    )
    await createMemory(
      buildInput({
        id: "character",
        scope: "character",
        characterId: "char-a",
        projectId: "project-a",
        key: "package-manager",
        text: "Use Bun",
      })
    )

    const rows = await listActiveForReader({ projectId: "project-a", characterId: "char-a" })
    // Most specific first, so the consumers' key precedence keeps the narrowest.
    expect(
      rows.filter((memory) => memory.key === "package-manager").map((memory) => memory.id)
    ).toEqual(["character", "workspace", "global"])
    expect(
      applyStableKeyPrecedence(rows)
        .filter((memory) => memory.key === "package-manager")
        .map((memory) => memory.id)
    ).toEqual(["character"])
  })

  it("keeps the global fallback when the scoped override is ineligible", async () => {
    const now = Date.now()
    await createMemory(buildInput({ id: "global", key: "package-manager", text: "Use pnpm" }))
    await createMemory(
      buildInput({
        id: "expired-override",
        scope: "workspace",
        projectId: "p1",
        key: "package-manager",
        text: "Use npm",
        expiresAt: now - 1,
      })
    )
    const recallable = (await listActiveForReader({ projectId: "p1" })).filter((memory) =>
      isMemoryEligibleForRetrieval(memory, now)
    )
    expect(applyStableKeyPrecedence(recallable).map((memory) => memory.id)).toEqual(["global"])

    await getDb().memories.update("expired-override", {
      trustState: "quarantined",
      expiresAt: undefined,
    })
    const quarantined = (await listActiveForReader({ projectId: "p1" })).filter((memory) =>
      isMemoryEligibleForRetrieval(memory, now)
    )
    expect(applyStableKeyPrecedence(quarantined).map((memory) => memory.id)).toEqual(["global"])
  })

  it("preserves results as an empty or global-only pool gains and loses other namespaces", async () => {
    const reader = { projectId: "p1" }
    expect(await listActiveForReader(reader)).toEqual([])
    await createMemory(buildInput({ id: "global", createdAt: 20 }))
    expect((await listActiveForReader(reader)).map((row) => row.id)).toEqual(["global"])
    await createMemory(
      buildInput({ id: "local", scope: "workspace", projectId: "p1", createdAt: 20 })
    )
    await createMemory(
      buildInput({ id: "foreign", scope: "workspace", projectId: "p2", createdAt: 20 })
    )
    expect((await listActiveForReader(reader)).map((row) => row.id)).toEqual(["local", "global"])
    await invalidateMemory("foreign")
    expect((await listActiveForReader(reader)).map((row) => row.id)).toEqual(["local", "global"])
    await updateMemory("local", { text: "Updated local content" })
    expect((await listActiveForReader(reader))[0].text).toBe("Updated local content")
  })

  it("keeps agent namespaces private and applies branch/path restrictions", async () => {
    await createMemory(buildInput({ id: "global" }))
    await createMemory(
      buildInput({ id: "agent-a", scope: "agent", agentId: "agent-a", projectId: "p" })
    )
    await createMemory(
      buildInput({ id: "agent-b", scope: "agent", agentId: "agent-b", projectId: "p" })
    )
    await createMemory(
      buildInput({
        id: "path-match",
        scope: "workspace",
        projectId: "p",
        branch: "main",
        pathPattern: "src/features",
      })
    )
    await createMemory(
      buildInput({
        id: "path-miss",
        scope: "workspace",
        projectId: "p",
        branch: "other",
        pathPattern: "src/features",
      })
    )

    const rows = await listActiveForReader({
      projectId: "p",
      agentId: "agent-a",
      branch: "main",
      path: "src/features/memory/panel.tsx",
    })
    expect(rows.map((memory) => memory.id).sort()).toEqual(["agent-a", "global", "path-match"])
  })

  it("retains conflicts for review but excludes them from recall", async () => {
    await createMemory(buildInput({ id: "safe" }))
    await createMemory(buildInput({ id: "conflict", reviewStatus: "conflict" }))
    expect((await listActiveForReader()).map((memory) => memory.id)).toEqual(["safe"])
    expect((await listMemories()).map((memory) => memory.id)).toContain("conflict")
  })

  it("listActiveProcedural returns only active procedural for the reader", async () => {
    await createMemory(buildInput({ id: "p1", type: "procedural" }))
    await createMemory(buildInput({ id: "s1", type: "semantic" }))
    const proc = await listActiveProcedural()
    expect(proc.map((m) => m.id)).toEqual(["p1"])
  })

  it("countActive counts per scope and character", async () => {
    await seed()
    expect(await countActive("global")).toBe(1) // g2 invalidated
    expect(await countActive("character", "charA")).toBe(1)
    expect(await countActive("character")).toBe(2) // both chars
  })
})

describe("delete & clear", () => {
  it("hardDeleteMemory cascades evidence and ciphertext while retaining a tombstone and audit", async () => {
    await createMemory(buildInput({ id: "m1" }))
    await getDb().memoryEvidence.add({
      id: "e1",
      memoryId: "m1",
      kind: "message",
      sourceId: "message-1",
      contaminationState: "clean",
      reviewed: false,
      createdAt: 1,
    })
    await hardDeleteMemory("m1")
    expect(await getMemory("m1")).toBeUndefined()
    expect(await getDb().memoryEvidence.where("memoryId").equals("m1").count()).toBe(0)
    expect(await getDb().retrievalTombstones.get("memory:m1")).toMatchObject({
      entityType: "memory",
      entityId: "m1",
    })
    expect(await getDb().memoryAuditEvents.where("memoryId").equals("m1").last()).toMatchObject({
      action: "deleted",
      reason: "user_requested",
    })
  })

  it("hardDeleteMemory scrubs persisted literal excerpts from reply SourcesPart citations (N4)", async () => {
    const sampleText = "The synthetic project uses a lilac release marker."
    await createMemory(buildInput({ id: "m1", text: sampleText }))
    await createMemory(buildInput({ id: "m2", text: "Keep this unrelated memory." }))
    await getDb().sessions.put({
      id: "chat-n4",
      title: "Synthetic reply",
      createdAt: 1,
      updatedAt: 1,
    })
    const reply = mergeMemorySourcesIntoLastAssistant(
      [{ id: "reply-1", role: "assistant", parts: [{ type: "text", text: "Generic response." }] }],
      {
        retrievedMemories: [
          { id: "m1", type: "semantic", text: sampleText, score: 0.8 },
          { id: "m2", type: "semantic", text: "Keep this unrelated memory.", score: 0.6 },
        ],
      }
    )
    await persistMessages("chat-n4", reply)

    await hardDeleteMemory("m1")

    expect(await getMemory("m1")).toBeUndefined()
    const storedParts = (await listMessages("chat-n4"))[0]?.parts ?? []
    expect(JSON.stringify(storedParts)).not.toContain(sampleText)
    expect(storedParts).toContainEqual(
      expect.objectContaining({
        type: "sources",
        sources: expect.arrayContaining([
          expect.objectContaining({ memoryRef: "m1", title: "" }),
          expect.objectContaining({
            memoryRef: "m2",
            snippet: "Keep this unrelated memory.",
          }),
        ]),
      })
    )
  })

  it("hardDeleteMemories removes the listed rows and returns the count", async () => {
    await createMemory(buildInput({ id: "a" }))
    await createMemory(buildInput({ id: "b" }))
    await createMemory(buildInput({ id: "c" }))
    expect(await hardDeleteMemories(["a", "c"])).toBe(2)
    expect(await getMemory("a")).toBeUndefined()
    expect(await getMemory("b")).toBeDefined()
    expect(await getMemory("c")).toBeUndefined()
  })

  it("hardDeleteMemories is a no-op on empty input", async () => {
    expect(await hardDeleteMemories([])).toBe(0)
  })
})

// Belt-and-suspenders: the row shape the table stores matches the Memory type.
it("stored row satisfies the Memory contract", async () => {
  const row = await createMemory(buildInput({ id: "m1" }))
  const typed: Memory = row
  expect(typed.id).toBe("m1")
})

describe("recordRetrievalFeedback", () => {
  it("counts a helpful vote without touching updatedAt", async () => {
    // The BM25 corpus cache signature is `${count}:${latest updatedAt}`, so a
    // bump here would re-tokenise every memory on every thumbs-up. This
    // assertion is the only thing that would catch that regression — it is
    // invisible from the type signature and costs nothing until you profile.
    const row = await createMemory(buildInput({ id: "m1" }))
    await new Promise((resolve) => setTimeout(resolve, 2))
    expect(await recordRetrievalFeedback("m1", "helpful", 500)).toBe(true)
    const after = await getMemory("m1")
    expect(after?.retrievalFeedback).toEqual({ positive: 1, negative: 0, lastFeedbackAt: 500 })
    expect(after?.updatedAt).toBe(row.updatedAt)
  })

  it("accumulates across votes", async () => {
    await createMemory(buildInput({ id: "m1" }))
    await recordRetrievalFeedback("m1", "helpful", 1)
    await recordRetrievalFeedback("m1", "helpful", 2)
    await recordRetrievalFeedback("m1", "wrong", 3)
    expect((await getMemory("m1"))?.retrievalFeedback).toEqual({
      positive: 2,
      negative: 1,
      lastFeedbackAt: 3,
    })
  })

  it("marks an outdated memory stale but never conflicted", async () => {
    await createMemory(buildInput({ id: "m1" }))
    await recordRetrievalFeedback("m1", "outdated", 1)
    const after = await getMemory("m1")
    expect(after?.staleness).toBe("stale")
    // `isMemoryEligibleForRetrieval` hard-excludes conflicted rows, so a vote
    // must never produce one — a mis-click would silently and permanently take
    // the memory out of recall from a control with no undo.
    expect(after?.reviewStatus).toBeUndefined()
    expect(after?.status).toBe("active")
  })

  it("leaves a re-check's freshness alone for the other two verdicts", async () => {
    await createMemory(buildInput({ id: "m1" }))
    await updateMemory("m1", { staleness: "fresh" })
    await recordRetrievalFeedback("m1", "wrong", 1)
    expect((await getMemory("m1"))?.staleness).toBe("fresh")
  })

  it("answers false for a memory deleted in another window", async () => {
    expect(await recordRetrievalFeedback("gone", "helpful", 1)).toBe(false)
  })
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 2))

async function onlyRevisionOf(ownerId: string): Promise<Memory> {
  const revisions = await listMemoryRevisions(ownerId)
  expect(revisions).toHaveLength(1)
  return revisions[0]
}

describe("revision snapshots", () => {
  it("clears the vector receipt when the preserved fields are spread into a put", async () => {
    const existing = await createMemory(
      buildInput({ id: "m1", text: "old", vectorDocId: "doc", vectorTextHash: hashContent("old") })
    )
    const db = getDb()
    await db.transaction("rw", db.memories, async () => {
      const preserved = await preserveRevisionIfTextChanges(existing, "new", "edit", 100)
      await db.memories.put({ ...existing, text: "new", ...preserved })
    })
    expect(await getMemory("m1")).toMatchObject({ text: "new", vectorDocId: "doc" })
    expect((await getMemory("m1"))?.vectorTextHash).toBeUndefined()
  })

  it("does not accept an old vector receipt alongside a text change", async () => {
    await createMemory(buildInput({ id: "m1", text: "old", vectorTextHash: hashContent("old") }))
    await updateMemory("m1", { text: "new", vectorTextHash: hashContent("old") })
    expect(await getMemory("m1")).not.toHaveProperty("vectorTextHash")
  })

  it("preserves the outgoing text as an invalidated snapshot with reason 'edit' by default", async () => {
    const owner = await createMemory(
      buildInput({
        id: "m1",
        text: "old text",
        vectorDocId: "v1",
        vectorTextHash: hashContent("old text"),
        key: "pkg",
        sourceMessageId: "msg-1",
        sourceSessionId: "sess-1",
        tags: ["a"],
      })
    )
    await tick()
    await updateMemory("m1", { text: "new text" })

    const live = await getMemory("m1")
    expect(live?.text).toBe("new text")
    expect(live?.revisedAt).toBe(live?.updatedAt)
    expect(live?.version).toBe(1)

    const snapshot = await onlyRevisionOf("m1")
    expect(snapshot.id).not.toBe("m1")
    expect(snapshot).toMatchObject({
      text: "old text",
      status: "invalidated",
      revisionOf: "m1",
      supersededById: "m1",
      revisionReason: "edit",
      invalidatedAt: live?.revisedAt,
      revisedAt: owner.createdAt,
      accessCount: 0,
      pinned: false,
      tags: ["a"],
    })
    expect(snapshot.vectorDocId).toBeUndefined()
    expect(snapshot).not.toHaveProperty("vectorTextHash")
    expect(snapshot.key).toBeUndefined()
    expect(snapshot.sourceMessageId).toBeUndefined()
    expect(snapshot.sourceSessionId).toBeUndefined()
  })

  it("records a caller-supplied revisionReason", async () => {
    await createMemory(buildInput({ id: "m1", text: "a" }))
    await updateMemory("m1", { text: "b", revisionReason: "consolidation" })
    expect((await onlyRevisionOf("m1")).revisionReason).toBe("consolidation")
  })

  it("writes no snapshot for a paired device's mirrored edit (skipRevision)", async () => {
    await createMemory(buildInput({ id: "m1", text: "a", vectorTextHash: hashContent("a") }))
    await updateMemory("m1", { text: "b", bumpVersion: true, skipRevision: true })
    expect(await listMemoryRevisions("m1")).toEqual([])
    const live = await getMemory("m1")
    expect(live?.text).toBe("b")
    expect(live?.revisedAt).toBeUndefined()
    expect(live).not.toHaveProperty("skipRevision")
    expect(live).not.toHaveProperty("vectorTextHash")
  })

  it("writes no snapshot when the text is unchanged or absent", async () => {
    await createMemory(buildInput({ id: "m1", text: "same", vectorTextHash: hashContent("same") }))
    await updateMemory("m1", { text: "same", tags: ["x"] })
    await updateMemory("m1", { importance: 9 })
    await updateMemory("m1", { importance: 8, bumpVersion: true })
    expect(await listMemoryRevisions("m1")).toEqual([])
    const live = await getMemory("m1")
    expect(live?.revisedAt).toBeUndefined()
    expect(live?.version).toBe(2)
    expect(live?.vectorTextHash).toBe(hashContent("same"))
    expect(await listMemories({ includeRevisions: true })).toHaveLength(1)
  })

  it("refuses to edit the text of a snapshot and leaves it untouched", async () => {
    await createMemory(buildInput({ id: "m1", text: "a" }))
    await updateMemory("m1", { text: "b" })
    const snapshot = await onlyRevisionOf("m1")
    await expect(updateMemory(snapshot.id, { text: "rewritten" })).rejects.toThrow(
      "memory_revision_is_immutable"
    )
    expect((await getMemory(snapshot.id))?.text).toBe("a")
    expect(await listMemoryRevisions("m1")).toHaveLength(1)
  })

  it("bumps the live version alongside the snapshot when bumpVersion is set", async () => {
    await createMemory(buildInput({ id: "m1", text: "a" }))
    await updateMemory("m1", { text: "b", bumpVersion: true })
    expect((await getMemory("m1"))?.version).toBe(2)
    // The snapshot keeps the version the preserved text had.
    expect((await onlyRevisionOf("m1")).version).toBe(1)
  })

  it("listMemories hides snapshots by default and includes them on request", async () => {
    await createMemory(buildInput({ id: "m1", text: "a" }))
    await updateMemory("m1", { text: "b" })
    expect((await listMemories()).map((m) => m.id)).toEqual(["m1"])
    expect((await listMemories({ status: "invalidated" })).map((m) => m.id)).toEqual([])
    const all = await listMemories({ includeRevisions: true })
    expect(all).toHaveLength(2)
    expect(all.filter((m) => m.revisionOf === "m1")).toHaveLength(1)
  })

  it("listMemoryRevisions returns only that memory's snapshots, newest first", async () => {
    await createMemory(buildInput({ id: "m1", text: "v1" }))
    await createMemory(buildInput({ id: "m2", text: "other" }))
    await updateMemory("m1", { text: "v2" })
    await tick()
    await updateMemory("m2", { text: "other 2" })
    await tick()
    await updateMemory("m1", { text: "v3" })
    const revisions = await listMemoryRevisions("m1")
    expect(revisions.map((r) => r.text)).toEqual(["v2", "v1"])
    expect(revisions[0].invalidatedAt!).toBeGreaterThan(revisions[1].invalidatedAt!)
    // The second snapshot's live window starts where the first one ended.
    expect(revisions[0].revisedAt).toBe(revisions[1].invalidatedAt)
    expect(await listMemoryRevisions("missing")).toEqual([])
  })
})

describe("recordMemoryVector", () => {
  const vector = { vectorDocId: "m1:new", vectorTextHash: "h" }

  it("points the memory at the vector and names the document it replaced", async () => {
    const row = await createMemory(buildInput({ id: "m1", vectorDocId: "m1" }))
    await expect(recordMemoryVector("m1", row.text, vector)).resolves.toEqual({
      recorded: true,
      replacedDocId: "m1",
    })
    // The vector is local and derived: nothing a paired device should pull again.
    expect(await getMemory("m1")).toEqual({ ...row, ...vector })
    await expect(recordMemoryVector("m1", row.text, vector)).resolves.toEqual({ recorded: true })
  })

  it.each([
    ["reworded", () => updateMemory("m1", { text: "something else" })],
    ["archived", () => invalidateMemory("m1")],
    ["deleted", () => hardDeleteMemory("m1")],
  ])("refuses once the memory was %s", async (_name, change) => {
    const row = await createMemory(buildInput({ id: "m1" }))
    await change()
    await expect(recordMemoryVector("m1", row.text, vector)).resolves.toEqual({ recorded: false })
    expect((await getMemory("m1"))?.vectorDocId).toBeUndefined()
  })
})

describe("moveMemoryToNamespace", () => {
  it("moves a character row to global and clears every namespace id", async () => {
    await createMemory(buildInput({ id: "m1", scope: "character", characterId: "c1" }))
    const moved = await moveMemoryToNamespace("m1", { scope: "global" })
    expect(moved?.scope).toBe("global")
    const got = await getMemory("m1")
    expect(got?.scope).toBe("global")
    expect(got?.characterId).toBeUndefined()
    expect(got?.projectId).toBeUndefined()
    expect(got?.agentId).toBeUndefined()
  })

  it("keeps branch and path narrowing only inside the same workspace", async () => {
    await createMemory(
      buildInput({
        id: "w1",
        scope: "workspace",
        projectId: "p1",
        branch: "main",
        pathPattern: "src/",
        scopeRationale: "narrowed",
      })
    )
    await moveMemoryToNamespace("w1", { scope: "workspace", projectId: "p1" })
    let got = await getMemory("w1")
    expect(got?.branch).toBe("main")
    expect(got?.pathPattern).toBe("src/")
    expect(got?.scopeRationale).toBeUndefined()

    await moveMemoryToNamespace("w1", { scope: "workspace", projectId: "p2" })
    got = await getMemory("w1")
    expect(got?.projectId).toBe("p2")
    expect(got?.branch).toBeUndefined()
    expect(got?.pathPattern).toBeUndefined()
  })

  it("moves into an agent namespace and is invisible to listing by the old scope", async () => {
    await createMemory(buildInput({ id: "m1", scope: "workspace", projectId: "p1" }))
    await moveMemoryToNamespace("m1", { scope: "agent", agentId: "a1" })
    const got = await getMemory("m1")
    expect(got?.agentId).toBe("a1")
    expect(got?.projectId).toBeUndefined()
    expect((await listMemories({ scope: "workspace" })).map((m) => m.id)).not.toContain("m1")
  })

  it("takes the earlier wordings along, so neither workspace sees half a history", async () => {
    await createMemory(
      buildInput({ id: "m1", scope: "workspace", projectId: "p1", text: "uses npm" })
    )
    await updateMemory("m1", { text: "uses pnpm", bumpVersion: true })
    await moveMemoryToNamespace("m1", { scope: "workspace", projectId: "p2" })

    const texts = async (projectId: string) =>
      (await listHistoricalForReader({ projectId })).map((memory) => memory.text).sort()
    expect(await texts("p1")).toEqual([])
    expect(await texts("p2")).toEqual(["uses npm", "uses pnpm"])
    // The windows each wording was live in are untouched.
    const [earlier] = await listMemoryRevisions("m1")
    expect(earlier).toMatchObject({ revisionOf: "m1", projectId: "p2", status: "invalidated" })
    expect(wasLiveAt(earlier!, earlier!.invalidatedAt! - 1)).toBe(true)
  })

  it("returns undefined for a missing row", async () => {
    expect(await moveMemoryToNamespace("missing", { scope: "global" })).toBeUndefined()
  })
})

describe("restoreArchivedMemory", () => {
  it("brings an archived row back with no archive markers left", async () => {
    await createMemory(buildInput({ id: "m1" }))
    await invalidateMemory("m1", "m2")
    const result = await restoreArchivedMemory("m1")
    expect(result.ok).toBe(true)
    const got = await getMemory("m1")
    expect(got?.status).toBe("active")
    expect(got?.invalidatedAt).toBeUndefined()
    expect(got?.supersededById).toBeUndefined()
    expect(got?.version).toBe(2)
  })

  it("keeps the archived interval out of historical recall", async () => {
    await createMemory(
      buildInput({ id: "m1", createdAt: 1_000, vectorDocId: "doc", vectorTextHash: "receipt" })
    )
    await invalidateMemory("m1")
    const archivedAt = (await getMemory("m1"))!.invalidatedAt!
    const restored = await restoreArchivedMemory("m1")
    expect(restored.ok).toBe(true)
    const live = (await getMemory("m1"))!
    const [snapshot] = await listMemoryRevisions("m1")
    expect(snapshot).toMatchObject({
      revisionOf: "m1",
      revisionReason: "restore",
      text: live.text,
      invalidatedAt: archivedAt,
      revisedAt: 1_000,
      version: 1,
    })
    expect(live.revisedAt).toBeGreaterThanOrEqual(archivedAt)
    expect(snapshot).not.toHaveProperty("vectorDocId")
    expect(snapshot).not.toHaveProperty("vectorTextHash")
    // Archiving dropped the vector; only the restore's re-upsert may vouch again.
    expect(live.vectorDocId).toBe("doc")
    expect(live.vectorTextHash).toBeUndefined()

    const liveAt = async (asOf: number) =>
      (await listHistoricalForReader()).filter((row) => wasLiveAt(row, asOf)).map((row) => row.id)
    // Before the archive the preserved snapshot answers; the restored row does not.
    expect(await liveAt(archivedAt - 1)).toEqual([snapshot!.id])
    // While archived nothing answers.
    if (live.revisedAt! > archivedAt) expect(await liveAt(archivedAt)).toEqual([])
    // From the restore on, the live row answers.
    expect(await liveAt(live.revisedAt!)).toEqual(["m1"])
  })

  it("skips the snapshot for a mirror restore and for a legacy row without an archive time", async () => {
    await createMemory(buildInput({ id: "m1" }))
    await invalidateMemory("m1")
    await restoreArchivedMemory("m1", { skipRevision: true })
    expect(await listMemoryRevisions("m1")).toEqual([])

    await createMemory(buildInput({ id: "legacy", status: "invalidated" }))
    expect((await getMemory("legacy"))?.invalidatedAt).toBeUndefined()
    await restoreArchivedMemory("legacy")
    expect(await listMemoryRevisions("legacy")).toEqual([])
    expect((await getMemory("legacy"))?.status).toBe("active")
  })

  it("reports already_active for a live row and leaves it untouched", async () => {
    const row = await createMemory(buildInput({ id: "m1" }))
    expect(await restoreArchivedMemory("m1")).toEqual({ ok: false, reason: "already_active" })
    expect((await getMemory("m1"))?.updatedAt).toBe(row.updatedAt)
  })

  it("refuses a revision snapshot and a missing row", async () => {
    await createMemory(buildInput({ id: "m1", text: "first" }))
    await updateMemory("m1", { text: "second", bumpVersion: true })
    const [snapshot] = await listMemoryRevisions("m1")
    expect(snapshot).toBeDefined()
    expect(await restoreArchivedMemory(snapshot!.id)).toEqual({ ok: false, reason: "not_found" })
    expect(await restoreArchivedMemory("missing")).toEqual({ ok: false, reason: "not_found" })
  })
})

describe("restoreMemoryRevision", () => {
  it("puts the earlier text back, bumps version, and preserves the replaced text as 'restore'", async () => {
    await createMemory(buildInput({ id: "m1", text: "original" }))
    await updateMemory("m1", { text: "mistake" })
    await updateMemory("m1", { vectorTextHash: hashContent("mistake") })
    const earlier = await onlyRevisionOf("m1")
    await tick()

    const result = await restoreMemoryRevision("m1", earlier.id)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.memory).toMatchObject({ id: "m1", text: "original", version: 2 })

    const live = await getMemory("m1")
    expect(live).toMatchObject({ text: "original", version: 2 })
    expect(live).not.toHaveProperty("vectorTextHash")
    expect(result.memory.vectorTextHash).toBeUndefined()
    expect(live?.revisedAt).toBe(live?.updatedAt)
    const revisions = await listMemoryRevisions("m1")
    expect(revisions.map((r) => [r.text, r.revisionReason])).toEqual([
      ["mistake", "restore"],
      ["original", "edit"],
    ])
  })

  it("un-compacts the row when restoring the pre-compaction text", async () => {
    await createMemory(buildInput({ id: "m1", text: "long original" }))
    await updateMemory("m1", { text: "short", compactedAt: 100, revisionReason: "compaction" })
    const preCompaction = await onlyRevisionOf("m1")
    expect(preCompaction.compactedAt).toBeUndefined()

    const result = await restoreMemoryRevision("m1", preCompaction.id)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.memory.compactedAt).toBeUndefined()
    const live = await getMemory("m1")
    expect(live?.text).toBe("long original")
    expect(live?.compactedAt).toBeUndefined()
    // The compacted wording is itself history now, still marked compacted.
    const restoredFrom = (await listMemoryRevisions("m1")).find((r) => r.text === "short")
    expect(restoredFrom?.compactedAt).toBe(100)
  })

  it("keeps compactedAt when the restored text was itself compacted", async () => {
    await createMemory(buildInput({ id: "m1", text: "a" }))
    await updateMemory("m1", { text: "b", compactedAt: 100 })
    await updateMemory("m1", { text: "c" })
    const compacted = (await listMemoryRevisions("m1")).find((r) => r.text === "b")!
    expect((await restoreMemoryRevision("m1", compacted.id)).ok).toBe(true)
    expect((await getMemory("m1"))?.compactedAt).toBe(100)
  })

  it("reports not_found when either row is missing", async () => {
    await createMemory(buildInput({ id: "m1", text: "a" }))
    await updateMemory("m1", { text: "b" })
    const snapshot = await onlyRevisionOf("m1")
    expect(await restoreMemoryRevision("m1", "missing")).toEqual({
      ok: false,
      reason: "not_found",
    })
    expect(await restoreMemoryRevision("missing", snapshot.id)).toEqual({
      ok: false,
      reason: "not_found",
    })
  })

  it("reports not_a_revision for a live row or another memory's snapshot", async () => {
    await createMemory(buildInput({ id: "m1", text: "a" }))
    await createMemory(buildInput({ id: "m2", text: "x" }))
    await updateMemory("m2", { text: "y" })
    const foreign = await onlyRevisionOf("m2")
    expect(await restoreMemoryRevision("m1", "m2")).toEqual({
      ok: false,
      reason: "not_a_revision",
    })
    expect(await restoreMemoryRevision("m1", foreign.id)).toEqual({
      ok: false,
      reason: "not_a_revision",
    })
    expect((await getMemory("m1"))?.text).toBe("a")
  })

  it("reports unchanged when the revision's text is already live, writing nothing", async () => {
    await createMemory(buildInput({ id: "m1", text: "a" }))
    await updateMemory("m1", { text: "b" })
    await updateMemory("m1", { text: "a" })
    const sameText = (await listMemoryRevisions("m1")).find((r) => r.text === "a")!
    expect(await restoreMemoryRevision("m1", sameText.id)).toEqual({
      ok: false,
      reason: "unchanged",
    })
    expect(await listMemoryRevisions("m1")).toHaveLength(2)
    expect((await getMemory("m1"))?.version).toBe(1)
  })
})

describe("listHistoricalForReader", () => {
  it("returns every status visible to the reader, snapshots included, never widening visibility", async () => {
    await createMemory(buildInput({ id: "g1", text: "g old" }))
    await updateMemory("g1", { text: "g new" })
    await createMemory(buildInput({ id: "g2" }))
    await invalidateMemory("g2")
    await createMemory(buildInput({ id: "cA", scope: "character", characterId: "charA" }))
    await createMemory(
      buildInput({ id: "cB", scope: "character", characterId: "charB", text: "b old" })
    )
    await updateMemory("cB", { text: "b new" })
    await createMemory(buildInput({ id: "conflict", reviewStatus: "conflict" }))

    const gSnapshot = await onlyRevisionOf("g1")
    const bSnapshot = await onlyRevisionOf("cB")

    const forA = (await listHistoricalForReader("charA")).map((m) => m.id).sort()
    expect(forA).toEqual(["cA", "g1", "g2", gSnapshot.id].sort())
    expect(forA).not.toContain(bSnapshot.id)

    const forB = (await listHistoricalForReader({ characterId: "charB" })).map((m) => m.id)
    expect(forB).toEqual(expect.arrayContaining(["cB", bSnapshot.id, "g1", gSnapshot.id]))
    expect(forB).not.toContain("cA")

    const anonymous = (await listHistoricalForReader()).map((m) => m.id).sort()
    expect(anonymous).toEqual(["g1", "g2", gSnapshot.id].sort())
  })
})

describe("touchMemories cooldown", () => {
  it("skips a second bump within the cooldown and counts one after it", async () => {
    await createMemory(buildInput({ id: "m1" }))
    const t0 = 10_000_000_000_000
    await touchMemories(["m1"], t0)
    expect(await getMemory("m1")).toMatchObject({ accessCount: 1, lastAccessedAt: t0 })

    await touchMemories(["m1"], t0 + ACCESS_BUMP_COOLDOWN_MS - 1)
    expect(await getMemory("m1")).toMatchObject({ accessCount: 1, lastAccessedAt: t0 })

    await touchMemories(["m1"], t0 + ACCESS_BUMP_COOLDOWN_MS)
    expect(await getMemory("m1")).toMatchObject({
      accessCount: 2,
      lastAccessedAt: t0 + ACCESS_BUMP_COOLDOWN_MS,
    })
  })

  it("always counts the first touch of a never-accessed row, even right after creation", async () => {
    const row = await createMemory(buildInput({ id: "m1" }))
    // lastAccessedAt === createdAt, well inside the cooldown window.
    await touchMemories(["m1"], row.lastAccessedAt + 1)
    expect(await getMemory("m1")).toMatchObject({
      accessCount: 1,
      lastAccessedAt: row.lastAccessedAt + 1,
    })
  })
})

describe("revision-aware delete & clear", () => {
  async function seedWithHistory() {
    await createMemory(buildInput({ id: "m1", text: "v1" }))
    await updateMemory("m1", { text: "v2" })
    await tick()
    await updateMemory("m1", { text: "v3" })
    await createMemory(buildInput({ id: "m2", text: "x1" }))
    await updateMemory("m2", { text: "x2" })
    const m1Revisions = await listMemoryRevisions("m1")
    const m2Revisions = await listMemoryRevisions("m2")
    expect(m1Revisions).toHaveLength(2)
    expect(m2Revisions).toHaveLength(1)
    return { m1Revisions, m2Revisions }
  }

  it("hardDeleteMemories cascades to snapshots, counts owners, tombstones all, audits owners once", async () => {
    const { m1Revisions, m2Revisions } = await seedWithHistory()
    const db = getDb()

    expect(await hardDeleteMemories(["m1"])).toBe(1)

    expect(await getMemory("m1")).toBeUndefined()
    for (const revision of m1Revisions) {
      expect(await getMemory(revision.id)).toBeUndefined()
      expect(await db.retrievalTombstones.get(`memory:${revision.id}`)).toMatchObject({
        entityType: "memory",
        entityId: revision.id,
      })
      expect(await db.memoryAuditEvents.where("memoryId").equals(revision.id).count()).toBe(0)
    }
    expect(await db.retrievalTombstones.get("memory:m1")).toBeDefined()
    const ownerAudits = await db.memoryAuditEvents.where("memoryId").equals("m1").toArray()
    expect(ownerAudits.filter((a) => a.action === "deleted")).toHaveLength(1)

    // The other memory and its history are untouched.
    expect(await getMemory("m2")).toBeDefined()
    expect(await getMemory(m2Revisions[0].id)).toBeDefined()
  })

  it("hardDeleteMemories records `memories` sync tombstones for owners and their snapshots", async () => {
    const { m1Revisions, m2Revisions } = await seedWithHistory()
    const db = getDb()

    await hardDeleteMemories(["m1"])

    const tombstones = await db.syncTombstones.where("table").equals("memories").toArray()
    expect(tombstones.map((row) => row.id).sort()).toEqual(
      ["m1", ...m1Revisions.map((revision) => revision.id)].sort()
    )
    // Owner and snapshots share one watermark.
    expect(new Set(tombstones.map((row) => row.deletedAt)).size).toBe(1)
    // The untouched memory and its history are not tombstoned.
    const tombstoned = new Set(tombstones.map((row) => row.id))
    expect(tombstoned.has("m2")).toBe(false)
    expect(tombstoned.has(m2Revisions[0].id)).toBe(false)
  })

  it("hardDeleteMemories does not double-delete a snapshot listed alongside its owner", async () => {
    const { m1Revisions } = await seedWithHistory()
    const db = getDb()
    expect(await hardDeleteMemories(["m1", m1Revisions[0].id])).toBe(2)
    expect(await listMemoryRevisions("m1")).toEqual([])
    // Listed explicitly, but still history of a deleted owner: no audit row.
    expect(await db.memoryAuditEvents.where("memoryId").equals(m1Revisions[0].id).count()).toBe(0)
  })

  it("recovers unscrubbed reply SourcesPart citations via scrubPendingDeletedMemorySources (N4)", async () => {
    const { scrubPendingDeletedMemorySources } = await import("./memories")
    const db = getDb()
    await db.sessions.put({ id: "s-n4", title: "N4", createdAt: 1, updatedAt: 1 } as never)
    await db.messages.put({
      id: "msg-n4",
      sessionId: "s-n4",
      role: "assistant",
      createdAt: 2,
      parts: [
        { type: "text", text: "Answer" },
        {
          type: "sources",
          sources: [
            {
              id: "memory-m-crash",
              memoryRef: "m-crash",
              origin: "memory",
              title: "Secret deleted fact",
              snippet: "Secret deleted fact",
            },
          ],
        },
      ],
    } as never)
    // Simulate a crash right after canonical delete wrote the tombstone before post-commit scrub ran.
    await db.retrievalTombstones.put({
      id: "memory:m-crash",
      entityType: "memory",
      entityId: "m-crash",
      corpusId: "memory:global",
      createdAt: 10,
      acknowledgedDeviceIds: [],
      pendingDeviceIds: [],
    })

    expect(await scrubPendingDeletedMemorySources(500)).toBe(1)
    const msg = await db.messages.get("msg-n4")
    const sourcesPart = (
      msg?.parts as Array<{ type: string; sources?: Array<Record<string, unknown>> }>
    )[1]
    expect(sourcesPart?.sources?.[0]?.title).toBe("")
    expect(sourcesPart?.sources?.[0]).not.toHaveProperty("snippet")
    expect((await db.retrievalTombstones.get("memory:m-crash"))?.sourcesScrubbedAt).toBe(500)

    // Subsequent sweep is a no-op once sourcesScrubbedAt is stamped.
    expect(await scrubPendingDeletedMemorySources(600)).toBe(0)

    // Non-canonical tombstone primary key (e.g. from backup import) is stamped on its exact id
    // and never loops on subsequent sweeps.
    await db.retrievalTombstones.put({
      id: "tomb-custom-1",
      entityType: "memory",
      entityId: "m-custom",
      corpusId: "memory:global",
      createdAt: 20,
      acknowledgedDeviceIds: [],
      pendingDeviceIds: [],
    })
    await scrubPendingDeletedMemorySources(700)
    expect((await db.retrievalTombstones.get("tomb-custom-1"))?.sourcesScrubbedAt).toBe(700)
    expect(await scrubPendingDeletedMemorySources(800)).toBe(0)
  })

  it("stamps sourcesScrubbedAt on owner and revision tombstones during hardDeleteMemories (N4)", async () => {
    const { scrubPendingDeletedMemorySources } = await import("./memories")
    const { m1Revisions } = await seedWithHistory()
    const db = getDb()
    await hardDeleteMemories(["m1"])
    expect((await db.retrievalTombstones.get("memory:m1"))?.sourcesScrubbedAt).toEqual(
      expect.any(Number)
    )
    for (const rev of m1Revisions) {
      expect((await db.retrievalTombstones.get(`memory:${rev.id}`))?.sourcesScrubbedAt).toEqual(
        expect.any(Number)
      )
    }
    expect(await scrubPendingDeletedMemorySources()).toBe(0)
  })
})
