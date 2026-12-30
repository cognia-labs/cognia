import Dexie from "dexie"
import type { ChatSession } from "@cognia/agent-config-types"
import { purgeTrashedItems, resolveTrashPurgeTargets } from "@/lib/files-library/trash"
import { CogniaDB, getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import {
  clearLibraryData,
  deleteLibraryItemRows,
  deleteLibraryItemsForProjectInTransaction,
  libraryProjectCascadeTables,
  deleteOwnedLibraryItem,
  getLibraryItem,
  LibraryItemError,
  libraryPinOwner,
  listKeptSourceIdsForSessions,
  listLibraryItems,
  preserveGeneratedVideoRecords,
  recordLibraryItemsShared,
  listTrashedLibraryItemsBefore,
  reconcileLibraryPins,
  restoreLibraryItems,
  retireTrashedLibraryItems,
  setLibraryItemDisplayName,
  setLibraryItemFavorite,
  setLibraryItemFolder,
  setLibraryItemsFavorite,
  setLibraryItemsFolder,
  setLibraryItemsTags,
  touchLibraryItemOpened,
  trashLibraryItems,
} from "./files-library-items"
import { createLibraryFolder, saveLibraryCollection } from "./files-library-folders"
import { ROOT_LIBRARY_FOLDER_ID } from "./files-library-types"
import { LIBRARY_REF_SESSION_ID } from "./message-media-refs"
import { putLibraryAsset, putSessionAsset } from "./session-assets"
import type { MediaGenerationJobRow } from "@/lib/ai/media/video-jobs/types"
import { bulkDeleteSessions } from "./sessions"
import type { MessageMediaRow } from "./message-media"

jest.setTimeout(30_000)
const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  await getDb().sessions.bulkPut(
    ["s1", "s2"].map((id) => ({ id, title: id, createdAt: 1, updatedAt: 1 }) as ChatSession)
  )
})
afterAll(fixture.dispose)

function media(hash: string, createdAt = 1): MessageMediaRow {
  return {
    hash,
    mediaType: "image/png",
    width: 1,
    height: 1,
    blob: new Blob([hash], { type: "image/png" }),
    byteSize: hash.length,
    createdAt,
    lastUsedAt: createdAt,
  }
}

const image = { kind: "image" as const, sourceId: "h1", originSessionId: "s1", mediaHash: "h1" }

async function pins() {
  return getDb().messageMediaRefs.where("sessionId").equals(LIBRARY_REF_SESSION_ID).toArray()
}

