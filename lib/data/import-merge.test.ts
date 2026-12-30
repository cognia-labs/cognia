/** @jest-environment jsdom */
// Clobber-guard tests for external-agent session re-import (ADR-0062).

import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import {
  applyImportedMerged,
  importSourceDigest,
  importedRootSessionIds,
  markMissingImportRoots,
  mergeImportedSession,
} from "./import-merge"
import type { ImportedConversation } from "./importers/types"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import {
  getDb,
  __resetDbForTesting,
  activateAccountDatabase,
  activeDatabaseName,
} from "@/lib/db/schema"
import { AccountContentCipher, activateAccountContentCipher } from "@/lib/accounts/content-cipher"
import { importSessions } from "@/lib/session-import"
import { isMediaRef, parseMediaRef } from "@/lib/db/message-media"

// Cold Dexie delete + reseed in beforeEach can exceed the default 5s hook
// timeout under parallel-worker CPU contention (repo idiom for Dexie suites).
jest.setTimeout(30_000)

function makeConv(
  id: string,
  session: Partial<ChatSession> = {},
  msgTexts: string[] = ["hi", "yo"]
): ImportedConversation {
  const messages: StoredMessage[] = msgTexts.map((t, i) => ({
    id: `${id}:m${i}`,
    sessionId: id,
    role: (i % 2 === 0 ? "user" : "assistant") as StoredMessage["role"],
    parts: [{ type: "text", text: t, state: "done" }] as unknown as StoredMessage["parts"],
    createdAt: 1000 + i,
  }))
  return {
    session: {
      id,
      title: "Imported title",
      titleAuto: true,
      kind: "direct",
      branchSeed: { kind: "transcript", content: "seed" },
      createdAt: 1000,
      updatedAt: 2000,
      ...session,
    } as ChatSession,
    messages,
  }
}

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(dbFixture.restore)

describe("mergeImportedSession (pure)", () => {
  const incoming = makeConv("import:codex:s1", { title: "Fresh", updatedAt: 9000 }).session

  it("preserves programmatic provenance when re-import has no creator marker", () => {
    const existing = { ...incoming, programmaticCreator: "plugin:example" }
    expect(mergeImportedSession(incoming, existing).programmaticCreator).toBe("plugin:example")
    expect(mergeImportedSession(existing, undefined).programmaticCreator).toBe("plugin:example")
  })

  it("returns incoming verbatim when there is no existing row", () => {
    expect(mergeImportedSession(incoming, undefined)).toBe(incoming)
  })

  it("preserves SDK links and local decorations while accepting source lineage", () => {
    const existing = {
      ...incoming,
      engineSession: {
        engine: "claude-agent-sdk",
        nativeId: "sdk-123",
        storage: { backend: "host-sqlite", workspace: "/original" },
        forkFrom: "fork-9",
      },
      pinned: true,
      folderId: "folder-a",
      manualOrder: 3,
      manualOrderSection: "pinned",
      archivedAt: 555,
      parentSessionId: "import:codex:parent",
      branchedFromMessageId: "m4",
      branchKind: "summary" as const,
      projectId: "proj-x",
    } as ChatSession
    const merged = mergeImportedSession({ ...incoming, projectId: "proj-NEW" }, existing)
    // Content refreshed…
    expect(merged.title).toBe("Fresh")
    expect(merged.updatedAt).toBe(9000)
    // …decorations preserved.
    expect(merged.engineSession?.nativeId).toBe("sdk-123")
    expect(merged.engineSession?.storage).toEqual({
      backend: "host-sqlite",
      workspace: "/original",
    })
    expect(merged.engineSession?.forkFrom).toBe("fork-9")
    expect(merged.pinned).toBe(true)
    expect(merged.folderId).toBe("folder-a")
    expect(merged.manualOrder).toBe(3)
    expect(merged.manualOrderSection).toBe("pinned")
    expect(merged.archivedAt).toBe(555)
    expect(merged.parentSessionId).toBeUndefined()
    expect(merged.branchedFromMessageId).toBe("m4")
    expect(merged.branchKind).toBe("summary")
    expect(merged.projectId).toBe("proj-x")
  })

  it("reparents a source mirror when the upstream graph changes", () => {
    const existing = {
      ...incoming,
      parentSessionId: "import:codex:old-parent",
    } as ChatSession
    const merged = mergeImportedSession(
      { ...incoming, parentSessionId: "import:codex:new-parent" },
      existing
    )
    expect(merged.parentSessionId).toBe("import:codex:new-parent")
  })

  it("lets a user rename (titleAuto:false) win over the re-derived title", () => {
    const existing = { ...incoming, title: "My Name", titleAuto: false } as ChatSession
    const merged = mergeImportedSession({ ...incoming, title: "Auto Again" }, existing)
    expect(merged.title).toBe("My Name")
    expect(merged.titleAuto).toBe(false)
  })

  it("refreshes the auto title when the user never renamed", () => {
    const existing = { ...incoming, title: "Old Auto", titleAuto: true } as ChatSession
    const merged = mergeImportedSession({ ...incoming, title: "New Auto" }, existing)
    expect(merged.title).toBe("New Auto")
  })
})

