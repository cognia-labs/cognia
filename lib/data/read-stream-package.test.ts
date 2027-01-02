import { createDbTestFixture } from "@/lib/db/test-fixture"
import { decryptEvalArtifact } from "@/lib/ai/eval/artifact-crypto"
import { ingestEvalAsset } from "@/lib/ai/eval/assets"
import { deleteCase } from "@/lib/db/eval-datasets"
import { getDb } from "@/lib/db/schema"
import { getPetSpritePack } from "@/lib/db/pet-sprite-packs"
import { putSessionAsset, getSessionAsset } from "@/lib/db/session-assets"
import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"
import { buildBackupStream, buildBackupSections } from "./build-stream"
import { buildBackupPackage, BackupRequiresStreamError } from "./build-package"
import {
  applyBackupStreamPackage,
  inspectBackupStream,
  PartialBackupRestoreError,
  readStreamForPreview,
  readStreamPackage,
} from "./read-stream-package"
import { createBackupStream, type BackupStreamSection } from "./stream-format"
import { applyBackupPackage } from "./apply-package"
import { loadPetAssetsBackupPort } from "./pet-assets-restore"
import { visibleThread } from "@/lib/chat/branch-visibility"
import { putMessageMedia } from "@/lib/db/message-media"
import { sha256Hex } from "./crypto"
import type { ChatSession } from "@cognia/agent-config-types"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

it("sessions-only streaming leaves out a conversation created while the file is written", async () => {
  const sections: BackupStreamSection[] = []
  for await (const section of buildBackupSections(
    { includeSessions: true, includeApiKey: false, includeCoreData: false },
    { storage: null }
  )) {
    sections.push(section)
    if (section.section === "sessionFolders") {
      const date = new Date("2026-10-21T00:00:00.000Z")
      await getDb().table("projects").put({
        id: "late-project",
        name: "Late",
        roots: [],
        knowledgeBase: [],
        sessionIds: [],
        sessionCount: 0,
        messageCount: 0,
        createdAt: date,
        updatedAt: date,
        lastAccessedAt: date,
      })
      await getDb().sessionFolders.put({
        id: "late-folder",
        projectId: "late-project",
        name: "Late",
        order: 0,
        createdAt: 1,
        updatedAt: 1,
      })
      await getDb().sessions.put({
        id: "late-organized",
        kind: "direct",
        title: "Late",
        projectId: "late-project",
        folderId: "late-folder",
        createdAt: 1,
        updatedAt: 1,
      })
    }
  }
  const restored = await readStreamPackage(
    createBackupStream({
      manifest: {
        traceId: "late-parents",
        exportedAt: "2026-10-21T00:00:00.000Z",
        appVersion: "test",
        backend: "web-dexie",
        sourceSchemaVersion: getDb().verno,
      },
      sections: (async function* () {
        yield* sections
      })(),
    })
  )
  const { sessions, projects, sessionFolders } = restored.pkg.payload
  expect(sessions?.map((session) => session.id)).not.toContain("late-organized")
  expect(projects?.map((project) => project.id) ?? []).not.toContain("late-project")
  expect(sessionFolders?.map((folder) => folder.id) ?? []).not.toContain("late-folder")
})

it("restores encrypted stream metadata and binary attachments through the atomic package importer", async () => {
  await getDb().sessions.put({
    id: "stream-session",
    title: "Attachments",
    createdAt: 1,
    updatedAt: 1,
  } as ChatSession)
  const original = new Blob([new Uint8Array(170000).fill(61)], { type: "application/pdf" })
  const asset = await putSessionAsset({
    sessionId: "stream-session",
    assetId: "source",
    filename: "original.pdf",
    mediaType: original.type,
    blob: original,
  })
  const restored = await readStreamPackage(
    buildBackupStream(
      { includeSessions: true, includeApiKey: false },
      {
        encryption: { passphrase: "portable" },
        storage: null,
        profileDekStore: {
          listProfileIds: async () => [],
          exportPortable: async () => {
            throw new Error("unexpected key")
          },
        },
      }
    ),
    "portable"
  )
  expect(restored.pkg.payload.sessionAssets).toHaveLength(1)
  expect(restored.pkg.payload.sessionAssetSourceChunks).toBeUndefined()
  expect(restored.extras.attachmentSources?.get(asset.contentHash)?.size).toBe(original.size)
  await getDb().messageMediaRefs.clear()
  await getDb().messageMedia.clear()
  await getDb().sessions.clear()
  await applyBackupPackage(
    restored.pkg,
    {
      mergeStrategy: "overwrite",
      includeSessions: true,
      includeApiKey: false,
      retrievalDekPassphrase: "portable",
    },
    { ...restored.extras, storage: null }
  )
  const saved = await getSessionAsset("stream-session", "source")
  expect(saved?.blob.type).toBe(original.type)
  expect(await readBlobAsArrayBuffer(saved!.blob)).toEqual(await readBlobAsArrayBuffer(original))
})

it("carries every populated legacy package section through the streaming adapter", async () => {
  await getDb().canvasComments.put({
    id: "legacy-comment",
    documentId: "doc",
    body: "preserve",
    createdAt: 1,
  } as never)
  const opts = { includeSessions: true, includeApiKey: false }
  const legacy = await buildBackupPackage(opts, { storage: null })
  const streamed = await readStreamPackage(buildBackupStream(opts, { storage: null }))
  for (const [key, value] of Object.entries(legacy.payload)) {
    if (value === undefined || (Array.isArray(value) && value.length === 0)) continue
    expect(streamed.pkg.payload).toHaveProperty(key)
  }
  expect(streamed.pkg.payload.providerProfileStore).toEqual(legacy.payload.providerProfileStore)
  expect(streamed.pkg.payload.canvasComments).toEqual([
    expect.objectContaining({ id: "legacy-comment" }),
  ])
})