describe("keep state and pins", () => {
  beforeEach(async () => {
    await getDb().messageMedia.put(media("h1"))
    await getDb().messageMediaRefs.put({ messageId: "m1", sessionId: "s1", hash: "h1" })
  })

  it("checks the destination folder in the transaction that moves the items", async () => {
    const db = getDb()
    const folder = await createLibraryFolder({ name: "Destination" })
    const transactions: (typeof Dexie.currentTransaction)[] = []
    const destination = db.libraryFolders.hook("reading")
    const read = (row: typeof folder) => {
      transactions.push(Dexie.currentTransaction)
      return row
    }
    destination.subscribe(read)
    try {
      const [moved] = await setLibraryItemsFolder([image], folder.id)
      expect(moved.folderId).toBe(folder.id)
      expect(transactions).toHaveLength(1)
      expect(transactions[0]?.storeNames).toEqual(
        expect.arrayContaining(["libraryFolders", "libraryItems", "messageMediaRefs"])
      )
      expect(transactions[0]?.mode).toBe("readwrite")
    } finally {
      destination.unsubscribe(read)
    }
  })

  it("records an open without keeping or pinning", async () => {
    const row = await touchLibraryItemOpened(image)
    expect(row.lastOpenedAt).toEqual(expect.any(Number))
    expect(row.keptAt).toBeUndefined()
    expect(await pins()).toEqual([])
  })

  it("pins on favorite and releases the pin on unfavorite", async () => {
    const kept = await setLibraryItemFavorite(image, true)
    expect(kept.favoritedAt).toEqual(expect.any(Number))
    expect(kept.keptAt).toEqual(expect.any(Number))
    expect(await pins()).toEqual([
      { messageId: libraryPinOwner("image:h1"), sessionId: LIBRARY_REF_SESSION_ID, hash: "h1" },
    ])

    const released = await setLibraryItemFavorite(image, false)
    expect(released.favoritedAt).toBeUndefined()
    expect(released.keptAt).toBeUndefined()
    expect(await pins()).toEqual([])
    // The message still references the bytes, so they stay.
    expect(await getDb().messageMedia.get("h1")).toBeDefined()
  })

  it("keeps a pinned image alive through deletion of its conversation", async () => {
    await setLibraryItemFavorite(image, true)
    await bulkDeleteSessions(["s1"])
    expect(await getDb().messageMedia.get("h1")).toBeDefined()
    expect(await getLibraryItem("image:h1")).toMatchObject({ originSessionId: "s1" })
  })

  it("refuses to keep an item whose bytes are gone", async () => {
    await expect(
      setLibraryItemFavorite({ kind: "image", sourceId: "gone", mediaHash: "gone" }, true)
    ).rejects.toMatchObject({ code: "library_item_source_missing" })
    expect(await getLibraryItem("image:gone")).toBeUndefined()
  })

  it("files into a folder and back out, bringing a removed item back", async () => {
    await retireTrashedLibraryItems([image])
    expect((await getLibraryItem("image:h1"))?.hiddenAt).toEqual(expect.any(Number))
    const folder = await createLibraryFolder({ name: "Specs" })
    const filed = await setLibraryItemFolder(image, folder.id)
    expect(filed).toMatchObject({ folderId: folder.id })
    expect(filed.hiddenAt).toBeUndefined()
    expect(await pins()).toHaveLength(1)
    const unfiled = await setLibraryItemFolder(image, null)
    expect(unfiled.folderId).toBeUndefined()
    expect(await pins()).toEqual([])
  })

  it("rejects filing into a folder that does not exist, but accepts the root", async () => {
    await expect(setLibraryItemFolder(image, "lbf_missing")).rejects.toBeInstanceOf(
      LibraryItemError
    )
    await expect(setLibraryItemFolder(image, ROOT_LIBRARY_FOLDER_ID)).resolves.toMatchObject({
      folderId: ROOT_LIBRARY_FOLDER_ID,
    })
  })
})

describe("Files-owned items", () => {
  it("deletes a Files-owned upload with its bytes", async () => {
    await putLibraryAsset({
      assetId: "u1",
      blob: new Blob(["spec body"], { type: "text/markdown" }),
      filename: "SPEC.md",
      mediaType: "text/markdown",
      projectId: "p1",
    })
    const row = await getLibraryItem("upload:u1")
    expect(row).toMatchObject({ ownedByFiles: true, projectId: "p1", kind: "upload" })
    await deleteOwnedLibraryItem("upload:u1")
    expect(await getLibraryItem("upload:u1")).toBeUndefined()
    expect(await getDb().messageMedia.count()).toBe(0)
  })

  it("refuses to delete an item Files does not own", async () => {
    await getDb().messageMedia.put(media("h1"))
    await setLibraryItemFavorite(image, true)
    await expect(deleteOwnedLibraryItem("image:h1")).rejects.toMatchObject({
      code: "library_item_not_owned",
    })
    await expect(deleteOwnedLibraryItem("image:missing")).resolves.toBeUndefined()
  })
})

