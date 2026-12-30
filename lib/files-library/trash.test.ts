import Dexie from "dexie"
import type { ChatSession } from "@cognia/agent-config-types"

jest.mock("@/lib/modules/ports", () => {
  const ports = jest.requireActual("@/lib/modules/ports")
  return {
    ...ports,
    readPort: (key: string) => (key === "artifact-installs" ? null : ports.readPort(key)),
  }
})

import {
  markLibraryItemOwned,
  restoreLibraryItems,
  trashLibraryItems,
  setLibraryItemFavorite,
} from "@/lib/db/files-library-items"
import { putLibraryAsset } from "@/lib/db/session-assets"
import { FILES_TRASH_RETENTION_MS } from "@/lib/db/files-library-types"
import {
  getRuntimeSnapshot,
  setRuntimeSnapshot,
  updateRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import { runFilesTrashPurge } from "./trash-purge-schedule"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import {
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
  DatabaseScopeChangedError,
  getDb,
} from "@/lib/db/schema"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  __resetAccountContentCipherForTesting,
} from "@/lib/accounts/content-cipher"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { MessageMediaRefRow } from "@/lib/db/message-media-refs"
import { claimMessageMedia, putMessageMedia, type MessageMediaRow } from "@/lib/db/message-media"
import type { LibraryItemRow } from "@/lib/db/files-library-types"
import { registerArtifactSources } from "@/lib/project/project-bucket-purge"
import { artifactFromRow } from "@/lib/db/artifact-types"

import {
  purgeTrashedItems,
  resolveTrashPurgeTargets,
  trashPurgeAction,
  type TrashPurgeTarget,
} from "./trash"

jest.setTimeout(30_000)
const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  await getDb().sessions.bulkPut(
    ["s1"].map((id) => ({ id, title: id, createdAt: 1, updatedAt: 1 }) as ChatSession)
  )
})
afterAll(fixture.dispose)

function media(hash: string): MessageMediaRow {
  return {
    hash,
    mediaType: "image/png",
    width: 1,
    height: 1,
    blob: new Blob([hash], { type: "image/png" }),
    byteSize: hash.length,
    createdAt: 1,
    lastUsedAt: 1,
  }
}

function target(overrides: Partial<TrashPurgeTarget>): TrashPurgeTarget {
  return {
    key: "artifact:a1",
    kind: "artifact",
    sourceId: "a1",
    ownedByFiles: false,
    trashedAt: 1,
    originAlive: true,
    ...overrides,
  }
}

describe("trashPurgeAction", () => {
  it("deletes what Files owns, retires what lives elsewhere, and drops orphans", () => {
    expect(trashPurgeAction(target({ ownedByFiles: true, originAlive: true }))).toBe("delete-owned")
    expect(trashPurgeAction(target({ originAlive: true }))).toBe("retire")
    expect(trashPurgeAction(target({ originAlive: false }))).toBe("delete-orphan")
  })
})

async function storeSource(kind: "artifact" | "canvas", id: string, sessionId?: string) {
  const db = getDb()
  const base = { id, title: id, content: id, createdAt: 1, updatedAt: 1 }
  if (kind === "artifact") {
    await db.artifacts.put({
      ...base,
      sessionId: sessionId!,
      messageId: id,
      type: "html",
      version: 1,
    })
    await db.artifactVersions.put({ id, artifactId: id, content: id, version: 1, createdAt: 1 })
    await db.artifactPublications.put({
      publicationId: id,
      artifactId: id,
      title: id,
      content: id,
      kind: "html",
      sourceVersion: 1,
      digest: "a".repeat(64),
      hostBuild: "test",
      createdAt: 1,
    })
  } else {
    await db.canvasDocuments.put({ ...base, sessionId, type: "text", language: "markdown" })
    await db.canvasVersions.put({ ...base, documentId: id })
    await db.canvasSessions.put({
      id,
      documentId: id,
      ownerId: "owner",
      createdAt: 1,
      updatedAt: 1,
      isActive: false,
      permissions: { canEdit: true, canComment: true, canShare: true, canExport: true },
    })
    const comment = {
      id,
      authorId: "owner",
      authorName: "Owner",
      content: "text",
      createdAt: 1,
      reactions: [],
    }
    await db.contextComments.put({
      ...comment,
      resourceKind: "canvas-document",
      resourceId: id,
      anchor: { kind: "resource" },
    })
    await db.canvasComments.put({
      ...comment,
      documentId: id,
      range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
    })
  }
}