describe("applyImportedMerged", () => {
  it("returns zero counts for empty input", async () => {
    expect(await applyImportedMerged([])).toEqual({ sessions: 0, messages: 0 })
  })

  it("writes a fresh import", async () => {
    const counts = await applyImportedMerged([makeConv("import:codex:s1")])
    expect(counts).toEqual({ sessions: 1, messages: 2 })
    const db = getDb()
    expect(await db.sessions.count()).toBe(1)
    expect(await db.messages.count()).toBe(2)
  })

  it("moves imported inline images into the media store and maintains authorization refs", async () => {
    const conversation = makeConv("import:codex:media", {}, [])
    conversation.messages = [
      {
        id: "import:codex:media:m0",
        sessionId: conversation.session.id,
        role: "user",
        parts: [
          {
            type: "file",
            url: "data:image/png;base64,aGVsbG8=",
            mediaType: "image/png",
          },
        ] as StoredMessage["parts"],
        createdAt: 1000,
      },
    ]

    await applyImportedMerged([conversation])

    const db = getDb()
    const stored = await db.messages.get("import:codex:media:m0")
    const ref = (stored?.parts[0] as { url?: string } | undefined)?.url
    expect(isMediaRef(ref)).toBe(true)
    expect(await db.messageMedia.count()).toBe(1)
    await expect(
      db.messageMediaRefs.get(["import:codex:media:m0", parseMediaRef(ref!)!])
    ).resolves.toMatchObject({
      sessionId: "import:codex:media",
    })
    await expect(db.sessions.get("import:codex:media")).resolves.toMatchObject({
      transcriptRevision: 1,
    })
  })

  it("re-import of a continued session preserves sdkSessionId + decorations + the user's added turn", async () => {
    const db = getDb()
    // First import.
    await applyImportedMerged([makeConv("import:codex:s1")])
    // Simulate a continuation: SDK link captured, user pinned + foldered it, and
    // a new turn was appended with a normal (non `:m`) id.
    await db.sessions.update("import:codex:s1", {
      engineSession: { engine: "claude-agent-sdk", nativeId: "sdk-abc" },
      pinned: true,
      folderId: "f1",
    })
    await db.messages.put({
      id: "continuation-uuid",
      sessionId: "import:codex:s1",
      role: "user",
      parts: [{ type: "text", text: "keep going" }] as unknown as StoredMessage["parts"],
      createdAt: 5000,
    })
    // Re-import (e.g. fs-watch saw the source grow) — fresh skeleton, no sdkSessionId.
    const counts = await applyImportedMerged([
      makeConv("import:codex:s1", { updatedAt: 8000 }, ["hi", "yo", "third"]),
    ])
    expect(counts.sessions).toBe(1)

    const row = await db.sessions.get("import:codex:s1")
    expect(row?.engineSession?.nativeId).toBe("sdk-abc") // <-- resume link NOT clobbered
    expect(row?.pinned).toBe(true)
    expect(row?.folderId).toBe("f1")
    expect(row?.updatedAt).toBe(8000) // content refreshed
    // The user's appended turn survives; imported turns upsert by deterministic id.
    expect(await db.messages.get("continuation-uuid")).toBeTruthy()
    expect(await db.messages.get("import:codex:s1:m2")).toBeTruthy()
  })

  it("removes source-owned messages that disappeared after an upstream rewind", async () => {
    const db = getDb()
    await applyImportedMerged([makeConv("import:gemini-cli:rewind", {}, ["one", "two", "three"])])
    await db.messages.put({
      id: "local-continuation",
      sessionId: "import:gemini-cli:rewind",
      role: "user",
      parts: [{ type: "text", text: "local" }] as never,
      createdAt: 9000,
    })

    await applyImportedMerged([makeConv("import:gemini-cli:rewind", {}, ["one"])])

    expect(
      (await db.messages.where("sessionId").equals("import:gemini-cli:rewind").toArray()).map(
        (message) => message.id
      )
    ).toEqual(["import:gemini-cli:rewind:m0", "local-continuation"])
    expect(await db.chatSearchText.get("import:gemini-cli:rewind:m2")).toBeUndefined()
  })

  it("prunes stale ChatGPT branch replies and search text on overwrite re-import including legacy rows (D01)", async () => {
    const { parseChatGPT } = await import("./importers/chatgpt-import")
    const db = getDb()
    const makeBranchExport = (currentNode: "a1" | "a2") => [
      {
        id: "conv-branch-1",
        title: "Branching chat",
        create_time: 1_700_000_000,
        current_node: currentNode,
        mapping: {
          root: { id: "root", parent: null, children: ["u1"] },
          u1: {
            id: "u1",
            parent: "root",
            children: ["a1", "a2"],
            message: {
              id: "u1",
              author: { role: "user" },
              create_time: 1_700_000_001,
              content: { content_type: "text", parts: ["Question?"] },
            },
          },
          a1: {
            id: "a1",
            parent: "u1",
            children: [],
            message: {
              id: "a1",
              author: { role: "assistant" },
              create_time: 1_700_000_002,
              content: { content_type: "text", parts: ["First answer"] },
            },
          },
          a2: {
            id: "a2",
            parent: "u1",
            children: [],
            message: {
              id: "a2",
              author: { role: "assistant" },
              create_time: 1_700_000_003,
              content: { content_type: "text", parts: ["Revised answer"] },
            },
          },
        },
      },
    ]

    const first = await parseChatGPT(makeBranchExport("a1"), {})
    await applyImportedMerged(first, { conflictStrategy: "overwrite" })
    const sessionId = first[0]!.session.id
    const staleMsgId = first[0]!.messages[1]!.id
    await db.mentionLinks.put({ linkId: "stale-link", messageId: staleMsgId, sessionId } as never)
    // Simulate a legacy pre-marker row (no metadata.importSourceOwned) AND a local note.
    await db.messages.update(staleMsgId, { metadata: undefined })
    await db.messages.put({
      id: "local-user-note",
      sessionId,
      role: "user",
      parts: [{ type: "text", text: "Keep local note" }] as never,
      createdAt: 1_700_000_099_000,
    })

    const second = await parseChatGPT(makeBranchExport("a2"), {})
    await applyImportedMerged(second, { conflictStrategy: "overwrite" })

    const remaining = await db.messages.where("sessionId").equals(sessionId).toArray()
    const texts = remaining.map((m) => (m.parts[0] as { text?: string })?.text)
    expect(texts).toContain("Question?")
    expect(texts).toContain("Revised answer")
    expect(texts).toContain("Keep local note")
    expect(texts).not.toContain("First answer")
    expect(await db.chatSearchText.get(staleMsgId)).toBeUndefined()
    expect(await db.mentionLinks.where("messageId").equals(staleMsgId).count()).toBe(0)
    expect(await db.syncTombstones.get(["messages", staleMsgId])).toBeDefined()
  })

  it("does not duplicate live runtime turns from a native-bound watch echo", async () => {
    const id = "import:codex:live-native"
    const db = getDb()
    await applyImportedMerged([makeConv(id, {}, ["initial"])])
    await db.sessions.update(id, { importOwnership: "native-bound", importFrozen: true })
    await db.messages.put({
      id: "runtime-turn-2",
      sessionId: id,
      role: "assistant",
      parts: [{ type: "text", text: "runtime result" }],
      createdAt: 2000,
    } as StoredMessage)
    const result = await applyImportedMerged([makeConv(id, {}, ["initial", "runtime result"])])
    expect(result).toEqual({ sessions: 0, messages: 0 })
    expect(await db.messages.where("sessionId").equals(id).count()).toBe(2)
    expect((await db.sessions.get(id))?.importDiverged).toBeUndefined()
  })

  it("keeps legacy native-bound rows under runtime ownership without false divergence", async () => {
    const db = getDb()
    await applyImportedMerged([makeConv("import:codex:native", {}, ["one"])])
    await db.sessions.update("import:codex:native", {
      importFrozen: false,
      importOwnership: "native-bound",
    })

    const counts = await applyImportedMerged([
      makeConv("import:codex:native", { importOwnership: "source-mirror" }, ["one", "two"]),
    ])

    expect(counts).toEqual({ sessions: 0, messages: 0 })
    const session = await db.sessions.get("import:codex:native")
    expect(session).toMatchObject({ importOwnership: "native-bound" })
    expect(session?.importDiverged).toBeUndefined()
    expect(await db.messages.where("sessionId").equals("import:codex:native").count()).toBe(1)
  })

  it("ignores unchanged native-bound file-watch echoes without extra writes", async () => {
    const db = getDb()
    const sessionFields = {
      importSourceRevision: "rev-1",
      importRuntimeBinding: { nativeSessionId: "native-1", presetId: "codex" },
    }
    await applyImportedMerged([makeConv("import:codex:native-echo", sessionFields, ["one"])])
    await db.sessions.update("import:codex:native-echo", {
      importOwnership: "native-bound",
      importFrozen: false,
    })
    const before = await db.sessions.get("import:codex:native-echo")

    const counts = await applyImportedMerged([
      makeConv("import:codex:native-echo", { ...sessionFields, importOwnership: "source-mirror" }, [
        "one",
      ]),
    ])

    expect(counts).toEqual({ sessions: 0, messages: 0 })
    expect((await db.sessions.get("import:codex:native-echo"))?.transcriptRevision).toBe(
      before?.transcriptRevision
    )
  })

  it("treats explicit cognia-owned imports as frozen even without the legacy boolean", async () => {
    const db = getDb()
    await applyImportedMerged([makeConv("import:codex:owned", {}, ["one"])])
    await db.sessions.update("import:codex:owned", {
      importOwnership: "cognia-owned",
      importFrozen: false,
    })

    await applyImportedMerged([makeConv("import:codex:owned", {}, ["changed"])])

    expect(((await db.messages.get("import:codex:owned:m0")) as StoredMessage).parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: "one" })])
    )
    expect((await db.sessions.get("import:codex:owned"))?.importDiverged).toBe(true)
  })

  it("tombstones source-owned child sessions removed from a later graph snapshot", async () => {
    const rootId = "import:claude-code:root"
    const childId = "import:claude-code:child"
    await applyImportedMerged([
      makeConv(rootId, { importGraphRootId: rootId, importOwnership: "source-mirror" }),
      makeConv(childId, {
        kind: "subagent",
        parentSessionId: rootId,
        importGraphRootId: rootId,
        importOwnership: "source-mirror",
        importLifecycle: { status: "completed" },
        attachedChild: {
          parentSessionId: rootId,
          lifecycleOwnerSessionId: rootId,
          context: { mode: "none" },
          workspace: "shared",
          status: "running",
          createdAt: 1,
        },
      }),
    ])

    await applyImportedMerged([
      makeConv(rootId, { importGraphRootId: rootId, importOwnership: "source-mirror" }),
    ])

    const tombstone = await getDb().sessions.get(childId)
    expect(tombstone).toMatchObject({
      importTombstonedAt: expect.any(Number),
      archivedAt: expect.any(Number),
      importLifecycle: { status: "cancelled" },
      attachedChild: { status: "closed", updatedAt: expect.any(Number) },
    })

    await applyImportedMerged([
      makeConv(rootId, { importGraphRootId: rootId, importOwnership: "source-mirror" }),
      makeConv(childId, {
        kind: "subagent",
        parentSessionId: rootId,
        importGraphRootId: rootId,
        importOwnership: "source-mirror",
      }),
    ])
    expect((await getDb().sessions.get(childId))?.importTombstonedAt).toBeUndefined()
    expect((await getDb().sessions.get(childId))?.archivedAt).toBeUndefined()
  })

  it("skips a frozen session entirely (source diverged, Cognia owns it)", async () => {
    const db = getDb()
    await applyImportedMerged([makeConv("import:codex:s1")])
    await db.sessions.update("import:codex:s1", {
      importFrozen: true,
      title: "User owns this",
      titleAuto: false,
    })
    // Source changed on disk; re-import must be a no-op on this row.
    const counts = await applyImportedMerged([
      makeConv("import:codex:s1", { title: "Source Changed", updatedAt: 9999 }, [
        "a",
        "b",
        "c",
        "d",
      ]),
    ])
    expect(counts.sessions).toBe(0)
    expect(counts.messages).toBe(0)

    const row = await db.sessions.get("import:codex:s1")
    expect(row?.title).toBe("User owns this")
    expect(row?.updatedAt).not.toBe(9999)
    // No extra imported messages written.
    expect(await db.messages.where("sessionId").equals("import:codex:s1").count()).toBe(2)
  })

  it("processes a batch, skipping only the frozen members", async () => {
    const db = getDb()
    await applyImportedMerged([makeConv("import:codex:a"), makeConv("import:codex:b")])
    await db.sessions.update("import:codex:a", { importFrozen: true })

    const counts = await applyImportedMerged([
      makeConv("import:codex:a", { title: "changed-a" }),
      makeConv("import:codex:b", { title: "changed-b" }),
    ])
    expect(counts.sessions).toBe(1)
    expect((await db.sessions.get("import:codex:a"))?.title).toBe("Imported title")
    expect((await db.sessions.get("import:codex:b"))?.title).toBe("changed-b")
  })

  describe("search index projection (ADR-0099)", () => {
    it("projects imported messages so the history is findable by content", async () => {
      // The idle indexer only projects sessions the chat paths mark dirty, and
      // the lazy backfill is a one-way descending walk that latches `complete`.
      // So on an account whose walk had already finished, history imported
      // afterwards was invisible to global search forever.
      const db = getDb()
      await applyImportedMerged([makeConv("import:codex:s1", {}, ["find me", "sure"])])

      const rows = await db.chatSearchText.where("sessionId").equals("import:codex:s1").toArray()
      expect(rows.map((r) => r.text).sort()).toEqual(["find me", "sure"])
      expect(rows.every((r) => r.projectId === "")).toBe(true)
    })

    it("stamps the projection with the session's workspace", async () => {
      const db = getDb()
      const conv = makeConv("import:codex:s2", { projectId: "w1" }, ["scoped"])
      for (const message of conv.messages) message.projectId = "w1"
      await applyImportedMerged([conv])

      const rows = await db.chatSearchText.where("sessionId").equals("import:codex:s2").toArray()
      expect(rows).toHaveLength(1)
      expect(rows[0].projectId).toBe("w1")
    })

    it("writes no projection for a frozen session", async () => {
      const db = getDb()
      await applyImportedMerged([makeConv("import:codex:s3", {}, ["original"])])
      await db.sessions.update("import:codex:s3", { importFrozen: true })
      await db.chatSearchText.where("sessionId").equals("import:codex:s3").delete()

      await applyImportedMerged([makeConv("import:codex:s3", {}, ["source changed"])])
      expect(await db.chatSearchText.where("sessionId").equals("import:codex:s3").count()).toBe(0)
    })
  })
})