describe("the memory a preview may take", () => {
  /** A conversation of a few long messages: far below the row limit. */
  const streamOfText = (characters: number) =>
    createBackupStream({
      manifest: {
        traceId: "long-text",
        exportedAt: "2026-12-23T00:00:00.000Z",
        appVersion: "test",
        backend: "web-dexie",
        sourceSchemaVersion: 1,
      },
      maxChunkBytes: 64 * 1024,
      sections: (async function* () {
        for (let index = 0; index < 4; index++) {
          yield {
            section: "messages",
            rows: [
              {
                id: `m${index}`,
                sessionId: "s",
                role: "user",
                parts: [{ type: "text", text: "x".repeat(characters / 4) }],
                createdAt: index,
              },
            ],
          }
        }
      })(),
    })

  it("keeps no rows once the text read passes the limit", async () => {
    const preview = await readStreamForPreview(streamOfText(200_000), undefined, {
      maxBytes: 100_000,
    })
    expect(preview.mode).toBe("streaming")
    expect(preview).not.toHaveProperty("pkg")
    expect(preview.sectionCounts).toEqual({ messages: 4 })
  })

  it("applies that limit by default", async () => {
    expect((await readStreamForPreview(streamOfText(10 * 1024 * 1024))).mode).toBe("streaming")
  })

  it("still shows the rows of a small backup", async () => {
    const preview = await readStreamForPreview(streamOfText(200_000))
    expect(preview.mode).toBe("buffered")
    if (preview.mode === "buffered") expect(preview.pkg.payload.messages).toHaveLength(4)
  })
})

it("rejects unknown sections and a missing authenticated footer before returning a preview", async () => {
  const manifest = {
    traceId: "invalid",
    exportedAt: "2026-09-21T00:00:00Z",
    appVersion: "test",
    backend: "web-dexie" as const,
    sourceSchemaVersion: 3,
  }
  await expect(
    readStreamPackage(
      createBackupStream({
        manifest,
        sections: (async function* () {
          yield { section: "futureDomain", rows: [{ id: "keep" }] }
        })(),
      })
    )
  ).rejects.toThrow("Unsupported backup section")
  const records: Uint8Array[] = []
  for await (const bytes of createBackupStream({
    manifest,
    sections: (async function* () {
      yield { section: "messages", rows: [] }
    })(),
  }))
    records.push(bytes)
  await expect(
    readStreamPackage(
      (async function* () {
        yield* records.slice(0, -1)
      })()
    )
  ).rejects.toThrow("footer")
})

it("rejects oversized sources in string-only share and remote packages before reading their bytes", async () => {
  await getDb().sessions.put({
    id: "large",
    title: "Large",
    createdAt: 1,
    updatedAt: 1,
  } as ChatSession)
  await getDb().messageMediaRefs.put({
    messageId: "session-asset:large",
    hash: "original:large",
    sessionId: "large",
    sessionAsset: {
      sessionId: "large",
      assetId: "original",
      contentHash: "a".repeat(64),
      filename: "large.mp4",
      mediaType: "video/mp4",
      byteSize: 500 * 1024 * 1024,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      temporary: false,
    },
  })
  await expect(
    buildBackupPackage({ includeSessions: true, includeApiKey: false })
  ).rejects.toBeInstanceOf(BackupRequiresStreamError)
})

test("excludes messages created after their parent session section was exported", async () => {
  const db = getDb()
  await db.sessions.put({
    id: "before",
    title: "Existing session",
    kind: "direct",
    createdAt: 1,
    updatedAt: 1,
  })
  let inserted = false
  async function* interleavedSections(): AsyncIterable<BackupStreamSection> {
    for await (const section of buildBackupSections({
      includeSessions: true,
      includeApiKey: false,
      includeCoreData: false,
      includeSettings: false,
      includePlugins: false,
      includeLocalStorage: false,
    })) {
      yield section
      if (section.section === "sessions" && !inserted) {
        inserted = true
        // Models normal user writes while the exporter waits for its next section.
        await db.sessions.put({
          id: "late",
          title: "Created during backup",
          kind: "direct",
          createdAt: 2,
          updatedAt: 2,
        })
        await db.messages.put({
          id: "late-message",
          sessionId: "late",
          role: "user",
          parts: [{ type: "text", text: "Typed during backup" }],
          createdAt: 2,
        })
      }
    }
  }
  const restored = await readStreamPackage(
    createBackupStream({
      manifest: {
        traceId: "concurrent-audit",
        exportedAt: "2026-10-21T00:00:00.000Z",
        appVersion: "audit",
        backend: "web-dexie",
        sourceSchemaVersion: db.verno,
      },
      sections: interleavedSections(),
    })
  )
  expect(restored.pkg.payload.sessions?.map((row) => row.id)).toEqual(["before"])
  expect(restored.pkg.payload.messages ?? []).toEqual([])
  await db.messages.clear()
  await db.sessions.clear()
  await applyBackupPackage(
    restored.pkg,
    { mergeStrategy: "overwrite", includeSessions: true, includeApiKey: false },
    { ...restored.extras, storage: null, projectMcp: async () => [] }
  )
  expect(await db.messages.get("late-message")).toBeUndefined()
  expect(await db.sessions.get("late")).toBeUndefined()
})