async function expectStoredSources(kind: "artifact" | "canvas", ids: string[]) {
  const db = getDb()
  const tables =
    kind === "artifact"
      ? [db.artifacts, db.artifactVersions, db.artifactPublications]
      : [
          db.canvasDocuments,
          db.canvasVersions,
          db.contextComments,
          db.canvasComments,
          db.canvasSessions,
        ]
  for (const table of tables) {
    expect([table.name, (await table.toCollection().primaryKeys()).sort()]).toEqual([
      table.name,
      ids,
    ])
  }
}

describe("purgeTrashedItems", () => {
  it.each([false, true])(
    "T004 clears only the store identity selected by the committed purge (replaced=%s)",
    async (replaced) => {
      const db = getDb()
      const { useArtifactStore } = await import("@/stores/artifact/artifact-store")
      const previous = useArtifactStore.getState()
      const id = "loaded"
      await storeSource("artifact", id, "gone")
      const artifact = artifactFromRow((await db.artifacts.get(id))!)
      const replacement = { ...artifact, sessionId: "s1", title: "replaced" }
      useArtifactStore.setState({ artifacts: { [id]: artifact } })
      registerArtifactSources(
        () => useArtifactStore.getState().artifacts,
        () => useArtifactStore.getState().canvasDocuments
      )
      const change = () => {
        if (replaced) useArtifactStore.setState({ artifacts: { [id]: replacement } })
      }
      db.artifacts.hook("deleting", change)
      try {
        const rows = await trashLibraryItems([{ kind: "artifact", sourceId: id }])
        const targets = await resolveTrashPurgeTargets(rows)
        expect(await purgeTrashedItems(targets)).toEqual({ deleted: 1, retired: 0 })
        expect(useArtifactStore.getState().artifacts[id]).toBe(replaced ? replacement : undefined)
      } finally {
        db.artifacts.hook("deleting").unsubscribe(change)
        useArtifactStore.setState(previous, true)
      }
    }
  )

  it("T004 rolls back library rows and all source cascades if a child delete fails", async () => {
    const db = getDb()
    await storeSource("artifact", "saved", "gone")
    await storeSource("canvas", "saved", "gone")
    const rows = await trashLibraryItems([
      { kind: "artifact", sourceId: "saved", originSessionId: "gone" },
      { kind: "canvas", sourceId: "saved", originSessionId: "gone" },
    ])
    const targets = await resolveTrashPurgeTargets(rows)
    const deleteOrphanSource = jest.fn()
    const fail = () => {
      throw new Error("canvas child refused")
    }
    db.canvasSessions.hook("deleting", fail)
    try {
      await expect(purgeTrashedItems(targets, { deleteOrphanSource })).rejects.toThrow(
        "canvas child refused"
      )
    } finally {
      db.canvasSessions.hook("deleting").unsubscribe(fail)
    }
    expect(deleteOrphanSource).not.toHaveBeenCalled()
    expect(await db.libraryItems.toArray()).toEqual(rows)
    await expectStoredSources("artifact", ["saved"])
    await expectStoredSources("canvas", ["saved"])
  })

  it.each(["cancel", "host", "transient-host", "route"])(
    "T004 rolls back the in-flight batch if purge authority changes during the last delete (%s)",
    async (reason) => {
      const db = getDb()
      await storeSource("artifact", "saved", "gone")
      await storeSource("canvas", "saved", "gone")
      const rows = await trashLibraryItems([
        { kind: "artifact", sourceId: "saved", originSessionId: "gone" },
        { kind: "canvas", sourceId: "saved", originSessionId: "gone" },
      ])
      const controller = new AbortController()
      let paired = false
      const initial = getRuntimeSnapshot()
      const change = () => {
        if (reason === "cancel") controller.abort(new Error("execution stopped"))
        if (reason === "host") paired = true
        if (reason === "transient-host") {
          paired = true
          updateRuntimeSnapshot({
            connectionState: initial.connectionState === "online" ? "offline" : "online",
          })
          paired = false
          setRuntimeSnapshot(initial)
        }
        if (reason === "route") setActiveRuntimeTargetContext("test-account", "remote-host")
      }
      db.canvasDocuments.hook("deleting", change)
      try {
        const result = runFilesTrashPurge({
          signal: controller.signal,
          hostOwnsData: () => paired,
          now: () => Date.now() + FILES_TRASH_RETENTION_MS,
        })
        if (reason === "host" || reason === "transient-host") {
          await expect(result).resolves.toEqual({
            expired: 2,
            deleted: 0,
            retired: 0,
            skipped: "host-owned",
          })
        } else {
          await expect(result).rejects.toThrow(
            reason === "cancel" ? "execution stopped" : "ownership changed"
          )
        }
        expect(await db.libraryItems.toArray()).toEqual(rows)
        await expectStoredSources("artifact", ["saved"])
        await expectStoredSources("canvas", ["saved"])
      } finally {
        db.canvasDocuments.hook("deleting").unsubscribe(change)
        setRuntimeSnapshot(initial)
        clearActiveRuntimeTargetContext()
      }
    }
  )

  it("T004 finishes committed store cleanup on late cancellation without reading the next batch", async () => {
    const db = getDb()
    const { useArtifactStore } = await import("@/stores/artifact/artifact-store")
    const previous = useArtifactStore.getState()
    const controller = new AbortController()
    await storeSource("artifact", "saved", "gone")
    const loaded = artifactFromRow((await db.artifacts.get("saved"))!)
    useArtifactStore.setState({ artifacts: { saved: loaded } })
    registerArtifactSources(() => useArtifactStore.getState().artifacts)
    const [first, second] = await trashLibraryItems([
      { kind: "artifact", sourceId: "saved", originSessionId: "gone" },
      { kind: "artifact", sourceId: "later", originSessionId: "gone" },
    ])
    const afterCommit = () => {
      Dexie.currentTransaction!.on("complete", () => controller.abort(new Error("late stop")))
    }
    const next = jest.fn()
    db.artifacts.hook("deleting", afterCommit)
    try {
      await expect(
        runFilesTrashPurge({
          signal: controller.signal,
          now: () => Date.now() + FILES_TRASH_RETENTION_MS,
          hostOwnsData: () => false,
          listExpired: async function* () {
            yield [first!]
            next()
            yield [second!]
          },
        })
      ).rejects.toThrow("late stop")
      expect(next).not.toHaveBeenCalled()
      expect(useArtifactStore.getState().artifacts.saved).toBeUndefined()
      await expectStoredSources("artifact", [])
      expect(await db.libraryItems.toArray()).toEqual([second])
    } finally {
      db.artifacts.hook("deleting").unsubscribe(afterCommit)
      useArtifactStore.setState(previous, true)
    }
  })

  it("T004 sweeps expired rows in bounded batches without skipping equal timestamps", async () => {
    const db = getDb()
    await db.libraryItems.bulkPut(
      Array.from({ length: 135 }, (_, i) => ({
        key: "artifact:orphan-" + i,
        kind: "artifact" as const,
        sourceId: "orphan-" + i,
        originSessionId: "gone",
        trashedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }))
    )
    const batchSizes: number[] = []
    expect(
      await runFilesTrashPurge({
        hostOwnsData: () => false,
        resolveTargets: (rows) => {
          batchSizes.push(rows.length)
          return resolveTrashPurgeTargets(rows)
        },
      })
    ).toEqual({ expired: 135, deleted: 135, retired: 0 })
    expect(batchSizes).toEqual([64, 64, 7])
    expect(await db.libraryItems.count()).toBe(0)
  })

  it.each(["artifact", "canvas"] as const)(
    "T004 follows the durable %s owner for stale or missing Files origins, including restore",
    async (kind) => {
      const db = getDb()
      const targets = []
      for (const originSessionId of [undefined, "gone"]) {
        const sourceId = originSessionId ?? "missing"
        await storeSource(kind, sourceId, "s1")
        const rows = await trashLibraryItems([{ kind, sourceId, originSessionId }])
        const [restored] = await restoreLibraryItems([{ ...rows[0]!, originAlive: false }])
        expect(restored).toMatchObject({ originSessionId: "s1" })
        expect(restored!.folderId).toBeUndefined()
        await db.libraryItems.put(rows[0]!)
        targets.push(...(await resolveTrashPurgeTargets(rows)))
      }
      const deleteOrphanSource = jest.fn()
      expect(await purgeTrashedItems(targets, { deleteOrphanSource })).toEqual({
        deleted: 0,
        retired: 2,
      })
      expect(deleteOrphanSource).not.toHaveBeenCalled()
      await expectStoredSources(kind, ["gone", "missing"])
    }
  )

  it.each(["artifact", "canvas"] as const)(
    "T004 expires a cold %s and its durable children without a hydrated store",
    async (kind) => {
      const db = getDb()
      await storeSource(kind, "other", "s1")
      await storeSource(kind, "unloaded", "gone")
      await trashLibraryItems([{ kind, sourceId: "unloaded", originSessionId: "gone" }])
      expect(
        await runFilesTrashPurge({
          now: () => Date.now() + FILES_TRASH_RETENTION_MS,
          hostOwnsData: () => false,
        })
      ).toEqual({ expired: 1, deleted: 1, retired: 0 })
      expect(await db.libraryItems.get(kind + ":unloaded")).toBeUndefined()
      await expectStoredSources(kind, ["other"])
    }
  )

  it("T004 retires a manually created standalone artifact without destroying its versions or publication", async () => {
    const db = getDb()
    await storeSource("artifact", "manual", "standalone")
    await trashLibraryItems([{ kind: "artifact", sourceId: "manual" }])
    await expect(
      runFilesTrashPurge({
        hostOwnsData: () => false,
        now: () => Date.now() + FILES_TRASH_RETENTION_MS,
      })
    ).resolves.toEqual({ expired: 1, retired: 1, deleted: 0 })
    expect(await db.libraryItems.get("artifact:manual")).toMatchObject({
      hiddenAt: expect.any(Number),
    })
    await expectStoredSources("artifact", ["manual"])
  })

  it("T004 keeps installed artifacts and standalone canvas sources despite obsolete origins", async () => {
    const db = getDb()
    await storeSource("artifact", "app", "gone")
    await db.artifactAppInstalls.put({
      installId: "install",
      sessionId: "gone",
      artifactId: "app",
      publicationId: "app",
      state: "disabled",
      operationGeneration: 1,
      displayName: "App",
      icon: { kind: "tile", glyph: "A", background: "#123456" },
      createdAt: 1,
      updatedAt: 1,
    })
    await storeSource("canvas", "independent", "standalone")
    await storeSource("canvas", "unnamed")
    const rows = await trashLibraryItems([
      { kind: "artifact", sourceId: "app", originSessionId: "gone" },
      { kind: "canvas", sourceId: "independent", originSessionId: "gone" },
      { kind: "canvas", sourceId: "unnamed", originSessionId: "gone" },
    ])
    const deleteOrphanSource = jest.fn()
    expect(
      await purgeTrashedItems(await resolveTrashPurgeTargets(rows), { deleteOrphanSource })
    ).toEqual({
      deleted: 0,
      retired: 3,
    })
    expect(deleteOrphanSource).not.toHaveBeenCalled()
    await expectStoredSources("artifact", ["app"])
    await expectStoredSources("canvas", ["independent", "unnamed"])
    expect(await db.artifactAppInstalls.count()).toBe(1)
  })

  it("T004 retains a purge ticket if the source session disappears during selection", async () => {
    const db = getDb()
    await storeSource("artifact", "racing", "s1")
    const rows = await trashLibraryItems([
      { kind: "artifact", sourceId: "racing", originSessionId: "s1" },
    ])
    const targets = await resolveTrashPurgeTargets(rows)
    await db.sessions.delete("s1")
    expect(await purgeTrashedItems(targets)).toEqual({ deleted: 0, retired: 0 })
    expect(await db.libraryItems.get("artifact:racing")).toEqual(rows[0])
    expect(await purgeTrashedItems(await resolveTrashPurgeTargets(rows))).toEqual({
      deleted: 1,
      retired: 0,
    })
    await expectStoredSources("artifact", [])
  })

  it("T004 handles a first write that exists only in the live store", async () => {
    const rows = await trashLibraryItems([
      { kind: "artifact", sourceId: "pending", originSessionId: "old" },
      { kind: "canvas", sourceId: "pending", originSessionId: "old" },
    ])
    const pending = () => ({ pending: { sessionId: "s1" } })
    registerArtifactSources(pending, pending)
    try {
      const targets = await resolveTrashPurgeTargets(rows)
      expect(targets.map((entry) => entry.originAlive)).toEqual([true, true])
    } finally {
      registerArtifactSources(() => ({}))
    }
  })

  it("T004 revives a re-uploaded image while passive metadata changes leave Trash intact", async () => {
    const db = getDb()
    const image = { kind: "image" as const, sourceId: "same", mediaHash: "same" }
    await db.messageMedia.put(media("same"))
    await markLibraryItemOwned(image)
    await trashLibraryItems([image])
    await db.libraryItems.update("image:same", { trashedAt: 1 })
    const targets = await resolveTrashPurgeTargets(await db.libraryItems.toArray())
    expect((await setLibraryItemFavorite(image, true)).trashedAt).toBe(1)
    expect((await markLibraryItemOwned(image)).trashedAt).toBeUndefined()
    expect(await purgeTrashedItems(targets, {}, 1)).toEqual({ deleted: 0, retired: 0 })
    expect((await runFilesTrashPurge({ hostOwnsData: () => false })).expired).toBe(0)
    expect(await db.messageMedia.get("same")).toBeDefined()
  })
  it("T005 stops before resolving expired references in a different account", async () => {
    const row = (await trashLibraryItems([{ kind: "artifact", sourceId: "expired" }]))[0]
    const resolveTargets = jest.fn(async () => [])
    try {
      await expect(
        runFilesTrashPurge({
          hostOwnsData: () => false,
          listExpired: async () => {
            activateAccountDatabase("empty-purge-selection")
            return [row]
          },
          resolveTargets,
        })
      ).rejects.toBeInstanceOf(DatabaseScopeChangedError)
      expect(resolveTargets).not.toHaveBeenCalled()
    } finally {
      clearAccountDatabaseSelection()
    }
  })

  it("T005 stops before looking up source sessions after switching accounts", async () => {
    const db = getDb()
    const hash = "switch-lookup"
    await db.messageMedia.put(media(hash))
    await db.messageMediaRefs.put({ messageId: "m", sessionId: "s1", hash })
    const rows = await trashLibraryItems([{ kind: "image", sourceId: hash, mediaHash: hash }])
    const onRead = (row: MessageMediaRefRow) => {
      activateAccountDatabase("empty-lookup-selection")
      return row
    }
    db.messageMediaRefs.hook("reading", onRead)
    try {
      await expect(resolveTrashPurgeTargets(rows)).rejects.toBeInstanceOf(DatabaseScopeChangedError)
    } finally {
      db.messageMediaRefs.hook("reading").unsubscribe(onRead)
      clearAccountDatabaseSelection()
    }
  })

  it.each(["owned", "orphan", "retired"])(
    "T004 T005 keeps %s media collection in the releasing database when selection changes",
    async (action) => {
      const hash = "same-content"
      const image = { kind: "image" as const, sourceId: hash, mediaHash: hash }
      await getDb().messageMedia.put(media(hash))
      const account = "purge-origin-" + action
      activateAccountDatabase(account)
      const source = getDb()
      try {
        activateAccountContentCipher(
          await AccountContentCipher.createForTesting(account, activeDatabaseName())
        )
        await source.messageMedia.put(media(hash))
        if (action === "owned") await markLibraryItemOwned(image)
        if (action === "retired") {
          await source.sessions.put({
            id: "s1",
            title: "s1",
            createdAt: 1,
            updatedAt: 1,
          } as ChatSession)
          await source.messageMediaRefs.put({ messageId: "live", sessionId: "s1", hash })
        }
        await trashLibraryItems([image])
        source.messageMediaRefs.hook("deleting", clearAccountDatabaseSelection)
        const [result] = await Promise.allSettled([
          runFilesTrashPurge({
            now: () => Date.now() + FILES_TRASH_RETENTION_MS,
            hostOwnsData: () => false,
          }),
        ])
        expect(activeDatabaseName()).not.toBe(source.name)
        expect(await getDb().messageMedia.get(hash)).toBeDefined()
        expect(result).toMatchObject({
          status: "rejected",
          reason: expect.any(DatabaseScopeChangedError),
        })
        await source.open()
        expect(await source.libraryItems.get("image:" + hash)).toBeDefined()
        expect(await source.messageMedia.get(hash)).toBeDefined()
        expect(await source.messageMediaRefs.count()).toBe(action === "retired" ? 2 : 1)
      } finally {
        source.messageMediaRefs.hook("deleting").unsubscribe(clearAccountDatabaseSelection)
        clearAccountDatabaseSelection()
        await source.delete()
        __resetAccountContentCipherForTesting()
      }
    }
  )

  it.each(["original", "claim", "put", "later"] as const)(
    "T004 manually purges owned bytes only without a new message reservation (%s)",
    async (reservation) => {
      const db = getDb()
      const now = Date.now()
      const clock = jest.spyOn(Date, "now").mockReturnValue(now)
      try {
        const hash = "owned"
        const image = { kind: "image" as const, sourceId: hash, mediaHash: hash }
        await putMessageMedia({ ...media(hash), createdAt: now, lastUsedAt: now })
        await markLibraryItemOwned(image)
        const targets = await resolveTrashPurgeTargets(await trashLibraryItems([image]))
        if (reservation === "later") clock.mockReturnValue(now + 1)
        if (reservation === "claim") await claimMessageMedia(hash)
        if (reservation === "put" || reservation === "later") await putMessageMedia(media(hash))
        expect(await purgeTrashedItems(targets)).toEqual({ deleted: 1, retired: 0 })
        expect(await db.libraryItems.count()).toBe(0)
        expect(await db.messageMediaRefs.count()).toBe(0)
        expect(await db.messageMedia.count()).toBe(reservation === "original" ? 0 : 1)
      } finally {
        clock.mockRestore()
      }
    }
  )

  it.each(["owned", "orphan"])(
    "T004 preserves a new message claim on an expired %s image until its reference commits",
    async (action) => {
      const db = getDb()
      const hash = "reclaimed"
      const image = { kind: "image" as const, sourceId: hash, mediaHash: hash }
      await db.messageMedia.put(media(hash))
      if (action === "owned") await markLibraryItemOwned(image)
      await trashLibraryItems([image])
      await db.libraryItems.update("image:" + hash, { trashedAt: 1 })
      const outcome = await runFilesTrashPurge({
        hostOwnsData: () => false,
        resolveTargets: async (rows) => {
          const targets = await resolveTrashPurgeTargets(rows)
          await putMessageMedia(media(hash))
          return targets
        },
      })
      expect(outcome).toEqual({ expired: 1, deleted: 1, retired: 0 })
      expect(await db.messageMediaRefs.count()).toBe(0)
      await db.messageMediaRefs.put({ messageId: "sent", sessionId: "s1", hash })
      expect(await db.messageMedia.get(hash)).toMatchObject({ hash })
    }
  )

  it("keeps an orphan whose media is reattached after selection", async () => {
    const db = getDb()
    await db.messageMedia.put(media("orphan"))
    const targets = await resolveTrashPurgeTargets(
      await trashLibraryItems([{ kind: "image", sourceId: "orphan", mediaHash: "orphan" }])
    )
    expect(targets[0].originAlive).toBe(false)
    await db.messageMediaRefs.put({ messageId: "m-live", sessionId: "s1", hash: "orphan" })
    expect(await purgeTrashedItems(targets)).toEqual({ deleted: 0, retired: 0 })
    expect(await db.libraryItems.get(targets[0].key)).toMatchObject({
      trashedAt: targets[0].trashedAt,
    })
    expect(await db.messageMedia.get("orphan")).toBeDefined()
  })

  it("keeps a still-trashed row after its source changes workspace", async () => {
    const db = getDb()
    const targets = await resolveTrashPurgeTargets(
      await trashLibraryItems([
        { kind: "artifact", sourceId: "moved", originSessionId: "s1", projectId: "p1" },
      ])
    )
    await db.libraryItems.update(targets[0].key, { projectId: "p2" })
    expect(await purgeTrashedItems(targets)).toEqual({ deleted: 0, retired: 0 })
    expect(await db.libraryItems.get(targets[0].key)).toMatchObject({
      projectId: "p2",
      trashedAt: targets[0].trashedAt,
    })
  })

  it.each(["restore", "re-trash", "unchanged"])(
    "checks the selected trash entry at commit after %s",
    async (action) => {
      const db = getDb()
      const source = { kind: "upload" as const, sourceId: "u1" }
      const key = "upload:u1"
      await putLibraryAsset({
        assetId: "u1",
        now: 1,
        blob: new Blob(["spec body"], { type: "text/plain" }),
        filename: "spec.txt",
        mediaType: "text/plain",
        projectId: "p1",
      })
      await trashLibraryItems([source])
      const cutoff = Date.now() - FILES_TRASH_RETENTION_MS
      await db.libraryItems.update(key, { trashedAt: cutoff })
      const outcome = await runFilesTrashPurge({
        now: () => cutoff + FILES_TRASH_RETENTION_MS,
        hostOwnsData: () => false,
        resolveTargets: async (rows) => {
          const targets = await resolveTrashPurgeTargets(rows)
          if (action !== "unchanged") await restoreLibraryItems([{ ...source, originAlive: false }])
          if (action === "re-trash") await trashLibraryItems([source])
          return targets
        },
      })
      const kept = action !== "unchanged"
      expect(outcome).toEqual({ expired: 1, deleted: kept ? 0 : 1, retired: 0 })
      expect(Boolean(await db.libraryItems.get(key))).toBe(kept)
      expect(await db.messageMediaRefs.count()).toBe(kept ? 1 : 0)
      expect(await db.messageMedia.count()).toBe(kept ? 1 : 0)
      expect(await runFilesTrashPurge({ hostOwnsData: () => false })).toEqual({
        expired: 0,
        deleted: 0,
        retired: 0,
      })
    }
  )

  it("keeps restored live and orphan sources even if an old purge is replayed", async () => {
    const sources = [
      { kind: "artifact" as const, sourceId: "a1", originSessionId: "gone" },
      { kind: "canvas" as const, sourceId: "c1", originSessionId: "s1" },
    ]
    const rows = await trashLibraryItems(sources)
    const targets = await resolveTrashPurgeTargets(rows)
    await restoreLibraryItems(targets)
    const deleteOrphanSource = jest.fn()
    expect(await purgeTrashedItems(targets, { deleteOrphanSource })).toEqual({
      deleted: 0,
      retired: 0,
    })
    expect(deleteOrphanSource).not.toHaveBeenCalled()
    const restored = await getDb().libraryItems.toArray()
    expect(restored).toHaveLength(2)
    expect(restored.every((row) => !row.trashedAt && !row.hiddenAt)).toBe(true)
  })

  it("routes each target to its action and deletes orphaned sources", async () => {
    const deps = {
      deleteOwned: jest.fn(async () => undefined),
      retire: jest.fn(async () => []),
      deleteRows: jest.fn(async () => undefined),
      deleteOrphanSource: jest.fn(async () => undefined),
    }
    const targets = [
      target({ key: "upload:u1", kind: "upload", sourceId: "u1", ownedByFiles: true }),
      target({ key: "canvas:c1", kind: "canvas", sourceId: "c1", originAlive: true }),
      target({ key: "artifact:a1", originAlive: false }),
      target({ key: "image:h9", kind: "image", sourceId: "h9", originAlive: false }),
    ]
    await getDb().libraryItems.bulkPut(
      targets.map((item) => ({
        ...item,
        ownedByFiles: item.ownedByFiles || undefined,
        createdAt: 1,
        updatedAt: 1,
      }))
    )
    const outcome = await purgeTrashedItems(targets, deps)
    expect(outcome).toEqual({ deleted: 3, retired: 1 })
    expect(deps.deleteOwned).toHaveBeenCalledWith("upload:u1")
    expect(deps.retire).toHaveBeenCalledWith([{ kind: "canvas", sourceId: "c1" }])
    expect(deps.deleteOrphanSource).toHaveBeenCalledTimes(1)
    expect(deps.deleteOrphanSource).toHaveBeenCalledWith("artifact", "a1")
    expect(deps.deleteRows).toHaveBeenCalledWith(["artifact:a1", "image:h9"])
  })

  it("does nothing for an empty Trash", async () => {
    const deps = {
      deleteOwned: jest.fn(),
      retire: jest.fn(),
      deleteRows: jest.fn(),
      deleteOrphanSource: jest.fn(),
    }
    expect(await purgeTrashedItems([], deps)).toEqual({ deleted: 0, retired: 0 })
    expect(deps.retire).not.toHaveBeenCalled()
    expect(deps.deleteRows).not.toHaveBeenCalled()
  })
})

