import "fake-indexeddb/auto"

import { encodeHlc, sha256, toBase64Url } from "@cognia/sync-protocol"

import { SyncApiError, type SnapshotManifestView } from "../sync-api"
import { __clearAccountSyncKeyCache } from "../vault-store"
import {
  SNAPSHOT_COMPACTION_BYTE_THRESHOLD,
  SNAPSHOT_COMPACTION_OP_THRESHOLD,
  SnapshotIntegrityError,
  createAndUploadSnapshot,
  pruneClockTombstonesUpTo,
  restoreFromLatestSnapshot,
  shouldTriggerCompaction,
} from "./snapshots"
import { SYNC_SCHEMA_VERSION } from "./tables"
import { closeAll, syncedDevices, verifiedKeys, type SyncDevice } from "./test-support"

beforeEach(() => __clearAccountSyncKeyCache())

interface SnapshotStore {
  manifest: SnapshotManifestView | null
  chunks: Map<string, Uint8Array>
}

function attachSnapshotEndpoints(device: SyncDevice, store: SnapshotStore): void {
  const api = device.context.api
  jest
    .spyOn(api, "uploadSnapshotChunk")
    .mockImplementation(async (_keys, snapshotId, chunkIndex, body) => {
      store.chunks.set(`${snapshotId}:${chunkIndex}`, new Uint8Array(body))
    })
  jest.spyOn(api, "commitSnapshot").mockImplementation(async (_keys, _snapshotId, manifest) => {
    store.manifest = manifest
    return { ok: true as const }
  })
  jest.spyOn(api, "latestSnapshot").mockImplementation(async () => store.manifest)
  jest
    .spyOn(api, "fetchSnapshotChunk")
    .mockImplementation(async (_keys, snapshotId, chunkIndex) => {
      const data = store.chunks.get(`${snapshotId}:${chunkIndex}`)
      if (!data) throw new SyncApiError("bad_request", 404, "missing chunk")
      return new Uint8Array(data)
    })
}

describe("shouldTriggerCompaction", () => {
  it("triggers when op count or byte estimate reaches threshold", () => {
    expect(shouldTriggerCompaction(100, 0, 1024)).toBe(false)
    expect(shouldTriggerCompaction(SNAPSHOT_COMPACTION_OP_THRESHOLD - 1, 0, 0)).toBe(false)
    expect(shouldTriggerCompaction(SNAPSHOT_COMPACTION_OP_THRESHOLD, 0, 0)).toBe(true)
    expect(shouldTriggerCompaction(10, 0, SNAPSHOT_COMPACTION_BYTE_THRESHOLD)).toBe(true)
  })
})