describe("frozen-source divergence (ADR-0062)", () => {
  it("detects same-count same-timestamp source rewrites", () => {
    const before = makeConv("import:codex:d0", {}, ["before"]).messages
    const after = makeConv("import:codex:d0", {}, ["after"]).messages
    expect(after).toMatchObject([{ id: before[0].id, createdAt: before[0].createdAt }])
    expect(importSourceDigest(after)).not.toBe(importSourceDigest(before))
  })

  it("records a digest of the source on every mirrored write", async () => {
    const conv = makeConv("import:codex:d1")
    await applyImportedMerged([conv])
    const row = await getDb().sessions.get("import:codex:d1")
    expect(row?.importSourceDigest).toBe(importSourceDigest(conv.messages, conv.session))
  })

  it("flags a frozen row whose source moved, without touching its transcript", async () => {
    await applyImportedMerged([makeConv("import:codex:d2", {}, ["hi", "yo"])])
    await getDb().sessions.update("import:codex:d2", { importFrozen: true })
    const before = await getDb().sessions.get("import:codex:d2")

    // The agent kept running on disk: one more turn.
    await applyImportedMerged([makeConv("import:codex:d2", {}, ["hi", "yo", "and more"])])

    const after = await getDb().sessions.get("import:codex:d2")
    expect(after?.importDiverged).toBe(true)
    expect(after?.importDivergedAt).toEqual(expect.any(Number))
    // Frozen still means frozen: the content the user owns is untouched.
    expect(after?.title).toBe(before?.title)
    expect(after?.transcriptRevision).toBe(before?.transcriptRevision)
    expect(await getDb().messages.where("sessionId").equals("import:codex:d2").count()).toBe(2)
  })

  it("does not flag a frozen row when the source has not moved", async () => {
    await applyImportedMerged([makeConv("import:codex:d3")])
    await getDb().sessions.update("import:codex:d3", { importFrozen: true })
    await applyImportedMerged([makeConv("import:codex:d3")])
    expect((await getDb().sessions.get("import:codex:d3"))?.importDiverged).toBeUndefined()
  })

  it("does not re-stamp the timestamp for the same unchanged divergence", async () => {
    await applyImportedMerged([makeConv("import:codex:d4", {}, ["a"])])
    await getDb().sessions.update("import:codex:d4", { importFrozen: true })
    await applyImportedMerged([makeConv("import:codex:d4", {}, ["a", "b"])])
    const first = (await getDb().sessions.get("import:codex:d4"))?.importDivergedAt

    await applyImportedMerged([makeConv("import:codex:d4", {}, ["a", "b"])])
    expect((await getDb().sessions.get("import:codex:d4"))?.importDivergedAt).toBe(first)
  })

  it("keeps an unacknowledged divergence across a later mirrored write", async () => {
    // A row can be un-frozen (a fresh import of a session the user abandoned);
    // the flag is Cognia's bookkeeping, not the source's, so a re-parse must not
    // silently clear a warning the user has not seen.
    await applyImportedMerged([makeConv("import:codex:d5")])
    await getDb().sessions.update("import:codex:d5", { importDiverged: true })
    await applyImportedMerged([makeConv("import:codex:d5", {}, ["hi", "yo", "more"])])
    expect((await getDb().sessions.get("import:codex:d5"))?.importDiverged).toBe(true)
  })

  it("establishes a baseline for a legacy frozen row before detecting later divergence", async () => {
    // Pre-existing installs have `importFrozen` but no `importSourceDigest`.
    // The first observation is a baseline, not evidence of divergence.
    const conv = makeConv("import:codex:d6")
    await getDb().sessions.put({ ...conv.session, importFrozen: true } as never)
    const baseline = makeConv("import:codex:d6", {}, ["hi", "yo", "more"])
    await applyImportedMerged([baseline])
    const observed = await getDb().sessions.get("import:codex:d6")
    expect(observed?.importSourceDigest).toBe(
      importSourceDigest(baseline.messages, baseline.session)
    )
    expect(observed?.importDiverged).toBeUndefined()

    await applyImportedMerged([makeConv("import:codex:d6", {}, ["hi", "yo", "more", "later"])])
    expect((await getDb().sessions.get("import:codex:d6"))?.importDiverged).toBe(true)
  })

  it("detects divergence when only structured canonical state (goals) changes (A27)", async () => {
    const base = makeConv("import:codex:d7")
    base.session.importCanonicalState = {
      goals: [{ goalId: "g1", description: "goal alpha", status: "active" }],
    }
    await applyImportedMerged([base])
    await getDb().sessions.update("import:codex:d7", {
      importFrozen: true,
      importOwnership: "cognia-owned",
    })

    const updated = makeConv("import:codex:d7")
    updated.session.importCanonicalState = {
      goals: [{ goalId: "g1", description: "goal beta", status: "active" }],
    }
    await applyImportedMerged([updated])
    expect((await getDb().sessions.get("import:codex:d7"))?.importDiverged).toBe(true)
  })

  it("does not tombstone existing children during a partial-graph (singleFile) update (A04)", async () => {
    const rootId = "import:codex:parent"
    const childId = "import:codex:child"
    await applyImportedMerged([
      makeConv(rootId, { importGraphRootId: rootId, importOwnership: "source-mirror" }),
      makeConv(childId, {
        kind: "subagent",
        parentSessionId: rootId,
        importGraphRootId: rootId,
        importOwnership: "source-mirror",
        importLifecycle: { status: "completed" },
      }),
    ])

    // Single-file watch update omits the child — partialGraph must preserve it.
    await applyImportedMerged(
      [
        makeConv(rootId, { importGraphRootId: rootId, importOwnership: "source-mirror" }, [
          "hi",
          "yo",
          "more",
        ]),
      ],
      { partialGraph: true }
    )

    const child = await getDb().sessions.get(childId)
    expect(child?.importTombstonedAt).toBeUndefined()
    expect(child?.archivedAt).toBeUndefined()
    expect(child?.importLifecycle?.status).toBe("completed")

    // Single-file watch on the child itself preserves its parent importGraphRootId.
    await applyImportedMerged(
      [
        makeConv(
          childId,
          {
            kind: "subagent",
            parentSessionId: rootId,
            importGraphRootId: childId,
            importOwnership: "source-mirror",
          },
          ["child-1", "child-2"]
        ),
      ],
      { partialGraph: true }
    )
    expect((await getDb().sessions.get(childId))?.importGraphRootId).toBe(rootId)
  })

  it("reconciles message and search projectId to the existing session's workspace on cross-project re-import (A06)", async () => {
    const first = makeConv("import:codex:proj-split", { projectId: "proj-A" }, ["hello"])
    first.messages[0].projectId = "proj-A"
    await applyImportedMerged([first])

    const reimport = makeConv("import:codex:proj-split", { projectId: "proj-B", updatedAt: 5000 }, [
      "hello",
      "second",
    ])
    for (const m of reimport.messages) m.projectId = "proj-B"
    await applyImportedMerged([reimport])

    const db = getDb()
    const session = await db.sessions.get("import:codex:proj-split")
    const msgs = await db.messages.where("sessionId").equals("import:codex:proj-split").toArray()
    const searchRows = await db.chatSearchText
      .where("sessionId")
      .equals("import:codex:proj-split")
      .toArray()
    expect(session?.projectId).toBe("proj-A")
    expect(msgs.every((m) => m.projectId === "proj-A")).toBe(true)
    expect(searchRows.every((r) => r.projectId === "proj-A")).toBe(true)
  })

  it("skips write amplification and revision bump when re-importing an unchanged mirror (A24)", async () => {
    const conv = makeConv("import:codex:unchanged")
    const first = await applyImportedMerged([conv])
    expect(first).toEqual({ sessions: 1, messages: 2 })
    const rev1 = (await getDb().sessions.get("import:codex:unchanged"))?.transcriptRevision

    const second = await applyImportedMerged([conv])
    expect(second).toEqual({ sessions: 0, messages: 0, skipped: 1 })
    const rev2 = (await getDb().sessions.get("import:codex:unchanged"))?.transcriptRevision
    expect(rev2).toBe(rev1)
  })

  it("rejects stale older snapshots from overwriting newer committed mirrors (A29)", async () => {
    const newer = makeConv("import:codex:race", { updatedAt: 5000 }, ["newer turn"])
    await applyImportedMerged([newer], { sourceSnapshotAt: 2000 })

    const older = makeConv("import:codex:race", { updatedAt: 1000 }, ["stale turn"])
    const result = await applyImportedMerged([older], { sourceSnapshotAt: 1000 })
    expect(result).toEqual({ sessions: 0, messages: 0, skipped: 1 })
    const msgs = await getDb().messages.where("sessionId").equals("import:codex:race").toArray()
    expect(msgs).toHaveLength(1)
    expect((msgs[0].parts[0] as { text?: string }).text).toBe("newer turn")
  })

  it("marks only a source-mirror root still kept where it was missed (A10, EA48)", async () => {
    const at = (id: string, over: Partial<ChatSession> = {}) =>
      makeConv(`import:codex:${id}`, {
        importSource: "codex",
        importOwnership: "source-mirror",
        importLocator: `/codex/${id}.jsonl`,
        ...over,
      })
    await applyImportedMerged([
      at("gone"),
      at("owned", { importOwnership: "cognia-owned", importFrozen: true }),
      at("bound", { importOwnership: "native-bound" }),
      at("child", { parentSessionId: "import:codex:gone" }),
      at("moved", { importLocator: "/codex/archived/moved.jsonl" }),
      at("other", { importSource: "codex-fork" }),
    ])

    const marked = await markMissingImportRoots({
      sourceId: "codex",
      missing: ["gone", "owned", "bound", "child", "moved", "other", "never"].map((id) => ({
        id: `import:codex:${id}`,
        locator: `/codex/${id}.jsonl`,
      })),
    })

    expect(marked).toBe(1)
    const gone = await getDb().sessions.get("import:codex:gone")
    expect(gone?.importLifecycle).toMatchObject({ status: "interrupted", error: "source-deleted" })
    expect(gone?.importTombstonedAt).toEqual(expect.any(Number))
    for (const id of ["owned", "bound", "child", "moved", "other"]) {
      const row = await getDb().sessions.get(`import:codex:${id}`)
      expect(row?.importTombstonedAt).toBeUndefined()
    }
  })

  it("finds a source's root sessions without loading a single chat (EA93)", async () => {
    const read: string[] = []
    const reading = (row: ChatSession) => {
      read.push(row.id)
      return row
    }
    await applyImportedMerged([
      makeConv("import:codex:a", { importSource: "codex" }),
      makeConv("import:codex:a-child", {
        importSource: "codex",
        parentSessionId: "import:codex:a",
      }),
      makeConv("import:gemini-cli:g", { importSource: "gemini-cli" }),
      makeConv("chat-local"),
    ])
    getDb().sessions.hook("reading", reading)
    try {
      expect(await importedRootSessionIds("codex")).toEqual(["import:codex:a"])
    } finally {
      getDb().sessions.hook("reading").unsubscribe(reading)
    }
    expect(read).toEqual([])
  })

  describe("where a session was read", () => {
    const id = "import:codex:located"
    const read = (over: Partial<ChatSession> = {}) =>
      applyImportedMerged([makeConv(id, { importSource: "codex", ...over })])
    const locator = async () => (await getDb().sessions.get(id))?.importLocator

    it("follows an unchanged transcript to its new path without rewriting it", async () => {
      await read({ importLocator: "/codex/sessions/a.jsonl" })
      const before = await getDb().sessions.get(id)
      expect(await read({ importLocator: "/codex/archived_sessions/a.jsonl" })).toEqual({
        sessions: 0,
        messages: 0,
        skipped: 1,
      })
      expect(await getDb().sessions.get(id)).toEqual({
        ...before,
        importLocator: "/codex/archived_sessions/a.jsonl",
      })
    })

    it("stays when the session is read again as part of another one's graph", async () => {
      await read({ importLocator: "/codex/sessions/a.jsonl" })
      await read({ updatedAt: 9_999 })
      expect(await locator()).toBe("/codex/sessions/a.jsonl")
    })

    it("is dropped when a deleted session comes back from a picked copy", async () => {
      await read({ importLocator: "/codex/sessions/a.jsonl" })
      await markMissingImportRoots({
        sourceId: "codex",
        missing: [{ id, locator: "/codex/sessions/a.jsonl" }],
      })
      await read()
      expect((await getDb().sessions.get(id))?.importTombstonedAt).toBeUndefined()
      expect(await locator()).toBeUndefined()
    })

    it("belongs to the original, not to a duplicate", async () => {
      await read({ importLocator: "/codex/sessions/a.jsonl" })
      await applyImportedMerged(
        [makeConv(id, { importSource: "codex", importLocator: "/codex/sessions/a.jsonl" })],
        { conflictStrategy: "duplicate" }
      )
      const copy = (await getDb().sessions.toArray()).find((row) => row.id !== id)
      expect(copy?.id).toContain("_copy_")
      expect(copy).not.toHaveProperty("importLocator")
    })
  })

  it("aborts importSessions when the active account database changes between chunks (A05)", async () => {
    const rollout = (id: string) =>
      [
        { timestamp: "2026-01-01T00:00:00Z", type: "session_meta", payload: { id, cwd: "/repo" } },
        {
          timestamp: "2026-01-01T00:00:01Z",
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: id }] },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")

    const pickedFiles = [
      { name: "rollout-a.jsonl", path: "/a.jsonl", content: rollout("scope-a") },
      { name: "rollout-b.jsonl", path: "/b.jsonl", content: rollout("scope-b") },
    ]
    const input = {
      fs: {
        exists: async () => false,
        readDir: async () => [],
        stat: async () => ({ size: 0, isFile: true }),
        readTextFile: async () => "",
      },
      home: "",
      pickedFiles,
    }
    const refs = [
      { sourceId: "codex", originalSessionId: "scope-a", locator: "/a.jsonl" },
      { sourceId: "codex", originalSessionId: "scope-b", locator: "/b.jsonl" },
    ]
    const otherCipher = await AccountContentCipher.createForTesting(
      "switched-account-a05",
      "cognia-account-switched-account-a05-encrypted-v1"
    )
    let switched = false
    try {
      await expect(
        importSessions(refs, input, undefined, {
          chunkSize: 1,
          onProgress: ({ phase }) => {
            if (phase === "writing" && !switched) {
              switched = true
              activateAccountDatabase("switched-account-a05")
              activateAccountContentCipher(otherCipher)
            }
          },
        })
      ).rejects.toThrow()

      // The second account database must NEVER receive sessions from the
      // import that started under the initial database.
      expect(activeDatabaseName()).toBe("cognia-account-switched-account-a05-encrypted-v1")
      const secondDbSessions = await getDb().sessions.toArray()
      expect(secondDbSessions.filter((s) => s.id.startsWith("import:codex:"))).toHaveLength(0)
    } finally {
      __resetDbForTesting()
    }
  })
})