describe("resolveTrashPurgeTargets", () => {
  it("reads whether each row's source is still held outside Files", async () => {
    const db = getDb()
    await db.messageMedia.bulkPut([media("h1"), media("h2")])
    await db.messageMediaRefs.bulkPut([
      { messageId: "m1", sessionId: "s1", hash: "h1" },
      { messageId: "m2", sessionId: "gone", hash: "h2" },
    ])
    await setLibraryItemFavorite({ kind: "image", sourceId: "h2", mediaHash: "h2" }, true)
    await trashLibraryItems([
      { kind: "image", sourceId: "h1", mediaHash: "h1" },
      { kind: "image", sourceId: "h2", mediaHash: "h2" },
      { kind: "artifact", sourceId: "a-live", originSessionId: "s1" },
      { kind: "artifact", sourceId: "a-dead", originSessionId: "gone" },
      { kind: "canvas", sourceId: "c-standalone" },
      { kind: "session-upload", sourceId: "sha-gone" },
      // A workspace file follows its conversation; its disk is never touched.
      { kind: "workspace-file", sourceId: "w-live", originSessionId: "s1" },
      { kind: "workspace-file", sourceId: "w-dead", originSessionId: "gone" },
    ])
    const rows = (await db.libraryItems.toArray()) as LibraryItemRow[]
    const byKey = new Map(
      (await resolveTrashPurgeTargets(rows)).map((entry) => [entry.key, entry.originAlive])
    )
    expect(Object.fromEntries(byKey)).toEqual({
      "image:h1": true,
      "image:h2": false,
      "artifact:a-live": true,
      "artifact:a-dead": false,
      "canvas:c-standalone": true,
      "session-upload:sha-gone": false,
      "workspace-file:w-live": true,
      "workspace-file:w-dead": false,
    })
  })
})