describe("createAndUploadSnapshot & restoreFromLatestSnapshot", () => {
  it("round-trips all 11 synced tables across chunks, preserves built-ins/local fields, and prunes old tombstones", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const store: SnapshotStore = { manifest: null, chunks: new Map() }
    attachSnapshotEndpoints(a, store)
    attachSnapshotEndpoints(b, store)

    try {
      const aVerified = await verifiedKeys(a)
      const bVerified = await verifiedKeys(b)
      const deviceA = aVerified.keys.deviceId

      // Populate device A with all 11 synced tables plus built-in & machine-local rows/fields.
      await a.db.projects.put({
        id: "proj1",
        name: "Alpha",
        description: "Portable project",
        pinned: true,
        roots: [{ id: "r1", path: "/Users/a/alpha" }],
        rootDir: "/Users/a/alpha",
        additionalDirs: ["/Users/a/extra"],
        terminalConfig: { defaultShell: "/bin/zsh" },
        knowledgeBase: [],
        sessionIds: ["s1"],
        sessionCount: 1,
        messageCount: 1,
        createdAt: new Date(1000),
        updatedAt: new Date(2000),
        lastAccessedAt: new Date(3000),
      } as never)
      await a.db.sessionFolders.put({
        id: "fold1",
        projectId: "proj1",
        name: "Specs",
        order: 1,
        createdAt: 1000,
        updatedAt: 2000,
      } as never)
      await a.db.promptPresets.bulkPut([
        {
          id: "preset-custom",
          name: "Reviewer",
          content: "Review carefully",
          isBuiltIn: false,
          workingDir: "/Users/a/local",
          mcpServerIds: ["mcp-a"],
          createdAt: 1000,
          updatedAt: 2000,
        },
        {
          id: "preset-builtin",
          name: "Built-in A",
          content: "Default",
          isBuiltIn: true,
          createdAt: 1000,
          updatedAt: 2000,
        },
      ] as never)
      await a.db.promptOverrides.put({
        id: "ov1",
        promptId: "p1",
        scope: "global",
        activeRevisionId: "rev1",
        rev: 1,
        createdAt: 1000,
        updatedAt: 2000,
      } as never)
      await a.db.chatTemplates.put({
        id: "tpl1",
        name: "Bug Report",
        body: "Describe the bug",
        revision: 1,
        usageCount: 42,
        createdAt: 1000,
        updatedAt: 2000,
      } as never)
      await a.db.sessions.put({
        id: "s1",
        title: "Synced Chat",
        projectId: "proj1",
        folderId: "fold1",
        activePresetId: "preset-custom",
        workingDir: "/Users/a/work",
        createdAt: 1000,
        updatedAt: 2000,
      } as never)
      await a.db.messages.put({
        id: "m1",
        sessionId: "s1",
        projectId: "proj1",
        role: "user",
        parts: [{ type: "text", text: "Hello snapshot world" }],
        createdAt: 1000,
      } as never)
      await a.db.characters.bulkPut([
        {
          id: "char-user",
          name: "Editor",
          systemPrompt: "Edit",
          isBuiltIn: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "char-builtin-a",
          name: "BuiltInA",
          systemPrompt: "Built-in",
          isBuiltIn: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ] as never)
      await a.db.skills.bulkPut([
        {
          id: "skill-custom",
          name: "Deploy",
          content: "steps",
          source: "custom",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "skill-builtin-a",
          name: "BuiltInSkillA",
          content: "x",
          source: "builtin",
          createdAt: 1,
          updatedAt: 1,
        },
      ] as never)
      await a.db.memories.bulkPut([
        { id: "mem-global", text: "Likes coffee", tags: ["pref"] },
        {
          id: "mem-proj",
          text: "Uses pnpm",
          projectId: "proj1",
          tags: ["repo"],
          vectorDocId: "vec_a",
        },
      ] as never)
      await a.db.settings.put({
        id: "singleton",
        theme: "dark",
        language: "zh-CN",
        gitSettings: { authorName: "Alice" },
      } as never)

      const oldHlc = encodeHlc({ ms: 1_000, c: 0, deviceId: deviceA })
      const freshHlc = encodeHlc({ ms: 5_000, c: 0, deviceId: deviceA })
      await a.db.syncFieldClocks.bulkPut([
        { table: "sessions", rowId: "expired-tombstone", fields: {}, tombstone: oldHlc },
        { table: "sessions", rowId: "fresh-tombstone", fields: {}, tombstone: freshHlc },
      ])

      // Device B has its own local built-ins, local settings, a session it
      // wrote offline and has not pushed, and two rows it pulled from A
      // earlier: one A changed since, one A deleted since (its tombstone
      // already collected, so the snapshot no longer names it).
      await b.db.sessions.put({
        id: "offline-on-b",
        title: "Written offline",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      // Pushed this round, before the pull that answered 410: past `upToSeq`,
      // and a pull never returns this device's own ops.
      await b.db.sessions.put({
        id: "pushed-by-b",
        title: "Pushed before the restore",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await b.db.accountSyncOutbox.delete(["sessions", "pushed-by-b"])
      const pulledFromA = encodeHlc({ ms: 1_500, c: 0, deviceId: deviceA })
      for (const row of [
        {
          id: "s1",
          title: "Old title",
          workingDir: "/Users/b/work",
          createdAt: 1000,
          updatedAt: 1000,
        },
        { id: "deleted-on-a", title: "Gone", createdAt: 1, updatedAt: 1 },
      ]) {
        await b.db.sessions.put(row as never)
        await b.db.syncFieldClocks.put({
          table: "sessions",
          rowId: row.id,
          fields: { title: pulledFromA, createdAt: pulledFromA, updatedAt: pulledFromA },
        })
        await b.db.accountSyncOutbox.delete(["sessions", row.id])
      }
      await b.db.messages.put({
        id: "message-deleted-on-a",
        sessionId: "s1",
        role: "user",
        parts: [{ type: "text", text: "gone" }],
        createdAt: 1,
      } as never)
      await b.db.syncFieldClocks.put({
        table: "messages",
        rowId: "message-deleted-on-a",
        fields: { parts: pulledFromA, role: pulledFromA, sessionId: pulledFromA },
      })
      await b.db.accountSyncOutbox.delete(["messages", "message-deleted-on-a"])
      await b.db.chatSearchText.put({
        messageId: "message-deleted-on-a",
        sessionId: "s1",
        projectId: "",
        role: "user",
        createdAt: 1,
        text: "gone",
      })
      await b.db.characters.put({
        id: "char-builtin-b",
        name: "BuiltInB",
        systemPrompt: "Keep me",
        isBuiltIn: true,
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await b.db.promptPresets.put({
        id: "preset-builtin-b",
        name: "BuiltInPresetB",
        content: "Keep me",
        isBuiltIn: true,
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await b.db.settings.put({
        id: "singleton",
        theme: "light",
        gitSettings: { authorName: "BobLocal" },
      } as never)

      const manifest = await createAndUploadSnapshot({
        db: a.db,
        api: a.context.api,
        device: aVerified.keys,
        chain: aVerified.chain,
        spaceId: aVerified.registry.state.spaceId,
        epoch: aVerified.registry.state.epoch,
        upToSeq: 50,
        minAckedSeq: 40,
        minAckedHlc: encodeHlc({ ms: 2_000, c: 0, deviceId: deviceA }),
        leaseGeneration: 7,
        chunkTargetBytes: 256,
        now: () => 123_456,
      })

      expect(manifest.schemaVer).toBe(SYNC_SCHEMA_VERSION)
      expect(manifest.chunks.length).toBeGreaterThan(1)
      expect(manifest.upToSeq).toBe(50)

      const restored = await restoreFromLatestSnapshot({
        db: b.db,
        api: b.context.api,
        device: bVerified.keys,
        registry: bVerified.registry,
        chain: bVerified.chain,
        spaceId: bVerified.registry.state.spaceId,
        now: () => 200_000,
      })

      expect(restored.upToSeq).toBe(50)
      expect(restored.chunksRestored).toBe(manifest.chunks.length)

      // A row B wrote and has not pushed stays, still queued; a row B pulled
      // from A that the snapshot no longer holds was deleted on A. Built-ins
      // on B preserved; built-ins from A excluded.
      expect(await b.db.sessions.get("offline-on-b")).toMatchObject({ title: "Written offline" })
      expect(await b.db.accountSyncOutbox.get(["sessions", "offline-on-b"])).toMatchObject({
        state: "pending",
      })
      expect(await b.db.syncFieldClocks.get(["sessions", "offline-on-b"])).toBeDefined()
      expect(await b.db.sessions.get("pushed-by-b")).toMatchObject({
        title: "Pushed before the restore",
      })
      expect(await b.db.sessions.get("deleted-on-a")).toBeUndefined()
      expect(await b.db.syncFieldClocks.get(["sessions", "deleted-on-a"])).toBeUndefined()
      expect(await b.db.syncTombstones.get(["sessions", "deleted-on-a"])).toBeDefined()
      expect(await b.db.messages.get("message-deleted-on-a")).toBeUndefined()
      expect(await b.db.chatSearchText.get("message-deleted-on-a")).toBeUndefined()
      expect(await b.db.characters.get("char-builtin-b")).toMatchObject({ name: "BuiltInB" })
      expect(await b.db.characters.get("char-builtin-a")).toBeUndefined()
      expect(await b.db.promptPresets.get("preset-builtin-b")).toMatchObject({
        name: "BuiltInPresetB",
      })
      expect(await b.db.promptPresets.get("preset-builtin")).toBeUndefined()
      expect(await b.db.skills.get("skill-builtin-a")).toBeUndefined()

      // All 11 tables synced rows restored.
      expect(await b.db.sessions.get("s1")).toMatchObject({
        title: "Synced Chat",
        projectId: "proj1",
        folderId: "fold1",
        activePresetId: "preset-custom",
      })
      // B's own machine-local path stays; A's is never copied.
      expect((await b.db.sessions.get("s1"))?.workingDir).toBe("/Users/b/work")
      expect(await b.db.messages.get("m1")).toMatchObject({ sessionId: "s1", projectId: "proj1" })
      expect(await b.db.characters.get("char-user")).toMatchObject({ name: "Editor" })
      expect(await b.db.skills.get("skill-custom")).toMatchObject({ name: "Deploy" })
      expect(await b.db.memories.get("mem-global")).toMatchObject({ text: "Likes coffee" })
      const memProj = await b.db.memories.get("mem-proj")
      expect(memProj).toMatchObject({ text: "Uses pnpm", projectId: "proj1" })
      expect(memProj?.vectorDocId).toBeUndefined()
      expect(await b.db.sessionFolders.get("fold1")).toMatchObject({
        projectId: "proj1",
        name: "Specs",
      })
      const preset = await b.db.promptPresets.get("preset-custom")
      expect(preset).toMatchObject({ name: "Reviewer", content: "Review carefully" })
      expect(preset?.workingDir).toBeUndefined()
      expect(preset?.mcpServerIds).toBeUndefined()
      expect(await b.db.promptOverrides.get("ov1")).toMatchObject({ promptId: "p1", rev: 1 })
      const tpl = await b.db.chatTemplates.get("tpl1")
      expect(tpl).toMatchObject({ name: "Bug Report", body: "Describe the bug" })
      expect(tpl?.usageCount).toBeUndefined()

      // Project receives safe machine-local structural defaults and never copies A's mount paths.
      const proj = await b.db.projects.get("proj1")
      expect(proj).toMatchObject({
        name: "Alpha",
        description: "Portable project",
        roots: [],
        knowledgeBase: [],
        sessionIds: [],
        sessionCount: 0,
        messageCount: 0,
      })
      expect(proj?.rootDir).toBeUndefined()
      expect(proj?.additionalDirs).toBeUndefined()
      expect(proj?.terminalConfig).toBeUndefined()

      // Settings merge per shared key: B's unpushed theme is newer than A's
      // and stays queued, a shared key B never wrote comes from A, and B's
      // local keys stay.
      const settings = (await b.db.settings.get("singleton")) as unknown as Record<string, unknown>
      expect(settings.theme).toBe("light")
      expect(await b.db.accountSyncOutbox.get(["settings", "theme"])).toBeDefined()
      expect(settings.language).toBe("zh-CN")
      expect(settings.gitSettings).toEqual({ authorName: "BobLocal" })

      // Expired tombstone was omitted from snapshot; fresh tombstone & cursor persisted.
      expect(await b.db.syncFieldClocks.get(["sessions", "expired-tombstone"])).toBeUndefined()
      expect(await b.db.syncFieldClocks.get(["sessions", "fresh-tombstone"])).toMatchObject({
        tombstone: freshHlc,
      })
      expect(await b.db.accountSyncState.get("cursor")).toMatchObject({ serverSeq: 50 })
    } finally {
      closeAll(devices)
    }
  })

  it("rejects tampered manifests, future schemas, digest mismatches, and corrupted ciphertexts", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const store: SnapshotStore = { manifest: null, chunks: new Map() }
    attachSnapshotEndpoints(a, store)
    attachSnapshotEndpoints(b, store)

    try {
      const aVerified = await verifiedKeys(a)
      const bVerified = await verifiedKeys(b)
      await a.db.sessions.put({ id: "s1", title: "Secret", createdAt: 1, updatedAt: 1 } as never)

      const manifest = await createAndUploadSnapshot({
        db: a.db,
        api: a.context.api,
        device: aVerified.keys,
        chain: aVerified.chain,
        spaceId: aVerified.registry.state.spaceId,
        epoch: aVerified.registry.state.epoch,
        upToSeq: 5,
        minAckedSeq: 1,
        leaseGeneration: 1,
      })

      const restoreB = () =>
        restoreFromLatestSnapshot({
          db: b.db,
          api: b.context.api,
          device: bVerified.keys,
          registry: bVerified.registry,
          chain: bVerified.chain,
          spaceId: bVerified.registry.state.spaceId,
        })

      store.manifest = { ...manifest, sig: "?" }
      await expect(restoreB()).rejects.toBeInstanceOf(SnapshotIntegrityError)

      // 1. Tampered manifest signature
      store.manifest = { ...manifest, upToSeq: 999 }
      await expect(restoreB()).rejects.toBeInstanceOf(SnapshotIntegrityError)

      // 2. Future schema version
      store.manifest = { ...manifest, schemaVer: SYNC_SCHEMA_VERSION + 1 }
      await expect(restoreB()).rejects.toBeInstanceOf(SnapshotIntegrityError)

      // 3. Tampered chunk bytes (digest mismatch)
      store.manifest = manifest
      const key = `${manifest.snapshotId}:0`
      const orig = store.chunks.get(key)!
      const flipped = new Uint8Array(orig)
      flipped[flipped.length - 1] ^= 0xff
      store.chunks.set(key, flipped)
      await expect(restoreB()).rejects.toBeInstanceOf(SnapshotIntegrityError)

      // 4. Corrupted ciphertext with matching SHA-256 (AES-GCM tag failure)
      const forgedDigest = toBase64Url(await sha256(flipped))
      const aManifest = await createAndUploadSnapshot({
        db: a.db,
        api: a.context.api,
        device: aVerified.keys,
        chain: aVerified.chain,
        spaceId: aVerified.registry.state.spaceId,
        epoch: aVerified.registry.state.epoch,
        upToSeq: 6,
        minAckedSeq: 1,
        leaseGeneration: 2,
      })
      const secondKey = `${aManifest.snapshotId}:0`
      const badFrame = new Uint8Array(store.chunks.get(secondKey)!)
      badFrame[badFrame.length - 1] ^= 0x01
      store.chunks.set(secondKey, badFrame)
      // Re-sign manifest with badFrame's digest so manifest & sha256 pass, testing AES-GCM rejection.
      const { ecdsaSign } = await import("@cognia/sync-protocol")
      const { snapshotManifestSigningBytes } = await import("./snapshots")
      const { sig: _oldSig, ...unsigned } = aManifest
      const updatedUnsigned = {
        ...unsigned,
        chunks: [{ ...aManifest.chunks[0]!, sha256: toBase64Url(await sha256(badFrame)) }],
      }
      expect(forgedDigest).toBeTruthy()
      store.manifest = {
        ...updatedUnsigned,
        sig: toBase64Url(
          await ecdsaSign(
            aVerified.keys.sign.privateKey,
            snapshotManifestSigningBytes(updatedUnsigned)
          )
        ),
      }
      await expect(restoreB()).rejects.toThrow(/failed decryption/)
    } finally {
      closeAll(devices)
    }
  })

  it("recovers automatically in runSyncRound when pullOps returns 410 snapshot_required", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const store: SnapshotStore = { manifest: null, chunks: new Map() }
    attachSnapshotEndpoints(a, store)
    attachSnapshotEndpoints(b, store)

    try {
      await a.db.sessions.put({
        id: "s-snap",
        title: "Before compaction",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await a.round()

      const aVerified = await verifiedKeys(a)
      await createAndUploadSnapshot({
        db: a.db,
        api: a.context.api,
        device: aVerified.keys,
        chain: aVerified.chain,
        spaceId: aVerified.registry.state.spaceId,
        epoch: aVerified.registry.state.epoch,
        upToSeq: 1,
        minAckedSeq: 1,
        leaseGeneration: 1,
      })

      // Write a post-snapshot op at serverSeq 2.
      await a.db.sessions.put({
        id: "s-after",
        title: "After compaction",
        createdAt: 2,
        updatedAt: 2,
      } as never)
      await a.round()

      // Simulate server rejecting B's stale cursor (0 < 1) with HTTP 410 snapshot_required.
      const origPull = b.context.api.pullOps.bind(b.context.api)
      jest
        .spyOn(b.context.api, "pullOps")
        .mockImplementation(async (device, after, waitS, ackedSeq) => {
          if (after < 1) {
            throw new SyncApiError("snapshot_required", 410, "op log compacted")
          }
          return origPull(device, after, waitS, ackedSeq)
        })

      const result = await b.round()
      expect(result.tables.has("sessions")).toBe(true)
      expect(await b.db.sessions.get("s-snap")).toMatchObject({ title: "Before compaction" })
      expect(await b.db.sessions.get("s-after")).toMatchObject({ title: "After compaction" })
    } finally {
      closeAll(devices)
    }
  })
})

describe("pruneClockTombstonesUpTo", () => {
  it("deletes only expired pure tombstones and preserves live clocks and newer tombstones", async () => {
    const { devices } = await syncedDevices(["a"])
    const [a] = devices as [SyncDevice]
    try {
      const dev = (await a.keys()).deviceId
      const t1 = encodeHlc({ ms: 1_000, c: 0, deviceId: dev })
      const t2 = encodeHlc({ ms: 2_000, c: 0, deviceId: dev })
      const t3 = encodeHlc({ ms: 3_000, c: 0, deviceId: dev })

      await a.db.syncFieldClocks.bulkPut([
        { table: "sessions", rowId: "expired", fields: {}, tombstone: t1 },
        { table: "sessions", rowId: "boundary", fields: {}, tombstone: t2 },
        { table: "sessions", rowId: "newer", fields: {}, tombstone: t3 },
        { table: "sessions", rowId: "resurrected", fields: { title: t3 }, tombstone: t1 },
        { table: "sessions", rowId: "live", fields: { title: t1 } },
      ])

      const pruned = await pruneClockTombstonesUpTo(a.db, t2)
      expect(pruned).toBe(2)
      expect(await a.db.syncFieldClocks.get(["sessions", "expired"])).toBeUndefined()
      expect(await a.db.syncFieldClocks.get(["sessions", "boundary"])).toBeUndefined()
      expect(await a.db.syncFieldClocks.get(["sessions", "newer"])).toBeDefined()
      expect(await a.db.syncFieldClocks.get(["sessions", "resurrected"])).toBeDefined()
      expect(await a.db.syncFieldClocks.get(["sessions", "live"])).toBeDefined()
    } finally {
      closeAll(devices)
    }
  })
})