it("preserves imported personal message marks", async () => {
  const conv = makeConv("import:marked")
  const personalMarks = [{ person: { kind: "local-person" }, source: "google-docs", markedAt: 10 }]
  conv.messages[0].metadata = { personalMarks, personalMarkVersion: 1 }
  await applyImportedMerged([conv])
  const stale = makeConv("import:marked")
  await applyImportedMerged([stale])
  expect((await getDb().messages.get(conv.messages[0].id))?.metadata).toEqual({
    personalMarks,
    personalMarkVersion: 1,
  })
})

it.each([undefined, { note: "legacy" }])(
  "does not promote an existing legacy row during import (%j)",
  async (metadata) => {
    const conv = makeConv("import:legacy-version")
    await applyImportedMerged([conv])
    await getDb().messages.update(conv.messages[0].id, { metadata })
    conv.messages[0].metadata = { personalMarkVersion: 1 }
    await applyImportedMerged([conv])
    expect((await getDb().messages.get(conv.messages[0].id))?.metadata ?? {}).not.toHaveProperty(
      "personalMarkVersion"
    )
  }
)

describe("conflict strategies, target projectId, cancellation and media checks (F4 / F5 / F10)", () => {
  it("supports skip and duplicate (with remapped branch links) conflict strategies and applies projectId", async () => {
    const base = makeConv("s-conflict", {
      title: "Original",
      activeBranchByGroup: { g1: "s-conflict:m0" },
    })
    base.messages[0]!.metadata = { branchGroupId: "g1", branchIndex: 0 }
    base.messages[1]!.metadata = { branchOwnerId: "s-conflict:m0" }

    const first = await applyImportedMerged([base], {
      projectId: "proj-A",
      conflictStrategy: "skip",
    })
    expect(first).toEqual({ sessions: 1, messages: 2 })
    expect((await getDb().sessions.get("s-conflict"))?.projectId).toBe("proj-A")
    expect((await getDb().messages.get("s-conflict:m0"))?.projectId).toBe("proj-A")

    // Re-import with skip does not duplicate or overwrite.
    const skipped = await applyImportedMerged([base], {
      projectId: "proj-A",
      conflictStrategy: "skip",
    })
    expect(skipped).toEqual({ sessions: 0, messages: 0, skipped: 1 })

    // Re-import with duplicate mints a copy AND remaps branchOwnerId + activeBranchByGroup.
    const dup = await applyImportedMerged([base], {
      projectId: "proj-B",
      conflictStrategy: "duplicate",
    })
    expect(dup).toEqual({ sessions: 1, messages: 2 })
    const allSessions = await getDb().sessions.toArray()
    const copySession = allSessions.find((s) => s.id !== "s-conflict")!
    expect(copySession.projectId).toBe("proj-B")
    const copyMsgs = await getDb()
      .messages.where("sessionId")
      .equals(copySession.id)
      .sortBy("createdAt")
    expect(copySession.activeBranchByGroup?.g1).toBe(copyMsgs[0]!.id)
    expect(copyMsgs[1]!.metadata?.branchOwnerId).toBe(copyMsgs[0]!.id)
  })

  it("detects missing local cognia-media hashes before import (F4)", async () => {
    const { countMissingMediaRefs } = await import("./import-merge")
    const conv = makeConv("s-media-check")
    conv.messages[0]!.parts = [
      {
        type: "file",
        url: "cognia-media:sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        mediaType: "image/png",
      } as never,
    ]
    expect(await countMissingMediaRefs([conv])).toBe(1)
  })
})