describe("T2.5 streaming v4 restore and portable core tables", () => {
  it("round-trips all 14 newly added core user-authored tables with safety guards", async () => {
    const db = getDb()
    await db.libraryCollections.put({
      id: "col-1",
      name: "Saved Docs",
      rules: [],
      createdAt: 1,
      updatedAt: 2,
    } as never)
    await db.botDefinitions.put({
      id: "botdef-1",
      name: "Triage Bot",
      version: "1.0.0",
      executor: "agent-turn",
      prompt: "Triage inbox",
      triggers: [],
      createdAt: 1,
      updatedAt: 2,
    } as never)
    await db.botInstallations.put({
      id: "botinst-1",
      definitionId: "botdef-1",
      definitionSource: "local",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      status: "enabled",
      paused: false,
      syncedFromHost: true,
      config: { channel: "alerts", apiKey: "sk-secret-value" },
      credentialBindings: {},
      triggerState: { t1: { cursor: "old-cursor" } },
      createdAt: 1,
      updatedAt: 2,
    } as never)
    await db.siteProjects.put({
      id: "site-1",
      projectId: "proj-1",
      sourceRoot: "/repo",
      sourceSubpath: "docs",
      executionTargetKey: "local",
      name: "Docs Site",
      lifecycle: "ready",
      createdAt: 1,
      updatedAt: 2,
    } as never)
    await db.siteVersions.put({
      id: "sver-1",
      siteId: "site-1",
      sequence: 1,
      status: "published",
      artifactDigest: "sha256:abc",
      createdAt: 1,
    } as never)
    await db.siteResources.put({
      id: "sres-1",
      siteId: "site-1",
      provider: "cloudflare",
      kind: "pages",
      ownership: "managed",
      status: "active",
      providerResourceId: "cf-1",
    } as never)
    await db.evalDatasets.put({
      id: "eds-1",
      name: "Core Eval",
      capability: "chat",
      createdAt: 1,
      updatedAt: 2,
    } as never)
    await db.evalCases.put({
      id: "ecase-1",
      datasetId: "eds-1",
      capability: "chat",
      input: "hi",
      createdAt: 1,
    } as never)
    await db.evalDatasetVersions.put({
      id: "edver-1",
      datasetId: "eds-1",
      version: 1,
      tag: "v1",
      createdAt: 1,
    } as never)
    await db.traceAnnotations.put({
      id: "evan-1",
      traceId: "trace-unique-1",
      sessionId: "s-1",
      firstFailureNote: "tool timeout",
      failureMode: "timeout",
      createdAt: 1,
      updatedAt: 2,
    })
    await db.chatGoals.put({
      id: "goal-1",
      sessionId: "s-1",
      status: "active",
      title: "Ship v2",
      createdAt: 1,
      updatedAt: 2,
    } as never)
    await db.loops.put({
      id: "loop-1",
      sessionId: "s-1",
      mode: "interval",
      rawPrompt: "Check CI",
      safePrompt: "Check CI",
      redactionMapEnc: "",
      isSlashCommand: false,
      status: "active",
      iterations: 3,
      tokensUsed: 100,
      parseFailureCount: 0,
      generationId: "g1",
      config: {
        maxIterations: 10,
        maxTokens: 10000,
        minDelayMs: 60000,
        maxDelayMs: 3600000,
        maxParseFailures: 3,
      },
      createdAt: 1,
      updatedAt: 2,
    })
    await db.agentPlans.put({
      id: "plan-1",
      sessionId: "s-1",
      status: "draft",
      title: "Refactor DB",
      createdAt: 1,
      updatedAt: 2,
    } as never)
    await db.workflowApps.put({
      id: "wapp-1",
      accountId: "acct-1",
      workflowId: "wf-1",
      kind: "chatflow",
      slug: "my-app",
      draft: {} as never,
      draftRevision: 1,
      publicationRevision: 1,
      createdAt: 1,
      updatedAt: 2,
    })

    // Stream export → capture chunks → wipe all 14 tables → streaming restore.
    const records: Uint8Array[] = []
    for await (const chunk of buildBackupStream(
      { includeSessions: false, includeApiKey: false },
      { storage: null }
    )) {
      records.push(chunk)
    }
    const sourceFactory = () =>
      (async function* () {
        yield* records
      })()

    for (const table of [
      db.libraryCollections,
      db.botDefinitions,
      db.botInstallations,
      db.siteProjects,
      db.siteVersions,
      db.siteResources,
      db.evalDatasets,
      db.evalCases,
      db.evalDatasetVersions,
      db.traceAnnotations,
      db.chatGoals,
      db.loops,
      db.agentPlans,
      db.workflowApps,
    ]) {
      await table.clear()
    }

    const summary = await applyBackupStreamPackage(
      sourceFactory,
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { storage: null, projectMcp: async () => [] }
    )

    expect(await db.libraryCollections.get("col-1")).toMatchObject({ name: "Saved Docs" })
    expect(await db.botDefinitions.get("botdef-1")).toMatchObject({ name: "Triage Bot" })
    const restoredBot = await db.botInstallations.get("botinst-1")
    expect(restoredBot).toMatchObject({ id: "botinst-1", paused: true })
    expect(restoredBot?.syncedFromHost).toBeUndefined()
    expect(restoredBot?.triggerState).toBeUndefined()
    expect(JSON.stringify(restoredBot?.config)).not.toContain("sk-secret-value")
    expect(await db.siteProjects.get("site-1")).toMatchObject({ name: "Docs Site" })
    expect(await db.siteVersions.get("sver-1")).toMatchObject({ sequence: 1 })
    expect(await db.siteResources.get("sres-1")).toMatchObject({ provider: "cloudflare" })
    expect(await db.evalDatasets.get("eds-1")).toMatchObject({ name: "Core Eval" })
    expect(await db.evalCases.get("ecase-1")).toMatchObject({ datasetId: "eds-1" })
    expect(await db.evalDatasetVersions.get("edver-1")).toMatchObject({ tag: "v1" })
    expect(await db.traceAnnotations.get("evan-1")).toMatchObject({ traceId: "trace-unique-1" })
    expect(await db.chatGoals.get("goal-1")).toMatchObject({ title: "Ship v2" })
    expect(await db.loops.get("loop-1")).toMatchObject({ status: "paused" })
    expect(await db.agentPlans.get("plan-1")).toMatchObject({ title: "Refactor DB" })
    expect(await db.workflowApps.get("wapp-1")).toMatchObject({ slug: "my-app" })
    expect(summary.added.botDefinitions).toBe(1)
    expect(summary.added.workflowApps).toBe(1)

    // Re-importing under duplicate/overwrite must not throw ConstraintError on unique secondary indexes.
    await expect(
      applyBackupStreamPackage(
        sourceFactory,
        { mergeStrategy: "duplicate", includeSessions: false, includeApiKey: false },
        { storage: null, projectMcp: async () => [] }
      )
    ).resolves.toBeDefined()
  })

  it("streams multi-chunk sessions/messages directly to Dexie and rejects truncated streams before mutating", async () => {
    const db = getDb()
    await db.sessions.put({
      id: "bulk-s1",
      title: "Large Stream",
      kind: "direct",
      createdAt: 1,
      updatedAt: 1,
    })
    const totalMessages = 620
    await db.messages.bulkPut(
      Array.from({ length: totalMessages }, (_, i) => ({
        id: `bulk-m-${i}`,
        sessionId: "bulk-s1",
        role: "user" as const,
        parts: [{ type: "text" as const, text: `msg ${i}` }],
        createdAt: 1000 + i,
      }))
    )

    const records: Uint8Array[] = []
    for await (const chunk of buildBackupStream(
      {
        includeSessions: true,
        includeApiKey: false,
        includeCoreData: false,
        includePlugins: false,
        includeSettings: false,
        includeLocalStorage: false,
      },
      { pageSize: 150, storage: null }
    )) {
      records.push(chunk)
    }

    // Preview switches cleanly to zero-buffering streaming mode when maxRows is crossed.
    const preview = await readStreamForPreview(
      (async function* () {
        yield* records
      })(),
      undefined,
      { maxRows: 100 }
    )
    expect(preview.mode).toBe("streaming")
    expect(preview.sectionCounts.messages).toBe(totalMessages)

    // Inspect verifies full chain and counts in O(1) memory.
    const inspected = await inspectBackupStream(
      (async function* () {
        yield* records
      })()
    )
    expect(inspected.sectionCounts.messages).toBe(totalMessages)

    await db.messages.clear()
    await db.sessions.clear()

    // Truncated stream (missing footer) must fail pre-flight without writing a single row.
    await expect(
      applyBackupStreamPackage(
        () =>
          (async function* () {
            yield* records.slice(0, -1)
          })(),
        { mergeStrategy: "overwrite", includeSessions: true, includeApiKey: false },
        { storage: null, projectMcp: async () => [] }
      )
    ).rejects.toThrow(/footer/i)
    expect(await db.messages.count()).toBe(0)

    // Complete stream restores all 620 messages incrementally across chunk progress callbacks.
    const progressEvents: Array<{ section: string; processedRows: number }> = []
    const summary = await applyBackupStreamPackage(
      () =>
        (async function* () {
          yield* records
        })(),
      { mergeStrategy: "overwrite", includeSessions: true, includeApiKey: false },
      {
        storage: null,
        projectMcp: async () => [],
        onSectionProgress: (evt) => progressEvents.push(evt),
      }
    )
    expect(summary.added.messages).toBe(totalMessages)
    expect(await db.messages.count()).toBe(totalMessages)
    const msgChunks = progressEvents.filter((e) => e.section === "messages")
    expect(msgChunks.length).toBeGreaterThanOrEqual(4)
  })
})