describe("session purge support", () => {
  it("lists kept artifact and canvas ids of a conversation only", async () => {
    await setLibraryItemFavorite({ kind: "artifact", sourceId: "a1", originSessionId: "s1" }, true)
    await setLibraryItemFavorite({ kind: "canvas", sourceId: "c1", originSessionId: "s1" }, true)
    await touchLibraryItemOpened({ kind: "artifact", sourceId: "a2", originSessionId: "s1" })
    await setLibraryItemFavorite({ kind: "artifact", sourceId: "a3", originSessionId: "s2" }, true)
    const bySession = await listKeptSourceIdsForSessions(getDb(), ["s1", "s2", "s3"])
    const kept = bySession.get("s1")!
    expect([...kept.artifactIds]).toEqual(["a1"])
    expect([...kept.canvasIds]).toEqual(["c1"])
    expect(bySession.get("s2")).toEqual({ artifactIds: new Set(["a3"]), canvasIds: new Set() })
    expect(bySession.get("s3")).toEqual({ artifactIds: new Set(), canvasIds: new Set() })
  })
})

describe("generated video records outliving their conversation", () => {
  const video = () => new Blob([new Uint8Array([7, 7, 7])], { type: "video/mp4" })

  function succeeded(id: string, sessionId: string, assetId: string): MediaGenerationJobRow {
    return {
      id,
      kind: "video",
      sessionId,
      origin: { surface: "chat-tool", sessionId },
      request: { prompt: "a boat at dawn" },
      provider: { providerId: "google", modelId: "veo-3", credentialAffinity: "keyless" },
      operation: {},
      status: "succeeded",
      pollCount: 1,
      nextPollAt: 0,
      deadlineAt: 0,
      createdAt: 1,
      updatedAt: 1,
      settledAt: 2,
      result: {
        content: { kind: "session-asset", sessionId, assetId },
        mediaType: "video/mp4",
        byteSize: 3,
        durationSec: 8,
        width: 1280,
        height: 720,
      },
    }
  }

  const record = {
    jobId: "vjob_1",
    prompt: "a boat at dawn",
    providerId: "google",
    modelId: "veo-3",
    durationSec: 8,
    width: 1280,
    height: 720,
  }

  async function generatedInChat() {
    const asset = await putSessionAsset({
      sessionId: "s1",
      assetId: "video-vjob_1",
      filename: "a boat at dawn.mp4",
      mediaType: "video/mp4",
      blob: video(),
    })
    await getDb().mediaGenerationJobs.put(succeeded("vjob_1", "s1", "video-vjob_1"))
    return asset.contentHash
  }

  it("copies the record onto the kept upload and a Files upload of the same bytes", async () => {
    const contentHash = await generatedInChat()
    const kept = await setLibraryItemFavorite(
      {
        kind: "session-upload",
        sourceId: contentHash,
        originSessionId: "s1",
        mediaHash: `original:${contentHash}`,
        snapshot: { title: "a boat at dawn.mp4", mediaType: "video/mp4" },
      },
      true
    )
    await putLibraryAsset({
      assetId: "own",
      blob: video(),
      filename: "boat.mp4",
      mediaType: "video/mp4",
    })
    const ownedBefore = await getLibraryItem("upload:own")

    await bulkDeleteSessions(["s1"])

    const keptAfter = await getLibraryItem(kept.key)
    expect(keptAfter?.snapshot?.generated).toEqual(record)
    // A copy the user did not make leaves the item's own timestamps alone.
    expect(keptAfter?.updatedAt).toBe(kept.updatedAt)
    const ownedAfter = await getLibraryItem("upload:own")
    expect(ownedAfter?.snapshot).toEqual({ ...ownedBefore!.snapshot, generated: record })
    expect(await getDb().mediaGenerationJobs.count()).toBe(0)
  })

  it("keeps a copy taken when the item was kept", async () => {
    const contentHash = await generatedInChat()
    const earlier = { ...record, prompt: "copied at keep time" }
    await setLibraryItemFavorite(
      {
        kind: "session-upload",
        sourceId: contentHash,
        mediaHash: `original:${contentHash}`,
        snapshot: { title: "t", generated: earlier },
      },
      true
    )
    const db = getDb()
    await expect(
      db.transaction("rw", [db.libraryItems, db.messageMediaRefs, db.mediaGenerationJobs], () =>
        preserveGeneratedVideoRecords(db, ["s1"])
      )
    ).resolves.toBe(0)
    expect((await getLibraryItem(`session-upload:${contentHash}`))?.snapshot?.generated).toEqual(
      earlier
    )
  })

  it("does nothing for a conversation with no finished video, or an item not in Files", async () => {
    const db = getDb()
    const run = (ids: string[]) =>
      db.transaction("rw", [db.libraryItems, db.messageMediaRefs, db.mediaGenerationJobs], () =>
        preserveGeneratedVideoRecords(db, ids)
      )
    await expect(run([])).resolves.toBe(0)
    await generatedInChat()
    await expect(run(["s2"])).resolves.toBe(0)
    await expect(run(["s1"])).resolves.toBe(0)
    await getDb().mediaGenerationJobs.put({ ...succeeded("vjob_1", "s1", "gone"), id: "vjob_2" })
    await expect(run(["s1"])).resolves.toBe(0)
  })
})

