/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import {
  __resetDbForTesting,
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
  getDb,
  whenSeeded,
} from "./schema"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import {
  createEmptyHostStateSession,
  sessionStateChannel,
} from "@cognia/agent-config-types/host-state"
import {
  clearDraft,
  DRAFT_ATTACHMENT_QUOTA_BYTES,
  enforceDraftAttachmentQuota,
  countPendingChatDraftWrites,
  flushAllPendingDrafts,
  flushDebouncedDraftWrites,
  getDraft,
  HOME_COMPOSER_DRAFT_KEY,
  onDraftSettled,
  setDraft,
  setDraftDebounced,
  settleSentDraft,
  waitForDraftAttachments,
} from "./chat-drafts"

beforeEach(async () => {
  clearActiveRuntimeTargetContext()
  __resetRuntimeSnapshotForTesting()
  await getDb().delete()
  __resetDbForTesting()
  getDb()
  await whenSeeded()
})

afterEach(() => {
  clearActiveRuntimeTargetContext()
  __resetRuntimeSnapshotForTesting()
})

describe("chat-drafts", () => {
  it("preserves an optimistic draft before its parent session has been persisted", async () => {
    await setDraft("optimistic-session", "new conversation")
    expect(await getDb().sessions.get("optimistic-session")).toBeUndefined()
    expect((await getDraft("optimistic-session"))?.text).toBe("new conversation")
  })

  it("does not write a draft for a tombstoned missing session", async () => {
    await getDb().syncTombstones.put({ table: "sessions", id: "deleted-session", deletedAt: 1 })
    await setDraft("deleted-session", "late save")
    expect(await getDraft("deleted-session")).toBeNull()
  })

  it("refuses to acknowledge a share when its parent was deleted", async () => {
    await getDb().syncTombstones.put({ table: "sessions", id: "gone", deletedAt: 1 })
    await expect(setDraft("gone", "share", [], { requireStored: true })).rejects.toThrow("deleted")
    expect(await getDraft("gone")).toBeNull()
  })

  it("allows a recreated parent to own a draft despite an older tombstone", async () => {
    const sessionId = "recreated-session"
    await getDb().syncTombstones.put({ table: "sessions", id: sessionId, deletedAt: 1 })
    await getDb().sessions.put({
      id: sessionId,
      projectId: "p",
      kind: "direct",
      title: "recreated",
      createdAt: 2,
      updatedAt: 2,
    })
    await setDraft(sessionId, "new generation")
    expect((await getDraft(sessionId))?.text).toBe("new generation")
  })

  it("does not resurrect a draft whose session deletion commits during the save", async () => {
    const db = getDb()
    const sessionId = "delete-race"
    await db.sessions.put({
      id: sessionId,
      projectId: "p",
      kind: "direct",
      title: "delete",
      createdAt: 1,
      updatedAt: 1,
    })
    await setDraft(sessionId, "existing")
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const deletion = db.transaction(
      "rw",
      db.sessions,
      db.chatDrafts,
      db.syncTombstones,
      async () => {
        await db.sessions.delete(sessionId)
        await db.chatDrafts.delete(sessionId)
        await db.syncTombstones.put({ table: "sessions", id: sessionId, deletedAt: 2 })
        started()
        await Dexie.waitFor(gate)
      }
    )
    await ready
    const save = Dexie.ignoreTransaction(() => setDraft(sessionId, "late save"))
    release()
    await Promise.all([deletion, save])
    expect(await Dexie.ignoreTransaction(() => getDraft(sessionId))).toBeNull()
  })

  it("getDraft returns null when no row exists", async () => {
    expect(await getDraft("ses_missing")).toBeNull()
  })

  it("setDraft writes a row and getDraft retrieves it", async () => {
    await setDraft("ses_a", "hello")
    const row = await getDraft("ses_a")
    expect(row).not.toBeNull()
    expect(row?.text).toBe("hello")
    expect(row?.sessionId).toBe("ses_a")
    expect(typeof row?.updatedAt).toBe("number")
    expect(row!.updatedAt).toBeGreaterThan(0)
  })

  it("setDraft overwrites an existing row (upsert by sessionId)", async () => {
    await setDraft("ses_a", "first")
    await setDraft("ses_a", "second")
    const row = await getDraft("ses_a")
    expect(row?.text).toBe("second")
    const all = await getDb().chatDrafts.toArray()
    expect(all).toHaveLength(1)
  })

  it("increments the shared revision and records safe attachment references", async () => {
    await setDraft("ses_a", "first", [
      { name: "notes.md", mediaType: "text/markdown", size: 42, bytes: new Uint8Array([1]) },
    ])
    const first = await getDraft("ses_a")
    await new Promise((resolve) => setTimeout(resolve, 1))
    await setDraft("ses_a", "second", [])

    const second = await getDraft("ses_a")
    expect(second).toMatchObject({ attachmentRefs: [] })
    expect(second!.revision).toBe(first!.revision! + 1)
  })

  it("persists an attached draft action before keeping device-local attachment bytes", async () => {
    const accountId = "acct-draft"
    const targetId = "desktop-draft"
    const sessionId = "ses_attached"
    setActiveRuntimeTargetContext(accountId, targetId)
    setRuntimeSnapshot({
      target: { id: targetId, kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "offline",
      host: {
        compatible: true,
        operations: ["host_state_submit"],
        grants: [],
        hostStateScope: { accountId, runtimeTargetId: targetId },
      },
    })
    const channel = sessionStateChannel(targetId, sessionId)
    await getDb().hostStateChannels.put({
      channel,
      hostId: "host-draft",
      hostGeneration: 3,
      hostSeq: 4,
      revision: 5,
      digest: "digest",
      state: createEmptyHostStateSession(targetId, sessionId),
      updatedAt: 1,
    })
    const bytes = new Uint8Array([1, 2])

    await setDraft(sessionId, "shared", [
      {
        name: "note.txt",
        mediaType: "text/plain",
        size: 2,
        bytes,
        remoteDocument: injectedCloudProvenance,
      },
    ])

    const actionRow = (await getDb().mobileOutboundQueue.toArray()).find(
      (row) => row.protocol === "host-state"
    )
    expect(actionRow).toMatchObject({ status: "pending", baseRevision: 5 })
    expect(JSON.stringify(actionRow?.payload)).not.toMatch(
      /remoteDocument|private-account|authorizationEpoch|accountBinding/
    )
    expect(actionRow?.payload).toMatchObject({
      actions: [
        expect.objectContaining({
          action: {
            kind: "draft.replace",
            text: "shared",
            attachments: [{ name: "note.txt", mediaType: "text/plain", size: 2 }],
          },
        }),
      ],
    })
    expect(Object.values((await getDraft(sessionId))?.attachments?.[0]?.bytes ?? {})).toEqual([
      1, 2,
    ])

    await clearDraft(sessionId, { hostAlreadyCleared: true })
    expect(await getDb().mobileOutboundQueue.count()).toBe(1)

    // The local projection guard does not cancel an intent already persisted
    // for the Host to authorize against its own current state.
    await getDb().syncTombstones.put({ table: "sessions", id: sessionId, deletedAt: 2 })
    await setDraft(sessionId, "awaiting host decision")
    // Queued, and it replaces the earlier draft no Host has seen yet: a
    // `draft.replace` carries the whole draft, so only the latest one is sent.
    const queued = await getDb().mobileOutboundQueue.toArray()
    expect(queued).toHaveLength(1)
    expect(queued[0]?.payload).toMatchObject({
      actions: [
        expect.objectContaining({
          action: expect.objectContaining({
            kind: "draft.replace",
            text: "awaiting host decision",
          }),
        }),
      ],
    })
    expect(await getDraft(sessionId)).toBeNull()
  })

  it("continues the row's revision instead of regressing below a Host snapshot", async () => {
    // A Host snapshot projection advances the shared draft revision out of band.
    await getDb().chatDrafts.put({
      sessionId: "ses_a",
      text: "from mobile",
      updatedAt: 1,
      revision: 41,
    })

    // A purely local composer save must continue that sequence, never restart
    // from a clock reading that lands underneath it.
    await setDraft("ses_a", "typed locally")
    expect((await getDraft("ses_a"))?.revision).toBe(42)
  })

  it("does not reuse a revision across concurrent local saves", async () => {
    await setDraft("ses_a", "seed")
    await Promise.all([setDraft("ses_a", "one"), setDraft("ses_a", "two")])
    expect((await getDraft("ses_a"))?.revision).toBe(3)
  })

  it("does not consume a revision or block later saves after a failed transaction", async () => {
    await setDraft("ses_a", "existing")
    const failUpdate = () => {
      throw new Error("draft write failed")
    }
    getDb().chatDrafts.hook("updating", failUpdate)
    try {
      await expect(setDraft("ses_a", "failed")).rejects.toThrow("draft write failed")
    } finally {
      getDb().chatDrafts.hook("updating").unsubscribe(failUpdate)
    }
    expect((await getDraft("ses_a"))?.revision).toBe(1)
    await setDraft("ses_a", "retry")
    expect(await getDraft("ses_a")).toMatchObject({ text: "retry", revision: 2 })
  })

  it("setDraft keeps drafts isolated per sessionId", async () => {
    await setDraft("ses_a", "alpha")
    await setDraft("ses_b", "beta")
    expect((await getDraft("ses_a"))?.text).toBe("alpha")
    expect((await getDraft("ses_b"))?.text).toBe("beta")
  })

  it("setDraft with empty string clears the row", async () => {
    await setDraft("ses_a", "hello")
    expect(await getDraft("ses_a")).not.toBeNull()
    await setDraft("ses_a", "")
    expect(await getDraft("ses_a")).toBeNull()
  })

  it("setDraft round-trips attachment metadata", async () => {
    await setDraft("ses_a", "look at this", [
      { name: "shot.png", mediaType: "image/png", size: 1234 },
    ])
    const row = await getDraft("ses_a")
    expect(row?.text).toBe("look at this")
    expect(row?.attachments).toEqual([{ name: "shot.png", mediaType: "image/png", size: 1234 }])
  })

  it("setDraft keeps an attachment-only draft (empty text but staged files)", async () => {
    await setDraft("ses_a", "", [{ name: "a.png", mediaType: "image/png", size: 1 }])
    const row = await getDraft("ses_a")
    expect(row).not.toBeNull()
    expect(row?.text).toBe("")
    expect(row?.attachments).toHaveLength(1)
  })

  it("setDraft clears the row only when BOTH text and attachments are empty", async () => {
    await setDraft("ses_a", "hi", [{ name: "a.png", mediaType: "image/png", size: 1 }])
    await setDraft("ses_a", "", [])
    expect(await getDraft("ses_a")).toBeNull()
  })

  it("setDraft omits the attachments field for a text-only draft", async () => {
    await setDraft("ses_a", "just text")
    const row = await getDraft("ses_a")
    expect(row?.text).toBe("just text")
    expect(row?.attachments).toBeUndefined()
  })

  it("clearDraft removes the row", async () => {
    await setDraft("ses_a", "hello")
    await clearDraft("ses_a")
    expect(await getDraft("ses_a")).toBeNull()
  })

  it("clearDraft is a no-op for missing rows", async () => {
    await expect(clearDraft("ses_missing")).resolves.toBeUndefined()
  })

  it("clearDraft cancels a pending debounced write (no stale resurrection)", async () => {
    jest.useFakeTimers()
    try {
      setDraftDebounced("ses_a", "stale text", [], 500)
      // Clear before the debounce fires — must also cancel the pending timer,
      // otherwise the write lands after the delete and the draft reappears.
      await clearDraft("ses_a")
      jest.advanceTimersByTime(500)
      jest.useRealTimers()
      await flushDebouncedDraftWrites()
      expect(await getDraft("ses_a")).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })

  it("setDraftDebounced delays the write until flush", async () => {
    jest.useFakeTimers()
    try {
      setDraftDebounced("ses_a", "typing", [], 500)
      // Read the table, not `getDraft`: a read through the module fires a
      // pending save so it never sees a draft older than the last edit.
      expect(await getDb().chatDrafts.get("ses_a")).toBeUndefined()
      jest.advanceTimersByTime(499)
      await Promise.resolve()
      expect(await getDb().chatDrafts.get("ses_a")).toBeUndefined()
      jest.advanceTimersByTime(1)
      jest.useRealTimers()
      await flushDebouncedDraftWrites()
      const row = await getDraft("ses_a")
      expect(row?.text).toBe("typing")
    } finally {
      jest.useRealTimers()
    }
  })

  it("setDraftDebounced persists the attachments passed to the latest call", async () => {
    jest.useFakeTimers()
    try {
      setDraftDebounced(
        "ses_a",
        "caption",
        [{ name: "p.png", mediaType: "image/png", size: 9 }],
        500
      )
      jest.advanceTimersByTime(500)
      jest.useRealTimers()
      await flushDebouncedDraftWrites()
      const row = await getDraft("ses_a")
      expect(row?.attachments).toEqual([{ name: "p.png", mediaType: "image/png", size: 9 }])
    } finally {
      jest.useRealTimers()
    }
  })

  it("setDraftDebounced coalesces rapid calls into the latest value", async () => {
    jest.useFakeTimers()
    try {
      setDraftDebounced("ses_a", "v1", [], 500)
      jest.advanceTimersByTime(100)
      setDraftDebounced("ses_a", "v2", [], 500)
      jest.advanceTimersByTime(100)
      setDraftDebounced("ses_a", "v3", [], 500)
      jest.advanceTimersByTime(500)
      jest.useRealTimers()
      await flushDebouncedDraftWrites()
      const row = await getDraft("ses_a")
      expect(row?.text).toBe("v3")
    } finally {
      jest.useRealTimers()
    }
  })

  it("setDraftDebounced uses a per-session timer (separate sessions don't cross-cancel)", async () => {
    jest.useFakeTimers()
    try {
      setDraftDebounced("ses_a", "alpha", [], 500)
      setDraftDebounced("ses_b", "beta", [], 500)
      jest.advanceTimersByTime(500)
      jest.useRealTimers()
      await flushDebouncedDraftWrites()
      expect((await getDraft("ses_a"))?.text).toBe("alpha")
      expect((await getDraft("ses_b"))?.text).toBe("beta")
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("draft attachment binaries + quota", () => {
  it("does not restore a draft deleted while quota eviction is reading it", async () => {
    const db = getDb()
    const sessionId = "quota-race"
    await db.chatDrafts.put({
      sessionId,
      text: "old draft",
      updatedAt: 1,
      attachments: [
        {
          name: "file",
          mediaType: "image/png",
          size: DRAFT_ATTACHMENT_QUOTA_BYTES + 1,
          bytes: new Uint8Array([1]),
        },
      ],
    })
    let deletion: Promise<unknown> | undefined
    const scheduleDelete = (row: import("./chat-drafts").ChatDraftRow) => {
      if (row.sessionId === sessionId && !deletion) {
        deletion = Dexie.ignoreTransaction(() =>
          db.transaction("rw", db.chatDrafts, async () => {
            await db.chatDrafts.delete(sessionId)
          })
        )
      }
      return row
    }
    db.chatDrafts.hook("reading", scheduleDelete)
    try {
      await enforceDraftAttachmentQuota()
      expect(deletion).toBeDefined()
      await deletion
    } finally {
      db.chatDrafts.hook("reading").unsubscribe(scheduleDelete)
    }
    expect(await getDraft(sessionId)).toBeNull()
  })

  // A token payload. `size` is what the quota accounting reads (deliberately —
  // see `attachmentCacheBytes`), so a test can declare a huge attachment without allocating
  // one; the jest structuredClone polyfill is JSON-based and cannot survive a
  // multi-megabyte typed array.
  const bytesOf = () => new Uint8Array([1, 2, 3, 4])

  it("round-trips the binary and the cached extraction", async () => {
    await setDraft("ses_a", "note", [
      {
        name: "a.png",
        mediaType: "image/png",
        size: 64,
        bytes: bytesOf(),
        extractedText: "body",
        tokens: 7,
      },
    ])
    const row = await getDraft("ses_a")
    const att = row!.attachments![0]!
    expect(att.bytes).toBeDefined()
    expect(att.size).toBe(64)
    expect(att.extractedText).toBe("body")
    expect(att.tokens).toBe(7)
  })

  it("round-trips a video's sampling settings and keeps them off the wire", async () => {
    const videoSettings = {
      delivery: "storyboard" as const,
      strategy: "scene" as const,
      frameCount: 12,
      range: { startSec: 2, endSec: 8 },
    }
    await setDraft("ses_a", "", [
      { name: "clip.mp4", mediaType: "video/mp4", size: 64, bytes: bytesOf(), videoSettings },
    ])
    const row = await getDraft("ses_a")
    expect(row!.attachments![0]!.videoSettings).toEqual(videoSettings)
    // The shared projection carries names and sizes only.
    expect(row!.attachmentRefs).toEqual([{ name: "clip.mp4", mediaType: "video/mp4", size: 64 }])
  })

  it("round-trips an attachment's citation and keeps it off the wire", async () => {
    const citation = { kind: "doc" as const, id: "lark:doc_1", label: "Plan", raw: "@lark:doc_1" }
    await setDraft("ses_a", "", [
      { name: "Plan.md", mediaType: "text/markdown", size: 4, bytes: bytesOf(), citation },
    ])
    const row = await getDraft("ses_a")
    expect(row!.attachments![0]!.citation).toEqual(citation)
    expect(row!.attachmentRefs).toEqual([{ name: "Plan.md", mediaType: "text/markdown", size: 4 }])
  })

  it("does not deserialize the newly staged binary again to enforce the quota", async () => {
    const reads: string[] = []
    const observe = (row: import("./chat-drafts").ChatDraftRow) => {
      if (row?.attachments?.some((a) => a.bytes)) reads.push(row.sessionId)
      return row
    }
    getDb().chatDrafts.hook("reading", observe)
    try {
      await setDraft("incoming", "x", [
        { name: "file", mediaType: "image/png", size: 4, bytes: bytesOf() },
      ])
      expect(reads).not.toContain("incoming")
    } finally {
      getDb().chatDrafts.hook("reading").unsubscribe(observe)
    }
  })

  it("leaves everything alone while under the quota", async () => {
    await setDraft("ses_a", "x", [
      { name: "a.png", mediaType: "image/png", size: 8, bytes: bytesOf() },
    ])
    await enforceDraftAttachmentQuota()
    expect((await getDraft("ses_a"))!.attachments![0]!.bytes).toBeDefined()
  })

  it("evicts the oldest session's binaries first, keeping its metadata", async () => {
    const big = Math.ceil(DRAFT_ATTACHMENT_QUOTA_BYTES * 0.6)
    await setDraft("ses_old", "old", [
      { name: "old.png", mediaType: "image/png", size: big, bytes: bytesOf() },
    ])
    // Force a strictly later `updatedAt` so ordering is unambiguous.
    await getDb().chatDrafts.update("ses_old", { updatedAt: 1 })
    await setDraft("ses_new", "new", [
      { name: "new.png", mediaType: "image/png", size: big, bytes: bytesOf() },
    ])

    await enforceDraftAttachmentQuota()

    const oldRow = await getDraft("ses_old")
    const newRow = await getDraft("ses_new")
    // Oldest loses its binary but degrades to a reminder chip, not deletion.
    expect(oldRow!.attachments![0]!.bytes).toBeUndefined()
    expect(oldRow!.attachments![0]!.name).toBe("old.png")
    expect(oldRow!.attachments![0]!.size).toBe(big)
    expect(newRow!.attachments![0]!.bytes).toBeDefined()
  })

  it("prioritizes the session that was just written when older rows can free enough space", async () => {
    const big = Math.ceil(DRAFT_ATTACHMENT_QUOTA_BYTES * 0.6)
    await setDraft("ses_a", "a", [
      { name: "a.png", mediaType: "image/png", size: big, bytes: bytesOf() },
    ])
    await getDb().chatDrafts.update("ses_a", { updatedAt: 1 })
    // `setDraft` enforces the quota itself, protecting the row it just wrote.
    await setDraft("ses_b", "b", [
      { name: "b.png", mediaType: "image/png", size: big, bytes: bytesOf() },
    ])
    expect((await getDraft("ses_b"))!.attachments![0]!.bytes).toBeDefined()
    expect((await getDraft("ses_a"))!.attachments![0]!.bytes).toBeUndefined()
  })

  it("bounds one oversized draft while keeping its newest attachment and reminder metadata", async () => {
    const size = Math.ceil(DRAFT_ATTACHMENT_QUOTA_BYTES * 0.6)
    await setDraft("oversized", "keep text", [
      {
        name: "first.png",
        mediaType: "image/png",
        size,
        bytes: bytesOf(),
        extractedText: "old",
        ocrText: "ocr",
        tokens: 2,
      },
      { name: "last.png", mediaType: "image/png", size, bytes: bytesOf() },
    ])
    const row = (await getDraft("oversized"))!
    expect(row.text).toBe("keep text")
    expect(row.attachments![0]).toEqual({ name: "first.png", mediaType: "image/png", size })
    expect(row.attachments![1]!.bytes).toBeDefined()
  })

  it.each(["extractedText", "ocrText", "extractedContent"] as const)(
    "accounts for %s and drops derived caches together with evicted bytes",
    async (field) => {
      const derived = {
        attachmentId: "a",
        contentHash: "a".repeat(64),
        status: "ready" as const,
        processor: { id: "parser", version: "1" },
        segments: [
          {
            id: "s",
            text: "derived evidence",
            locator: { type: "text" as const, start: 0, end: 16 },
            derivation: "text" as const,
          },
        ],
      }
      await setDraft("cached", "note", [
        {
          name: "file.txt",
          mediaType: "text/plain",
          size: DRAFT_ATTACHMENT_QUOTA_BYTES - 1,
          bytes: bytesOf(),
          [field]: field === "extractedContent" ? derived : "cached text",
        },
      ])
      expect((await getDraft("cached"))!.attachments![0]).toEqual({
        name: "file.txt",
        mediaType: "text/plain",
        size: DRAFT_ATTACHMENT_QUOTA_BYTES - 1,
      })
    }
  )

  it("enforces the combined budget when saving extraction caches without source bytes", async () => {
    await setDraft("older", "old", [
      {
        name: "large.bin",
        mediaType: "application/octet-stream",
        size: DRAFT_ATTACHMENT_QUOTA_BYTES - 10,
        bytes: bytesOf(),
      },
    ])
    await setDraft("cache-only", "new", [
      {
        name: "document.txt",
        mediaType: "text/plain",
        size: 0,
        extractedText: "Cached extraction with no recoverable binary",
      },
    ])
    expect((await getDraft("older"))!.attachments![0]!.bytes).toBeUndefined()
    expect((await getDraft("cache-only"))!.attachments![0]!.extractedText).toBeDefined()
  })

  it("rolls back eviction of earlier drafts if the incoming write fails", async () => {
    const big = Math.ceil(DRAFT_ATTACHMENT_QUOTA_BYTES * 0.8)
    const files = [{ name: "image.png", mediaType: "image/png", size: big, bytes: bytesOf() }]
    await setDraft("earlier", "old", files)
    const table = getDb().chatDrafts
    const put = table.put.bind(table)
    const write = jest.spyOn(table, "put").mockImplementation((row) => {
      if (row.sessionId === "incoming") throw new Error("storage failure")
      return put(row)
    })
    try {
      await expect(setDraft("incoming", "new", files)).rejects.toThrow("storage failure")
      expect(write.mock.calls[0]?.[0]).toMatchObject({ sessionId: "earlier" })
    } finally {
      write.mockRestore()
    }
    expect((await getDraft("earlier"))?.attachments?.[0]?.bytes).toBeDefined()
    expect(await getDraft("incoming")).toBeNull()
  })

  it("rolls back an oversized draft write if quota eviction cannot be persisted", async () => {
    const write = jest
      .spyOn(getDb().chatDrafts, "put")
      .mockRejectedValueOnce(new Error("storage failure"))
    try {
      await expect(
        setDraft("oversized-failure", "new", [
          {
            name: "huge.bin",
            mediaType: "application/octet-stream",
            size: DRAFT_ATTACHMENT_QUOTA_BYTES + 1,
            bytes: bytesOf(),
          },
        ])
      ).rejects.toThrow("storage failure")
    } finally {
      write.mockRestore()
    }
    expect(await getDraft("oversized-failure")).toBeNull()
  })

  it("skips rows that carry no binary when freeing space", async () => {
    await setDraft("ses_meta", "meta-only", [{ name: "m.txt", mediaType: "text/plain", size: 3 }])
    const big = DRAFT_ATTACHMENT_QUOTA_BYTES + 1
    await setDraft("ses_big", "big", [
      { name: "b.png", mediaType: "image/png", size: big, bytes: bytesOf() },
    ])
    await enforceDraftAttachmentQuota()
    // The metadata-only row is untouched — there was nothing to reclaim.
    expect((await getDraft("ses_meta"))!.attachments![0]!.name).toBe("m.txt")
  })
})

describe("draft template binding", () => {
  const binding = {
    templateId: "user.chat.review",
    version: "1.2.0",
    params: { module: { kind: "text" as const, value: "login" } },
    insertedAt: 1,
  }

  it("stores the binding alongside the text", async () => {
    await setDraft("s-bind", "review {{module}}", [], { templateBinding: binding })

    await expect(getDraft("s-bind")).resolves.toMatchObject({ templateBinding: binding })
  })

  it("preserves the binding on a plain text save", async () => {
    // The composer's persist effect fires on every keystroke with text and
    // attachments only. If an omitted binding cleared, typing one character
    // would erase every parameter value in the draft.
    await setDraft("s-bind", "review {{module}}", [], { templateBinding: binding })
    await setDraft("s-bind", "review {{module}} now", [])

    await expect(getDraft("s-bind")).resolves.toMatchObject({
      text: "review {{module}} now",
      templateBinding: binding,
    })
  })

  it("clears the binding when explicitly passed null", async () => {
    await setDraft("s-bind", "review {{module}}", [], { templateBinding: binding })
    await setDraft("s-bind", "plain prose", [], { templateBinding: null })

    const row = await getDraft("s-bind")
    expect(row?.text).toBe("plain prose")
    expect(row?.templateBinding).toBeUndefined()
  })

  it("drops the binding with the row when the draft empties out", async () => {
    await setDraft("s-bind", "review {{module}}", [], { templateBinding: binding })
    await setDraft("s-bind", "", [])

    await expect(getDraft("s-bind")).resolves.toBeNull()
  })

  it("carries the binding through a debounced save", async () => {
    jest.useFakeTimers()
    try {
      setDraftDebounced("s-bind", "review {{module}}", [], 500, { templateBinding: binding })
      jest.advanceTimersByTime(500)
      jest.useRealTimers()
      await flushDebouncedDraftWrites()

      await expect(getDraft("s-bind")).resolves.toMatchObject({ templateBinding: binding })
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("draft context selections", () => {
  const chip = {
    kind: "entity" as const,
    entityKind: "session" as const,
    entityId: "sess_source",
    capturedAt: 1,
    title: "Sprint planning",
    snapshot: "snapshot body",
    comment: "",
    fingerprint: "v1",
  }

  it("stores the staged chips alongside the text", async () => {
    await setDraft("s-chip", "compare with this", [], { contextSelections: [chip] })

    await expect(getDraft("s-chip")).resolves.toMatchObject({
      contextSelections: [chip],
    })
  })

  it("keeps a chips-only draft — staged references are worth restoring too", async () => {
    await setDraft("s-chip", "", [], { contextSelections: [chip] })

    const row = await getDraft("s-chip")
    expect(row).not.toBeNull()
    expect(row?.text).toBe("")
    expect(row?.contextSelections).toEqual([chip])
  })

  it("preserves the list on a save that does not mention it", async () => {
    // Template binding's contract applies here too: an omitted option must not
    // erase what an earlier save stored.
    await setDraft("s-chip", "with chips", [], { contextSelections: [chip] })
    await setDraft("s-chip", "with chips, edited", [])

    await expect(getDraft("s-chip")).resolves.toMatchObject({
      contextSelections: [chip],
    })
  })

  it("clears the list when an empty one is passed", async () => {
    // The composer passes its live chip list on every save, so unstaging the
    // last chip has to actually clear the row — otherwise the chip resurrects
    // on the next reload.
    await setDraft("s-chip", "with chips", [], { contextSelections: [chip] })
    await setDraft("s-chip", "with chips", [], { contextSelections: [] })

    const row = await getDraft("s-chip")
    expect(row?.contextSelections).toBeUndefined()
  })

  it("clears the list when null is passed", async () => {
    await setDraft("s-chip", "with chips", [], { contextSelections: [chip] })
    await setDraft("s-chip", "with chips", [], { contextSelections: null })

    expect((await getDraft("s-chip"))?.contextSelections).toBeUndefined()
  })

  it("deletes the row once text, attachments AND chips are all empty", async () => {
    await setDraft("s-chip", "", [], { contextSelections: [chip] })
    expect(await getDraft("s-chip")).not.toBeNull()

    // Dropping the last chip with no text left empties the draft entirely.
    await setDraft("s-chip", "", [], { contextSelections: [] })
    expect(await getDraft("s-chip")).toBeNull()
  })

  it("carries the list through a debounced save", async () => {
    jest.useFakeTimers()
    try {
      setDraftDebounced("s-chip", "with chips", [], 500, { contextSelections: [chip] })
      jest.advanceTimersByTime(500)
      jest.useRealTimers()
      await flushDebouncedDraftWrites()

      await expect(getDraft("s-chip")).resolves.toMatchObject({
        contextSelections: [chip],
      })
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("draft folded links", () => {
  const links = { "svenstaro/genact": "https://github.com/svenstaro/genact" }

  it("stores the label → URL map alongside the text", async () => {
    await setDraft("s-link", "look at svenstaro/genact", [], { foldedLinks: links })

    await expect(getDraft("s-link")).resolves.toMatchObject({ foldedLinks: links })
  })

  it("preserves the map on a save that does not mention it", async () => {
    await setDraft("s-link", "look at svenstaro/genact", [], { foldedLinks: links })
    await setDraft("s-link", "look at svenstaro/genact now", [])

    await expect(getDraft("s-link")).resolves.toMatchObject({ foldedLinks: links })
  })

  it("clears the map when an empty one is passed", async () => {
    // The composer passes its live map on every save, so deleting the last link
    // has to actually clear the row — otherwise a stale label would expand into
    // a URL the user removed.
    await setDraft("s-link", "look at svenstaro/genact", [], { foldedLinks: links })
    await setDraft("s-link", "no links here", [], { foldedLinks: {} })

    const row = await getDraft("s-link")
    expect(row?.text).toBe("no links here")
    expect(row?.foldedLinks).toBeUndefined()
  })
})

const cloudProvenance = {
  v: 1 as const,
  providerId: "google" as const,
  resourceKind: "doc" as const,
  resourceId: "abcdefghijklmnop1234",
  url: "https://docs.google.com/document/d/abcdefghijklmnop1234/edit",
  title: "Plan",
  fetchedAt: 1,
  completeness: { status: "complete" as const },
}
const injectedCloudProvenance = {
  ...cloudProvenance,
  accountId: "private-account",
  authorizationEpoch: "private-epoch",
  accountBinding: { accountId: "private-account" },
}

it("restores draft provenance through its parser without a schema change", async () => {
  await setDraft("provenance-draft", "", [
    {
      name: "Plan.md",
      mediaType: "text/markdown",
      size: 4,
      bytes: new Uint8Array([1, 2]),
      remoteDocument: injectedCloudProvenance,
      citation: { kind: "doc", id: "google:doc" },
    },
  ])
  expect((await getDraft("provenance-draft"))?.attachments?.[0]).toMatchObject({
    remoteDocument: cloudProvenance,
    citation: { kind: "doc", id: "google:doc" },
  })
  expect(JSON.stringify((await getDraft("provenance-draft"))?.attachments)).not.toMatch(
    /private-account|authorizationEpoch|accountBinding/
  )
})

describe("draft folded pastes", () => {
  const pasted = { "[Pasted 5 lines #0]": "a\nb\nc\nd\ne" }

  it("stores the placeholder → body map alongside the text (F01)", async () => {
    await setDraft("s-paste", "see [Pasted 5 lines #0]", [], { pastedBlocks: pasted })

    await expect(getDraft("s-paste")).resolves.toMatchObject({ pastedBlocks: pasted })
  })

  it("preserves the map on a save that does not mention it, clears it on an empty one", async () => {
    await setDraft("s-paste", "see [Pasted 5 lines #0]", [], { pastedBlocks: pasted })
    await setDraft("s-paste", "see [Pasted 5 lines #0] now", [])
    await expect(getDraft("s-paste")).resolves.toMatchObject({ pastedBlocks: pasted })

    await setDraft("s-paste", "no paste", [], { pastedBlocks: {} })
    expect((await getDraft("s-paste"))?.pastedBlocks).toBeUndefined()
  })
})

describe("draft write ordering", () => {
  it("a read fires a debounced save that has not fired yet (F16)", async () => {
    await setDraft("ses_a", "stored")
    setDraftDebounced("ses_a", "typed just now", [], 60_000)

    expect((await getDraft("ses_a"))?.text).toBe("typed just now")
  })

  it("a direct write supersedes an older debounced save", async () => {
    jest.useFakeTimers()
    try {
      setDraftDebounced("ses_a", "older edit", [], 500)
      const direct = setDraft("ses_a", "newer direct write")
      jest.advanceTimersByTime(500)
      jest.useRealTimers()
      await direct
      await flushDebouncedDraftWrites()
      expect((await getDraft("ses_a"))?.text).toBe("newer direct write")
    } finally {
      jest.useRealTimers()
    }
  })

  it("reports a debounced save that fails to reach storage (F11)", async () => {
    const onError = jest.fn()
    const fail = () => {
      throw new Error("disk full")
    }
    getDb().chatDrafts.hook("creating", fail)
    try {
      setDraftDebounced("ses_err", "unsaved", [], 0, { onError })
      await new Promise((resolve) => setTimeout(resolve, 5))
      await flushDebouncedDraftWrites()
    } finally {
      getDb().chatDrafts.hook("creating").unsubscribe(fail)
    }
    expect(onError).toHaveBeenCalledTimes(1)
  })
})

describe("welcome composer draft", () => {
  it("is stored locally and never queued for a Host (F11)", async () => {
    const accountId = "acct-home"
    const targetId = "desktop-home"
    setActiveRuntimeTargetContext(accountId, targetId)
    setRuntimeSnapshot({
      target: { id: targetId, kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "offline",
      host: { compatible: true, operations: ["host_state_submit"], grants: [] },
    })

    await setDraft(HOME_COMPOSER_DRAFT_KEY, "first question")
    expect((await getDraft(HOME_COMPOSER_DRAFT_KEY))?.text).toBe("first question")
    await clearDraft(HOME_COMPOSER_DRAFT_KEY)

    expect(await getDraft(HOME_COMPOSER_DRAFT_KEY)).toBeNull()
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  })
})

describe("settleSentDraft", () => {
  const png = { name: "a.png", mediaType: "image/png", size: 3 }

  it("removes exactly what a send took and keeps a newer draft (F19)", async () => {
    await setDraft("ses_s", "written after reopening", [png])
    await settleSentDraft("ses_s", { text: "the sent message", attachments: [png] })

    const row = await getDraft("ses_s")
    expect(row?.text).toBe("written after reopening")
    expect(row?.attachments).toBeUndefined()
  })

  it("deletes the row once nothing but the sent content was in it", async () => {
    await setDraft("ses_s", "the sent message", [png])
    await settleSentDraft("ses_s", { text: "the sent message", attachments: [png] })

    expect(await getDraft("ses_s")).toBeNull()
  })

  it("takes out one stored attachment per sent one, matching by hash when both know it", async () => {
    const first = { ...png, hash: "h1" }
    const second = { ...png, hash: "h2" }
    await setDraft("ses_s", "", [first, second])
    await settleSentDraft("ses_s", { text: "", attachments: [second] })

    expect((await getDraft("ses_s"))?.attachments).toEqual([
      expect.objectContaining({ hash: "h1" }),
    ])
  })

  // C04: a send taken from a conversation the user then left settled only the
  // text and files. Its chips stayed in the stored draft and rode the next
  // message again when the conversation was reopened.
  it("takes the sent chips out of the stored draft and keeps newer ones", async () => {
    const sent = {
      kind: "entity",
      entityKind: "memory",
      entityId: "mem-1",
      title: "Prefers pnpm",
      snapshot: "prefers pnpm",
      comment: "",
      capturedAt: 1,
    } as const
    const repicked = { ...sent, snapshot: "prefers pnpm, always", capturedAt: 2 }
    const other = { ...sent, entityId: "mem-2", title: "Uses jest", snapshot: "jest" }
    await setDraft("ses_s", "", [], { contextSelections: [repicked as never, other as never] })
    await settleSentDraft("ses_s", {
      text: "",
      attachments: [],
      contextSelections: [sent as never, other as never],
    })
    // The re-picked chip is not the one that was sent; the other one was.
    expect((await getDraft("ses_s"))?.contextSelections).toEqual([repicked])
  })

  it("deletes the row once the sent text and chips were all it held", async () => {
    const chip = {
      kind: "entity",
      entityKind: "memory",
      entityId: "mem-1",
      title: "Prefers pnpm",
      snapshot: "prefers pnpm",
      comment: "",
      capturedAt: 1,
    } as const
    await setDraft("ses_s", "the sent message", [], { contextSelections: [chip as never] })
    await settleSentDraft("ses_s", {
      text: "the sent message",
      attachments: [],
      contextSelections: [{ ...chip, stale: true } as never],
    })
    expect(await getDraft("ses_s")).toBeNull()
  })

  it("tells listeners what was settled", async () => {
    const heard = jest.fn()
    const stop = onDraftSettled(heard)
    try {
      await settleSentDraft("ses_s", { text: "sent", attachments: [] })
    } finally {
      stop()
    }
    expect(heard).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "ses_s", sent: { text: "sent", attachments: [] } })
    )
  })
})

describe("database partitions", () => {
  it("drops a debounced save whose partition is no longer active (F15)", async () => {
    await setDraft("shared-id", "legacy draft")
    setDraftDebounced("shared-id", "edited in the legacy partition", [], 30)
    activateAccountDatabase("acct-drafts", "target-b")
    activateAccountContentCipher(
      await AccountContentCipher.createForTesting("acct-drafts", activeDatabaseName())
    )
    const accountDb = getDb()
    try {
      await new Promise((resolve) => setTimeout(resolve, 60))
      await flushDebouncedDraftWrites()
      expect(await accountDb.chatDrafts.get("shared-id")).toBeUndefined()
    } finally {
      lockAccountContentCipher()
      await accountDb.delete()
      clearAccountDatabaseSelection()
    }
    // Nor did it land late in the partition it came from.
    expect((await getDraft("shared-id"))?.text).toBe("legacy draft")
  })
})

describe("waitForDraftAttachments (durable acknowledgement)", () => {
  const photo = (bytes?: Uint8Array) => ({
    name: "photo-1-0.jpeg",
    mediaType: "image/jpeg",
    size: 3,
    ...(bytes ? { bytes } : {}),
  })
  const settledWithin = async (promise: Promise<boolean>) =>
    Promise.race([
      promise,
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 20)),
    ])

  it("resolves only once a committed write holds the attachment with its bytes", async () => {
    const leave = new AbortController()
    const durable = waitForDraftAttachments("ses_cam", ["photo-1-0.jpeg"], leave.signal)
    await setDraft("ses_cam", "", [photo()])
    expect(await settledWithin(durable)).toBe("pending")
    await setDraft("ses_cam", "", [photo(new Uint8Array([1, 2, 3]))])
    await expect(durable).resolves.toBe(true)
  })

  it("does not settle on a write for another conversation", async () => {
    const leave = new AbortController()
    const durable = waitForDraftAttachments("ses_cam", ["photo-1-0.jpeg"], leave.signal)
    await setDraft("ses_other", "", [photo(new Uint8Array([1]))])
    expect(await settledWithin(durable)).toBe("pending")
    leave.abort()
    await expect(durable).resolves.toBe(false)
  })

  it("settles once a stored attachment leaves the draft (sent or removed)", async () => {
    const leave = new AbortController()
    const durable = waitForDraftAttachments("ses_cam", ["photo-1-0.jpeg"], leave.signal)
    await setDraft("ses_cam", "caption", [photo()])
    expect(await settledWithin(durable)).toBe("pending")
    await clearDraft("ses_cam")
    await expect(durable).resolves.toBe(true)
  })

  it("ignores a stale empty save that deletes the row before the photo was stored", async () => {
    const leave = new AbortController()
    await setDraft("ses_cam", "old text")
    const durable = waitForDraftAttachments("ses_cam", ["photo-1-0.jpeg"], leave.signal)
    await setDraft("ses_cam", "")
    expect(await settledWithin(durable)).toBe("pending")
    leave.abort()
    await expect(durable).resolves.toBe(false)
  })

  it("on leave, lands the composer's pending save and judges the row it leaves", async () => {
    jest.useFakeTimers()
    try {
      const leave = new AbortController()
      const durable = waitForDraftAttachments("ses_cam", ["photo-1-0.jpeg"], leave.signal)
      setDraftDebounced("ses_cam", "", [photo(new Uint8Array([7]))], 500)
      jest.useRealTimers()
      leave.abort()
      await expect(durable).resolves.toBe(true)
      expect((await getDb().chatDrafts.get("ses_cam"))?.attachments?.[0]?.name).toBe(
        "photo-1-0.jpeg"
      )
    } finally {
      jest.useRealTimers()
    }
  })

  it("on leave without any save, keeps the acknowledgement withheld", async () => {
    const leave = new AbortController()
    const durable = waitForDraftAttachments("ses_cam", ["photo-1-0.jpeg"], leave.signal)
    leave.abort()
    await expect(durable).resolves.toBe(false)
  })

  it("reports pending debounced draft writes and flushes them on demand (HU-05)", async () => {
    setDraftDebounced("ses_flush", "unsaved text", [], 60_000)
    expect(countPendingChatDraftWrites()).toBeGreaterThanOrEqual(1)
    await flushAllPendingDrafts()
    expect(countPendingChatDraftWrites()).toBe(0)
    expect((await getDb().chatDrafts.get("ses_flush"))?.text).toBe("unsaved text")
  })
})