describe("streamed restore of conversations with their parents", () => {
  async function exportedBackup(): Promise<Uint8Array[]> {
    const records: Uint8Array[] = []
    for await (const chunk of buildBackupStream(
      {
        includeSessions: true,
        includeApiKey: false,
        includeCoreData: true,
        includePlugins: false,
        includeSettings: false,
        includeLocalStorage: false,
      },
      { storage: null }
    )) {
      records.push(chunk)
    }
    return records
  }

  async function seedProjectConversation(): Promise<void> {
    const db = getDb()
    await db.projects.put({
      id: "proj-1",
      name: "Project",
      roots: [],
      knowledgeBase: [],
      sessionIds: ["sess-1"],
      sessionCount: 1,
      messageCount: 1,
      createdAt: new Date(1),
      updatedAt: new Date(1),
      lastAccessedAt: new Date(1),
    } as never)
    await db.sessions.put({
      id: "sess-1",
      title: "Chat",
      kind: "direct",
      projectId: "proj-1",
      createdAt: 1,
      updatedAt: 1,
    } as ChatSession)
    await db.messages.put({
      id: "msg-1",
      sessionId: "sess-1",
      role: "user",
      parts: [{ type: "text", text: "hello" }],
      createdAt: 2,
    })
  }

  const restore = (records: Uint8Array[], mergeStrategy: "skip" | "overwrite" | "duplicate") =>
    applyBackupStreamPackage(
      () =>
        (async function* () {
          yield* records
        })(),
      { mergeStrategy, includeSessions: true, includeApiKey: false },
      { storage: null, projectMcp: async () => [] }
    )

  async function exportCore(format: "v3" | "v4") {
    if (format === "v4") {
      const records = await exportedBackup()
      return (strategy: "duplicate" | "overwrite" | "skip") => restore(records, strategy)
    }
    const pkg = await buildBackupPackage({
      includeSessions: true,
      includeApiKey: false,
      includeCoreData: true,
      includeSettings: false,
      includePlugins: false,
      includeLocalStorage: false,
    })
    return (mergeStrategy: "duplicate" | "overwrite" | "skip") =>
      applyBackupPackage(
        pkg,
        { mergeStrategy, includeSessions: true, includeApiKey: false },
        { storage: null, projectMcp: async () => [] }
      )
  }

  const dataset = {
    id: "ds",
    name: "Eval",
    capability: "chat",
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  }
  const testCase = {
    id: "case",
    datasetId: "ds",
    input: "hello",
    createdAt: 1,
    updatedAt: 1,
    capability: "chat",
    source: "handwritten" as const,
  }
  const version = {
    id: "v",
    datasetId: "ds",
    caseIds: ["case"],
    casesHash: "hash",
    version: 1,
    createdAt: 1,
  }

  it.each(["v3", "v4"] as const)(
    "keeps both local site records intact on %s duplicate natural-key conflicts",
    async (format) => {
      const db = getDb()
      const site = {
        id: "incoming",
        projectId: "project",
        sourceRoot: "/root",
        sourceSubpath: "docs",
        executionTargetKey: "local",
        name: "incoming",
      }
      await db.siteProjects.put(site as never)
      await db.siteVersions.put({ id: "incoming-version", siteId: site.id, sequence: 1 } as never)
      await db.siteResources.put({ id: "incoming-resource", siteId: site.id } as never)
      const apply = await exportCore(format)
      await fixture.restore()
      await db.siteProjects.put({ ...site, id: "local", name: "local" } as never)
      await db.siteVersions.put({ id: "local-version", siteId: "local", sequence: 1 } as never)
      const summary = await apply("duplicate")
      expect(await db.siteProjects.toArray()).toMatchObject([{ id: "local", name: "local" }])
      expect(await db.siteVersions.toArray()).toMatchObject([
        { id: "local-version", siteId: "local" },
      ])
      expect(await db.siteResources.count()).toBe(0)
      expect(summary.skipped).toMatchObject({ siteProjects: 1, siteVersions: 1, siteResources: 1 })
    }
  )

  it.each(["v3", "v4"] as const)(
    "remaps copied Eval cases and versions under their %s dataset",
    async (format) => {
      const db = getDb()
      await db.evalDatasets.put(dataset)
      await db.evalCases.put(testCase)
      await db.evalDatasetVersions.put({ ...version, cases: [testCase] })
      const apply = await exportCore(format)
      await apply("duplicate")
      const copy = (await db.evalDatasets.toArray()).find((row) => row.id !== "ds")!
      const cases = await db.evalCases.where("datasetId").equals(copy.id).toArray()
      expect(cases).toHaveLength(1)
      expect(cases[0]!.id).not.toBe("case")
      expect(
        await db.evalDatasetVersions.where("datasetId").equals(copy.id).toArray()
      ).toMatchObject([
        { caseIds: [cases[0]!.id], cases: [{ id: cases[0]!.id, datasetId: copy.id }] },
      ])
      expect(await db.evalCases.get("case")).toMatchObject(testCase)
    }
  )

  it.each(["v3", "v4"] as const)(
    "accounts for device-local attachments during %s restore",
    async (format) => {
      const db = getDb()
      await db.evalDatasets.put(dataset)
      const key = crypto.getRandomValues(new Uint8Array(32))
      const ingest = () =>
        ingestEvalAsset(
          {
            localAccountId: "test",
            file: {
              name: "fixture.png",
              type: "image/png",
              size: 3,
              arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
            },
          },
          { loadKey: async () => key }
        )
      const attachment = await ingest()
      const attached = { ...testCase, contentParts: [attachment, attachment] }
      await db.evalCases.bulkPut([attached, { ...testCase, id: "text" }])
      await db.evalDatasetVersions.bulkPut([
        version,
        { ...version, id: "legacy", caseIds: [], cases: [attached] },
      ])
      await db.evalAssets.update(attachment.assetId, { referenceCount: 1 })
      const apply = await exportCore(format)
      await fixture.restore()
      const summary = await apply("overwrite")
      expect(summary.skipped).toMatchObject({ evalCases: 1, evalDatasetVersions: 2 })
      expect(await db.evalAssets.count()).toBe(0)
      expect(await db.evalCases.toArray()).toMatchObject([{ id: "text" }])
      expect(await db.evalDatasetVersions.count()).toBe(0)
      await ingest()
      await apply("overwrite")
      await apply("overwrite")
      await apply("skip")
      const local = await db.evalAssets.get(attachment.assetId)
      expect(local).toMatchObject({ referenceCount: 1 })
      expect(local!.clearance).toBeUndefined()
      expect(await decryptEvalArtifact(key, local!.encryptedBytes)).toEqual({
        data: "AQID",
        mediaType: "image/png",
      })
      expect(await db.evalCases.get("case")).toMatchObject({
        contentParts: [attachment, attachment],
      })
      await apply("duplicate")
      expect(await db.evalAssets.get(attachment.assetId)).toMatchObject({ referenceCount: 2 })
      const copy = (await db.evalCases.toArray()).find(
        (row) => row.datasetId !== dataset.id && row.contentParts?.length
      )!
      await deleteCase(copy.id)
      await deleteCase("case")
      expect(await db.evalAssets.get(attachment.assetId)).toMatchObject({ referenceCount: 0 })
    }
  )

  it("resolves parent IDs before a large v4 case batch and its trailing version", async () => {
    const db = getDb()
    await db.evalDatasets.put(dataset)
    const cases = Array.from({ length: 501 }, (_, i) => ({ ...testCase, id: "case-" + i }))
    await db.evalCases.bulkPut(cases)
    await db.evalDatasetVersions.put({ ...version, caseIds: cases.map((row) => row.id) })
    const apply = await exportCore("v4")
    await apply("duplicate")
    const copy = (await db.evalDatasets.toArray()).find((row) => row.id !== dataset.id)!
    const restored = await db.evalCases.where("datasetId").equals(copy.id).primaryKeys()
    expect(restored).toHaveLength(cases.length)
    const snapshot = await db.evalDatasetVersions.where("datasetId").equals(copy.id).first()
    expect(new Set(snapshot!.caseIds)).toEqual(new Set(restored))
  })

  it("reports the first failed session batch without an alleged partial commit", async () => {
    const db = getDb()
    await db.sessions.put({
      id: "first",
      title: "Session",
      kind: "direct",
      createdAt: 1,
      updatedAt: 1,
    })
    const records = await exportedBackup()
    await fixture.restore()
    const failure = new Error("first session write failure")
    const spy = jest.spyOn(db.sessions, "bulkPut").mockRejectedValueOnce(failure)
    try {
      await expect(restore(records, "overwrite")).rejects.toBe(failure)
      expect(await db.sessions.count()).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })

  // The project slice used to commit before the restore failed with
  // PrematureCommitError, leaving a project copy and no conversation.
  it("copies the project and the conversation, the copy filed under the copied project", async () => {
    const db = getDb()
    await seedProjectConversation()
    await restore(await exportedBackup(), "duplicate")

    const projects = await db.projects.toArray()
    expect(projects).toHaveLength(2)
    const copiedProject = projects.find((row) => row.id !== "proj-1")!
    const sessions = await db.sessions.toArray()
    expect(sessions).toHaveLength(2)
    const copiedSession = sessions.find((row) => row.id !== "sess-1")!
    expect(copiedSession.projectId).toBe(copiedProject.id)
    expect(await db.messages.where("sessionId").equals(copiedSession.id).count()).toBe(1)
  })

  it("overwrites the project and the conversation in place", async () => {
    const db = getDb()
    await seedProjectConversation()
    const records = await exportedBackup()
    await db.messages.update("msg-1", { parts: [{ type: "text", text: "edited" }] })
    await restore(records, "overwrite")
    expect(await db.projects.count()).toBe(1)
    expect((await db.messages.get("msg-1"))?.parts).toEqual([{ type: "text", text: "hello" }])
  })

  // The messages step read sync tombstones from a table outside its
  // transaction, so every "skip" restore with transcripts failed.
  it("keeps a message this device deleted deleted under skip", async () => {
    const db = getDb()
    await seedProjectConversation()
    const records = await exportedBackup()
    await db.messages.delete("msg-1")
    await db.syncFieldClocks.put({
      table: "messages",
      rowId: "msg-1",
      fields: {},
      tombstone: "0000000000010000dev_" + "A".repeat(26),
    })
    const summary = await restore(records, "skip")
    expect(await db.messages.get("msg-1")).toBeUndefined()
    expect(summary.skipped.messages).toBe(1)
    expect(await db.sessions.count()).toBe(1)
  })

  it("preserves branch selection and branchOwnerId across V3 and V4 duplicate restores (F2)", async () => {
    const db = getDb()
    await db.sessions.put({
      id: "sess-branch",
      title: "Branched",
      kind: "direct",
      createdAt: 1,
      updatedAt: 1,
      activeBranchByGroup: { "grp-1": "a-selected" },
    } as ChatSession)
    await db.messages.bulkPut([
      {
        id: "u-1",
        sessionId: "sess-branch",
        role: "user",
        parts: [{ type: "text", text: "question" }],
        createdAt: 1,
      },
      {
        id: "a-selected",
        sessionId: "sess-branch",
        role: "assistant",
        parts: [{ type: "text", text: "selected answer" }],
        createdAt: 2,
        metadata: { branchGroupId: "grp-1", branchIndex: 0 },
      },
      {
        id: "a-other",
        sessionId: "sess-branch",
        role: "assistant",
        parts: [{ type: "text", text: "other answer" }],
        createdAt: 3,
        metadata: { branchGroupId: "grp-1", branchIndex: 1 },
      },
      {
        id: "f-selected",
        sessionId: "sess-branch",
        role: "user",
        parts: [{ type: "text", text: "followup on selected" }],
        createdAt: 4,
        metadata: { branchOwnerId: "a-selected" },
      },
      {
        id: "f-other",
        sessionId: "sess-branch",
        role: "user",
        parts: [{ type: "text", text: "followup on other" }],
        createdAt: 5,
        metadata: { branchOwnerId: "a-other" },
      },
    ])

    // V3 duplicate restore
    const v3 = await buildBackupPackage(
      { includeSessions: true, includeApiKey: false, includeCoreData: false },
      { storage: null }
    )
    await applyBackupPackage(
      v3,
      { mergeStrategy: "duplicate", includeSessions: true, includeApiKey: false },
      { storage: null, projectMcp: async () => [] }
    )
    const afterV3 = (await db.sessions.toArray()).find((s) => s.id !== "sess-branch")!
    const v3Msgs = await db.messages.where("sessionId").equals(afterV3.id).sortBy("createdAt")
    const v3Visible = visibleThread(v3Msgs, afterV3.activeBranchByGroup ?? {})
    expect(v3Visible.map((m) => (m.parts[0] as { text: string }).text)).toEqual([
      "question",
      "selected answer",
      "followup on selected",
    ])

    // V4 streaming duplicate restore
    const v4Records = await exportedBackup()
    await restore(v4Records, "duplicate")
    const afterV4 = (await db.sessions.toArray()).find(
      (s) => s.id !== "sess-branch" && s.id !== afterV3.id
    )!
    const v4Msgs = await db.messages.where("sessionId").equals(afterV4.id).sortBy("createdAt")
    const v4Visible = visibleThread(v4Msgs, afterV4.activeBranchByGroup ?? {})
    expect(v4Visible.map((m) => (m.parts[0] as { text: string }).text)).toEqual([
      "question",
      "selected answer",
      "followup on selected",
    ])
  })

  it("restores V4 session attachments in streaming mode without transaction table NotFoundError (F19)", async () => {
    const db = getDb()
    await seedProjectConversation()
    await putSessionAsset({
      sessionId: "sess-1",
      assetId: "asset-big",
      filename: "notes.txt",
      mediaType: "text/plain",
      blob: new Blob(["hello attachment content"], { type: "text/plain" }),
    })
    const records = await exportedBackup()
    await fixture.restore()
    await restore(records, "overwrite")
    const restored = await getSessionAsset("sess-1", "asset-big")
    expect(restored?.filename).toBe("notes.txt")
    const media = await db.messageMedia.get(`original:${restored!.contentHash}`)
    expect(media?.blob).toBeInstanceOf(Blob)
    expect(media?.blob.size).toBe("hello attachment content".length)
  })

  it("restores deduplicated shared thumbnails and 0-byte attachments in V4 streaming mode (F20)", async () => {
    const db = getDb()
    await seedProjectConversation()
    const thumbBytes = new TextEncoder().encode("shared-thumbnail-bytes")
    const img1Bytes = new TextEncoder().encode("image-one-bytes")
    const img2Bytes = new TextEncoder().encode("image-two-bytes")
    const hash1 = await sha256Hex("image-one-bytes")
    const hash2 = await sha256Hex("image-two-bytes")
    await putMessageMedia({
      hash: hash1,
      blob: new Blob([img1Bytes], { type: "image/png" }),
      byteSize: img1Bytes.byteLength,
      mediaType: "image/png",
      width: 10,
      height: 10,
      thumbBlob: new Blob([thumbBytes], { type: "image/webp" }),
      thumbWidth: 5,
      thumbHeight: 5,
      createdAt: 1,
      lastUsedAt: 1,
    })
    await putMessageMedia({
      hash: hash2,
      blob: new Blob([img2Bytes], { type: "image/png" }),
      byteSize: img2Bytes.byteLength,
      mediaType: "image/png",
      width: 10,
      height: 10,
      thumbBlob: new Blob([thumbBytes], { type: "image/webp" }),
      thumbWidth: 5,
      thumbHeight: 5,
      createdAt: 2,
      lastUsedAt: 2,
    })
    await db.messages.put({
      id: "msg-media",
      sessionId: "sess-1",
      role: "user",
      parts: [
        { type: "file", mediaType: "image/png", url: `cognia-media:${hash1}` },
        { type: "file", mediaType: "image/png", url: `cognia-media:${hash2}` },
      ],
      createdAt: 3,
    })
    await putSessionAsset({
      sessionId: "sess-1",
      assetId: "asset-empty",
      filename: "empty.txt",
      mediaType: "text/plain",
      blob: new Blob([], { type: "text/plain" }),
    })
    const records = await exportedBackup()
    await fixture.restore()
    await restore(records, "overwrite")

    expect(await db.messageMedia.get(hash1)).toBeDefined()
    expect(await db.messageMedia.get(hash2)).toBeDefined()
    const restoredEmpty = await getSessionAsset("sess-1", "asset-empty")
    expect(restoredEmpty?.byteSize).toBe(0)
  })

  it("remaps copied project sessionIds, goals, and message projectId in V4 duplicate restore (F21, F24)", async () => {
    const db = getDb()
    await seedProjectConversation()
    await db.messages.update("msg-1", { projectId: "proj-1" })
    await db.chatGoals.put({
      id: "goal-1",
      sessionId: "sess-1",
      projectId: "proj-1",
      title: "Ship",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    } as never)

    const records = await exportedBackup()
    await restore(records, "duplicate")

    const projects = await db.projects.toArray()
    const copiedProject = projects.find((p) => p.id !== "proj-1")!
    const sessions = await db.sessions.toArray()
    const copiedSession = sessions.find((s) => s.id !== "sess-1")!
    expect(copiedProject.sessionIds).toEqual([copiedSession.id])

    const copiedMessages = await db.messages.where("sessionId").equals(copiedSession.id).toArray()
    expect(copiedMessages).toHaveLength(1)
    expect(copiedMessages[0]!.projectId).toBe(copiedProject.id)

    const goals = await db.chatGoals.toArray()
    const copiedGoal = goals.find((g) => g.id !== "goal-1")!
    expect(copiedGoal.sessionId).toBe(copiedSession.id)
    expect((copiedGoal as { projectId?: string }).projectId).toBe(copiedProject.id)
  })

  it("skips child messages and sessionState when parent session is tombstoned in V3 and V4 (F22)", async () => {
    const db = getDb()
    await seedProjectConversation()
    await db.sessionState.put({
      sessionId: "sess-1",
      unreadCount: 2,
      lastReadAt: 1,
      updatedAt: 1,
    } as never)
    const v3 = await buildBackupPackage(
      { includeSessions: true, includeApiKey: false, includeCoreData: false },
      { storage: null }
    )
    const v4Records = await exportedBackup()

    const seedTombstone = async () => {
      await fixture.restore()
      await db.syncFieldClocks.put({
        table: "sessions",
        rowId: "sess-1",
        fields: {},
        tombstone: "0000000000010000dev_" + "B".repeat(26),
      })
    }

    await seedTombstone()
    const v3Summary = await applyBackupPackage(
      v3,
      { mergeStrategy: "skip", includeSessions: true, includeApiKey: false },
      { storage: null, projectMcp: async () => [] }
    )
    expect(v3Summary.skipped.sessions).toBe(1)
    expect(await db.sessions.count()).toBe(0)
    expect(await db.messages.count()).toBe(0)
    expect(await db.sessionState.count()).toBe(0)

    await seedTombstone()
    const v4Summary = await restore(v4Records, "skip")
    expect(v4Summary.skipped.sessions).toBe(1)
    expect(await db.sessions.count()).toBe(0)
    expect(await db.messages.count()).toBe(0)
    expect(await db.sessionState.count()).toBe(0)
  })

  it("rejects a changed stream between preview and apply before writing any rows (F23)", async () => {
    const db = getDb()
    await seedProjectConversation()
    const streamA = await exportedBackup()

    await db.sessions.update("sess-1", { title: "Modified Stream B" })
    const streamB = await exportedBackup()

    await fixture.restore()
    const preview = await readStreamForPreview(
      (async function* () {
        yield* streamA
      })(),
      undefined,
      { maxRows: 1 }
    )
    expect(preview.mode).toBe("streaming")

    // Reopening yields a different (even truncated) stream B -> must fail with 0 writes.
    await expect(
      applyBackupStreamPackage(
        () =>
          (async function* () {
            yield* streamB
          })(),
        { mergeStrategy: "overwrite", includeSessions: true, includeApiKey: false },
        {
          preAuthenticated: true,
          expectedIdentity: preview.streamIdentity,
          storage: null,
          projectMcp: async () => [],
        }
      )
    ).rejects.toThrow("Backup stream content changed since preview")
    expect(await db.sessions.count()).toBe(0)
    expect(await db.messages.count()).toBe(0)
  })

  it("exports media hashes from the exact exported messages snapshot even if live messages change mid-export (F29)", async () => {
    const db = getDb()
    await seedProjectConversation()
    const imgBytes = new TextEncoder().encode("snapshot-image")
    const hash = await sha256Hex("snapshot-image")
    await putMessageMedia({
      hash,
      blob: new Blob([imgBytes], { type: "image/png" }),
      byteSize: imgBytes.byteLength,
      mediaType: "image/png",
      width: 4,
      height: 4,
      createdAt: 1,
      lastUsedAt: 1,
    })
    await db.messages.update("msg-1", {
      parts: [{ type: "file", mediaType: "image/png", url: `cognia-media:${hash}` }],
    })

    const sections: BackupStreamSection[] = []
    for await (const section of buildBackupSections(
      { includeSessions: true, includeApiKey: false, includeCoreData: false },
      { storage: null }
    )) {
      sections.push(section)
      if (section.section === "messages") {
        // Mutate the live message right after messages are emitted, before media export runs.
        await db.messages.update("msg-1", { parts: [{ type: "text", text: "replaced" }] })
      }
    }
    const mediaRows = sections
      .filter((s) => s.section === "messageMedia")
      .flatMap((s) => s.rows as Array<{ hash: string }>)
    expect(mediaRows.map((r) => r.hash)).toContain(hash)
  })

  it("wraps mid-stream write failures in PartialBackupRestoreError carrying already-committed counts (F10)", async () => {
    const db = getDb()
    await seedProjectConversation()
    const records = await exportedBackup()
    await fixture.restore()

    let failedOnce = false
    const origBulkPut = db.messages.bulkPut.bind(db.messages)
    const spy = jest.spyOn(db.messages, "bulkPut").mockImplementation(((
      ...args: Parameters<typeof origBulkPut>
    ) => {
      if (!failedOnce) {
        failedOnce = true
        return Promise.reject(new Error("injected messages write failure"))
      }
      return origBulkPut(...args)
    }) as typeof db.messages.bulkPut)
    try {
      let caught: unknown
      try {
        await restore(records, "overwrite")
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(PartialBackupRestoreError)
      const partial = caught as PartialBackupRestoreError
      expect(partial.message).toContain("injected messages write failure")
      expect(partial.partialSummary.added.sessions).toBe(1)
      expect(partial.partialSummary.added.messages ?? 0).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })
})

describe("the pet's appearance files (ADR-0058 D20)", () => {
  const exportOptions = {
    includeSessions: false,
    includeApiKey: false,
    includeCoreData: true,
    includePlugins: false,
    includeSettings: false,
    includeLocalStorage: false,
  }

  const live2dSettings =
    '{"Version":3,"FileReferences":{"Moc":"hiyori.moc3","Textures":["tex/0.png"]}}'

  async function seedPetAppearance(): Promise<void> {
    const db = getDb()
    await db.petModels.put({
      id: "pm_hiyori",
      name: "Hiyori",
      source: "import",
      settingsPath: "hiyori.model3.json",
      motionGroups: ["Idle"],
      expressionIds: [],
      totalBytes: 40,
      createdAt: 1,
      transform: { scale: 1.4, offsetX: 0, offsetY: 0 },
    } as never)
    await db.petModelFiles.bulkPut([
      {
        id: "pm_hiyori:hiyori.model3.json",
        modelId: "pm_hiyori",
        path: "hiyori.model3.json",
        blob: new Blob([live2dSettings], { type: "application/json" }),
        mime: "application/json",
      },
      {
        id: "pm_hiyori:hiyori.moc3",
        modelId: "pm_hiyori",
        path: "hiyori.moc3",
        blob: new Blob(["moc"]),
        mime: "application/octet-stream",
      },
      {
        id: "pm_hiyori:tex/0.png",
        modelId: "pm_hiyori",
        path: "tex/0.png",
        blob: new Blob([new Uint8Array(70_000).fill(7)], { type: "image/png" }),
        mime: "image/png",
      },
    ])
    await db.petSpritePacks.put({
      id: "pack-cat",
      displayName: "Cat",
      description: "",
      spriteVersionNumber: 2,
      spritesheet: new Blob(["atlas"], { type: "image/webp" }),
      totalBytes: 5,
      createdAt: 2,
    })
  }

  async function exportSections(drop: readonly string[] = []): Promise<BackupStreamSection[]> {
    const sections: BackupStreamSection[] = []
    for await (const section of buildBackupSections(exportOptions, { storage: null })) {
      if (!drop.includes(section.section)) sections.push(section)
    }
    return sections
  }

  const streamOf = (sections: BackupStreamSection[]) =>
    createBackupStream({
      manifest: {
        traceId: "pet-appearance",
        exportedAt: "2026-12-04T00:00:00.000Z",
        appVersion: "test",
        backend: "web-dexie",
        sourceSchemaVersion: getDb().verno,
      },
      sections: (async function* () {
        yield* sections
      })(),
    })

  async function bytesOf(): Promise<Uint8Array[]> {
    const records: Uint8Array[] = []
    for await (const chunk of buildBackupStream(exportOptions, { storage: null })) {
      records.push(chunk)
    }
    return records
  }

  const restoreStreaming = (records: Uint8Array[]) =>
    applyBackupStreamPackage(
      () =>
        (async function* () {
          yield* records
        })(),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { storage: null, projectMcp: async () => [] }
    )

  async function expectRestored(): Promise<void> {
    const db = getDb()
    expect(await db.petModels.get("pm_hiyori")).toMatchObject({
      transform: { scale: 1.4 },
    })
    const texture = await db.petModelFiles.get("pm_hiyori:tex/0.png")
    expect(texture?.blob.size).toBe(70_000)
    expect(new Uint8Array(await readBlobAsArrayBuffer(texture!.blob))[69_999]).toBe(7)
    expect(await (await db.petModelFiles.get("pm_hiyori:hiyori.model3.json"))!.blob.text()).toBe(
      live2dSettings
    )
    expect(await (await db.petModelFiles.get("pm_hiyori:hiyori.moc3"))!.blob.text()).toBe("moc")
    expect(await (await getPetSpritePack("pack-cat"))!.spritesheet.text()).toBe("atlas")
  }

  it("writes the files with the backup and reads them back as a binary section", async () => {
    await seedPetAppearance()
    const sections = await exportSections()
    const names = sections.map((section) => section.section)
    const models = names.indexOf("petModels")
    expect(names.indexOf("petAssets")).toBeGreaterThan(models)
    expect(names).toContain("petAssetChunks")
    const restored = await readStreamPackage(streamOf(sections))
    expect(restored.pkg.payload.petAssets).toHaveLength(4)
    // Bytes stay out of the JSON payload.
    expect(restored.pkg.payload.petAssetChunks).toBeUndefined()
    const sizes = [...restored.extras.petAssetSources!.values()].map((blob) => blob.size)
    expect(sizes.sort((a, b) => a - b)).toEqual([3, 5, live2dSettings.length, 70_000])
  })

  it("restores every file in a streaming restore on a device that has none", async () => {
    await seedPetAppearance()
    const records = await bytesOf()
    await fixture.restore()
    expect(await getDb().petModelFiles.count()).toBe(0)

    const summary = await restoreStreaming(records)
    await expectRestored()
    expect(summary.added).toMatchObject({ petModels: 1, petModelFiles: 3, petSpritePacks: 1 })
    expect(summary.missingPetAssets).toBeUndefined()
  })

  it("projects no MCP servers when the account changes during the last step before them", async () => {
    await seedPetAppearance()
    const records = await bytesOf()
    await fixture.restore()
    const port = (await loadPetAssetsBackupPort())!
    let ended = false
    jest.spyOn(port, "findMissing").mockImplementation(async () => {
      ended = true
      return []
    })
    const projectMcp = jest.fn(async () => [])
    try {
      await expect(
        applyBackupStreamPackage(
          () =>
            (async function* () {
              yield* records
            })(),
          { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
          {
            storage: null,
            projectMcp,
            expectedScope: {
              databaseName: getDb().name,
              databaseEpoch: 0,
              isActive: () => !ended,
              assertActive() {
                if (ended) throw new Error("account switched during restore")
              },
            },
          }
        )
      ).rejects.toMatchObject({ code: "partial_backup_restore" })
      expect(projectMcp).not.toHaveBeenCalled()
    } finally {
      jest.restoreAllMocks()
    }
  })

  it("restores every file through the buffered preview and package importer", async () => {
    await seedPetAppearance()
    const records = await bytesOf()
    await fixture.restore()
    const preview = await readStreamForPreview(
      (async function* () {
        yield* records
      })()
    )
    expect(preview.mode).toBe("buffered")
    if (preview.mode !== "buffered") return
    const summary = await applyBackupPackage(
      preview.pkg,
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { ...preview.extras, storage: null }
    )
    await expectRestored()
    expect(summary.added).toMatchObject({ petModelFiles: 3, petSpritePacks: 1 })
    expect(summary.missingPetAssets).toBeUndefined()
  })

  it("lists what a backup without the files leaves missing, in both restore paths", async () => {
    await seedPetAppearance()
    const sections = await exportSections(["petAssets", "petAssetChunks"])
    await getDb().settings.put({
      id: "singleton",
      petSettings: { enabled: true, skinId: "sprite-v2", activeSpritePackId: "pack-cat" },
    } as never)
    const settings = (await getDb().settings.get("singleton"))!
    sections.push({ section: "settings", rows: [settings] })
    await fixture.restore()

    const restored = await readStreamPackage(streamOf(sections))
    const buffered = await applyBackupPackage(
      restored.pkg,
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { ...restored.extras, storage: null }
    )
    const expected = [
      { kind: "live2d", id: "pm_hiyori", name: "Hiyori", reason: "not-in-backup" },
      { kind: "spritePack", id: "pack-cat", reason: "not-in-backup" },
    ]
    expect(buffered.missingPetAssets).toEqual(expected)

    await fixture.restore()
    const records: Uint8Array[] = []
    for await (const chunk of streamOf(sections)) records.push(chunk)
    const streamed = await restoreStreaming(records)
    expect(streamed.missingPetAssets).toEqual(expected)
  })
})