describe("reconcileLibraryPins", () => {
  it("T004 T005 collects an obsolete pin only in the database being reconciled", async () => {
    const source = new CogniaDB("files-pin-reconciliation")
    const active = getDb()
    const hash = "shared"
    try {
      await source.messageMedia.put(media(hash))
      await active.messageMedia.put(media(hash))
      await source.messageMediaRefs.put({
        messageId: libraryPinOwner("image:gone"),
        sessionId: LIBRARY_REF_SESSION_ID,
        hash,
      })
      expect(await reconcileLibraryPins(source)).toEqual({ added: 0, removed: 1 })
      expect(await active.messageMedia.get(hash)).toBeDefined()
      expect(await source.messageMedia.get(hash)).toBeUndefined()
    } finally {
      await source.delete()
    }
  })

  it("adds missing pins and removes stray ones", async () => {
    const db = getDb()
    await db.messageMedia.bulkPut([media("h1"), media("h2", Date.now())])
    await db.libraryItems.bulkPut([
      {
        key: "image:h1",
        kind: "image",
        sourceId: "h1",
        mediaHash: "h1",
        favoritedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        key: "image:h9",
        kind: "image",
        sourceId: "h9",
        mediaHash: "h9",
        favoritedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    await db.messageMediaRefs.put({
      messageId: libraryPinOwner("image:h2"),
      sessionId: LIBRARY_REF_SESSION_ID,
      hash: "h2",
    })
    await expect(reconcileLibraryPins()).resolves.toEqual({ added: 1, removed: 1 })
    expect((await pins()).map((ref) => ref.hash)).toEqual(["h1"])
  })
})

describe("project cascade and full clear", () => {
  it("deletes a project's items, pins and Files-owned bytes", async () => {
    const db = getDb()
    await db.messageMedia.put(media("h1"))
    await setLibraryItemFavorite({ ...image, projectId: "p1" }, true)
    await putLibraryAsset({
      assetId: "u1",
      blob: new Blob(["x"], { type: "text/plain" }),
      filename: "x.txt",
      mediaType: "text/plain",
      projectId: "p1",
    })
    await setLibraryItemFavorite({ kind: "artifact", sourceId: "a1", projectId: "p2" }, true)
    // s1 is one of p1's conversations.
    const outcome = await db.transaction("rw", libraryProjectCascadeTables(db), () =>
      deleteLibraryItemsForProjectInTransaction(db, "p1", ["s1"])
    )
    expect(outcome.count).toBe(2)
    expect((await listLibraryItems()).map((row) => row.key)).toEqual(["artifact:a1"])
    expect(await pins()).toEqual([])
    // The pins are released for the caller's post-commit media sweep.
    expect(outcome.released).toContain("h1")
  })

  it("relabels an item whose origin conversation moved to another workspace", async () => {
    const db = getDb()
    await db.sessions.put({ id: "s-moved", projectId: "p3" } as never)
    await setLibraryItemFavorite(
      { kind: "artifact", sourceId: "moved", projectId: "p1", originSessionId: "s-moved" },
      true
    )
    await setLibraryItemFavorite(
      { kind: "artifact", sourceId: "own", projectId: "p2", originSessionId: "s-own" },
      true
    )
    const outcome = await db.transaction("rw", libraryProjectCascadeTables(db), () =>
      deleteLibraryItemsForProjectInTransaction(db, "p1", ["s-own"])
    )
    expect(outcome.count).toBe(1)
    const rows = await listLibraryItems()
    expect(rows.map((row) => [row.key, row.projectId])).toEqual([["artifact:moved", "p3"]])
  })

  it("clears all Files tables, collections, text segments and every library ref", async () => {
    await createLibraryFolder({ name: "F" })
    await saveLibraryCollection({ name: "Saved", query: { search: "spec" } })
    await getDb().libraryTextSegments.put({
      id: "doc:artifact:a1:1:4:0",
      contentKey: "doc:artifact:a1:1:4",
      segmentIndex: 0,
      text: "spec",
      updatedAt: 1,
    })
    await putLibraryAsset({
      assetId: "u1",
      blob: new Blob(["x"], { type: "text/plain" }),
      filename: "x.txt",
      mediaType: "text/plain",
    })
    await clearLibraryData()
    expect(await getDb().libraryItems.count()).toBe(0)
    expect(await getDb().libraryFolders.count()).toBe(0)
    expect(await getDb().libraryCollections.count()).toBe(0)
    expect(await getDb().libraryTextSegments.count()).toBe(0)
    expect(await pins()).toEqual([])
  })
})

describe("Trash (ADR-0223)", () => {
  const second = { kind: "image" as const, sourceId: "h2", originSessionId: "s2", mediaHash: "h2" }

  beforeEach(async () => {
    await getDb().messageMedia.bulkPut([media("h1"), media("h2")])
    await getDb().messageMediaRefs.bulkPut([
      { messageId: "m1", sessionId: "s1", hash: "h1" },
      { messageId: "m2", sessionId: "s2", hash: "h2" },
    ])
  })

  it("trashes keeping favorite and folder, and holds the bytes through a conversation purge", async () => {
    const folder = await createLibraryFolder({ name: "Specs" })
    await setLibraryItemFolder(image, folder.id)
    await setLibraryItemFavorite(image, true)
    const [trashed] = await trashLibraryItems([image])
    expect(trashed).toMatchObject({ folderId: folder.id, trashedAt: expect.any(Number) })
    expect(trashed!.favoritedAt).toEqual(expect.any(Number))
    expect(trashed!.hiddenAt).toBeUndefined()

    await bulkDeleteSessions(["s1"])
    expect(await getDb().messageMedia.get("h1")).toBeDefined()

    const [restored] = await restoreLibraryItems([{ ...image, originAlive: false }])
    expect(restored!.trashedAt).toBeUndefined()
    expect(restored).toMatchObject({ folderId: folder.id })
  })

  it("keeps an item that is kept only by the Trash, then files it at the root on restore", async () => {
    await trashLibraryItems([image])
    expect(await pins()).toHaveLength(1)
    await bulkDeleteSessions(["s1"])
    expect(await getDb().messageMedia.get("h1")).toBeDefined()

    const [restored] = await restoreLibraryItems([{ ...image, originAlive: false }])
    expect(restored).toMatchObject({ folderId: ROOT_LIBRARY_FOLDER_ID })
    expect(await pins()).toHaveLength(1)
  })

  it("restores an item whose conversation is alive without filing it anywhere", async () => {
    await trashLibraryItems([image])
    const [restored] = await restoreLibraryItems([{ ...image, originAlive: true }])
    expect(restored!.folderId).toBeUndefined()
    expect(restored!.keptAt).toBeUndefined()
    expect(await pins()).toEqual([])
  })

  it.each(["artifact", "canvas"] as const)(
    "T004 refuses a stale %s restore after the scheduled purge and rolls back the batch",
    async (kind) => {
      const [orphan, kept] = await trashLibraryItems([
        { kind, sourceId: "old", originSessionId: "gone" },
        image,
      ])
      const targets = await resolveTrashPurgeTargets([orphan!])
      const deleteOrphanSource = jest.fn()
      expect(await purgeTrashedItems(targets, { deleteOrphanSource }, orphan!.trashedAt)).toEqual({
        deleted: 1,
        retired: 0,
      })
      expect(deleteOrphanSource).toHaveBeenCalledWith(kind, "old")
      await expect(
        restoreLibraryItems([{ ...image, originAlive: true }, ...targets])
      ).rejects.toMatchObject({ code: "library_item_trash_changed" })
      expect(await getLibraryItem(orphan!.key)).toBeUndefined()
      expect(await getLibraryItem(kept!.key)).toEqual(kept)
      expect(await pins()).toHaveLength(1)
    }
  )

  it("T004 rejects Undo after retirement without unhiding or pinning the source", async () => {
    const [row] = await trashLibraryItems([image])
    const targets = await resolveTrashPurgeTargets([row!])
    expect(await purgeTrashedItems(targets, {}, row!.trashedAt)).toEqual({ deleted: 0, retired: 1 })
    const retired = await getLibraryItem(row!.key)
    await expect(restoreLibraryItems([{ ...image, originAlive: false }])).rejects.toMatchObject({
      code: "library_item_trash_changed",
    })
    expect(await getLibraryItem(row!.key)).toEqual(retired)
    expect(await pins()).toEqual([])
  })

  it("T004 restores only the selected trash instance", async () => {
    const [row] = await trashLibraryItems([image])
    await getDb().libraryItems.update(row!.key, { trashedAt: 1 })
    const stale = { ...image, originAlive: true, trashedAt: 1 }
    await restoreLibraryItems([stale])
    const [fresh] = await trashLibraryItems([image])
    await expect(restoreLibraryItems([stale])).rejects.toMatchObject({
      code: "library_item_trash_changed",
    })
    expect(await getLibraryItem(row!.key)).toEqual(fresh)
    expect(await pins()).toHaveLength(1)
  })

  it("T004 keeps the last media pin when the selected conversation disappears before restore", async () => {
    const rows = await trashLibraryItems([image])
    const selected = await resolveTrashPurgeTargets(rows)
    expect(selected[0]?.originAlive).toBe(true)
    await bulkDeleteSessions(["s1"])
    const [restored] = await restoreLibraryItems(selected)
    expect(restored?.folderId).toBe(ROOT_LIBRARY_FOLDER_ID)
    expect(await pins()).toHaveLength(1)
    expect(await getDb().messageMedia.get("h1")).toBeDefined()
  })

  it("T004 restores a standalone artifact without assigning it the orphan folder", async () => {
    const source = { kind: "artifact" as const, sourceId: "manual", originSessionId: "standalone" }
    const rows = await trashLibraryItems([source])
    const targets = await resolveTrashPurgeTargets(rows)
    expect(targets[0]?.originAlive).toBe(true)
    const [restored] = await restoreLibraryItems(targets)
    expect(restored?.folderId).toBeUndefined()
  })

  it("T004 preserves a newer snapshot when restoring a pending selection", async () => {
    const selected = { ...image, snapshot: { title: "old" }, originAlive: true }
    const [row] = await trashLibraryItems([selected])
    await getDb().libraryItems.update(row!.key, { snapshot: { title: "new" } })
    const [restored] = await restoreLibraryItems([selected])
    expect(restored?.snapshot).toEqual({ title: "new" })
  })

  it("retires a trashed item as removed from Files and lets the pin go", async () => {
    await setLibraryItemFavorite(image, true)
    await trashLibraryItems([image])
    const [retired] = await retireTrashedLibraryItems([image])
    expect(retired).toMatchObject({ hiddenAt: expect.any(Number) })
    expect(retired!.trashedAt).toBeUndefined()
    expect(retired!.favoritedAt).toBeUndefined()
    expect(await pins()).toEqual([])
    // The conversation still shows it, so the bytes stay.
    expect(await getDb().messageMedia.get("h1")).toBeDefined()
  })

  it("drops an orphaned row and its pin, and media GC takes the bytes", async () => {
    await trashLibraryItems([image])
    await bulkDeleteSessions(["s1"])
    await deleteLibraryItemRows(["image:h1"])
    expect(await getLibraryItem("image:h1")).toBeUndefined()
    expect(await pins()).toEqual([])
    expect(await getDb().messageMedia.get("h1")).toBeUndefined()
  })

  it("refuses to drop a Files-owned row (it has its own delete)", async () => {
    const asset = await putLibraryAsset({
      assetId: "own",
      blob: new Blob(["x"], { type: "text/plain" }),
      filename: "x.txt",
      mediaType: "text/plain",
    })
    await expect(deleteLibraryItemRows([`upload:${asset.assetId}`])).rejects.toMatchObject({
      code: "library_item_owned",
    })
  })

  it("lists trashed rows at or before a cutoff through the index", async () => {
    await trashLibraryItems([image])
    const [row] = await listLibraryItems()
    expect(await listTrashedLibraryItemsBefore(row!.trashedAt! - 1)).toEqual([])
    expect((await listTrashedLibraryItemsBefore(row!.trashedAt!)).map((r) => r.key)).toEqual([
      "image:h1",
    ])
  })

  it("favorites and files a selection in one write", async () => {
    const favorites = await setLibraryItemsFavorite([image, second], true)
    expect(favorites.map((row) => row.favoritedAt)).toEqual([
      expect.any(Number),
      expect.any(Number),
    ])
    const folder = await createLibraryFolder({ name: "Both" })
    const filed = await setLibraryItemsFolder([image, second], folder.id)
    expect(filed.map((row) => row.folderId)).toEqual([folder.id, folder.id])
    expect(await pins()).toHaveLength(2)
  })

  it("rejects a bulk move into a missing folder without writing anything", async () => {
    await expect(setLibraryItemsFolder([image, second], "lbf_missing")).rejects.toBeInstanceOf(
      LibraryItemError
    )
    expect(await listLibraryItems()).toEqual([])
  })

  it("records share links on items without keeping them, dropping dead codes", async () => {
    const [first] = await recordLibraryItemsShared([image], "c1", new Set())
    expect(first).toMatchObject({ sharedLinkCodes: ["c1"] })
    expect(first!.keptAt).toBeUndefined()
    expect(await pins()).toEqual([])

    const rows = await recordLibraryItemsShared([image, second], "c2", new Set(["c1"]))
    expect(rows.map((row) => row.sharedLinkCodes)).toEqual([["c1", "c2"], ["c2"]])

    // c1 went away (revoked or expired); re-sharing as c2 does not repeat it.
    const [pruned] = await recordLibraryItemsShared([image], "c2", new Set(["c2"]))
    expect(pruned!.sharedLinkCodes).toEqual(["c2"])
  })

  it("sets and clears a display name", async () => {
    const named = await setLibraryItemDisplayName(image, "  Diagram  ")
    expect(named.displayName).toBe("Diagram")
    const cleared = await setLibraryItemDisplayName(image, "   ")
    expect(cleared.displayName).toBeUndefined()
  })

  it("normalizes and updates multi-tags as lightweight metadata without pinning bytes", async () => {
    const [tagged] = await setLibraryItemsTags([image], ["  Spec ", "q4", "SPEC", ""])
    expect(tagged!.tags).toEqual(["Spec", "q4"])
    expect(tagged!.keptAt).toBeUndefined()
    expect(await pins()).toEqual([])

    const byTag = await getDb().libraryItems.where("tags").equals("Spec").toArray()
    expect(byTag.map((row) => row.key)).toEqual(["image:h1"])

    const [cleared] = await setLibraryItemsTags([image], [])
    expect(cleared!.tags).toBeUndefined()
    expect(await pins()).toEqual([])
  })
})
