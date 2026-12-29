/** @jest-environment jsdom */

import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { PORTABLE_BACKUP_BINDINGS } from "@/lib/data-governance/table-catalog"
import { getDb } from "@/lib/db/schema"
import { saveSettings } from "@/lib/db/settings"
import { buildBackupSections, buildBackupStream } from "./build-stream"
import { readBackupStream, type BackupStreamReadEvent } from "./stream-format"

// Not the version in package.json, so a writer with a number of its own fails.
jest.mock("@/lib/app-version", () => ({
  ...jest.requireActual<typeof import("@/lib/app-version")>("@/lib/app-version"),
  APP_VERSION: "9.8.7",
}))

it("excludes late skill and plugin children when their parents were never emitted", async () => {
  const db = getDb()
  const childIds: string[] = []
  for await (const section of buildBackupSections(
    { includeSessions: false, includeApiKey: false },
    { storage: null }
  )) {
    if (section.section === "skills") {
      await db.skills.put({
        id: "late-skill",
        name: "Late",
        description: "Late",
        content: "x",
        createdAt: 1,
        updatedAt: 1,
      })
      await db.skillResources.put({
        id: "late-resource",
        skillId: "late-skill",
        path: "note.md",
        content: "late",
        kind: "reference",
        name: "Note",
        createdAt: 1,
        updatedAt: 1,
      })
    }
    if (section.section === "plugins") {
      await db.plugins.put({
        id: "late-plugin",
        name: "Late",
        version: "1",
        status: "installed",
        source: "local",
        type: "frontend",
        enabled: false,
        path: "/fixture",
        capabilities: [],
        manifest: {},
        createdAt: 1,
        updatedAt: 1,
      })
      await db.pluginReviews.put({
        id: "late-review",
        pluginId: "late-plugin",
        rating: 5,
        createdAt: 1,
      })
    }
    if (section.rows && ["skillResources", "pluginReviews"].includes(section.section)) {
      childIds.push(...section.rows.map((row) => (row as { id: string }).id))
    }
  }
  expect(childIds).not.toContain("late-resource")
  expect(childIds).not.toContain("late-review")
})

it("puts each plugin's `ctx.storage` values on its row, as they were when the export began", async () => {
  const db = getDb()
  const plugin = (id: string) => ({
    ...{ id, name: id, version: "1", status: "installed", source: "local", type: "frontend" },
    ...{ enabled: false, path: id, capabilities: [], manifest: {}, createdAt: 1, updatedAt: 1 },
  })
  await db.plugins.bulkPut([plugin("a"), plugin("b")] as never)
  await db.pluginStorage.put({ pluginId: "a", key: "cursor", value: "1", bytes: 9 })
  const rows: { id: string; storage?: unknown }[] = []
  for await (const section of buildBackupSections({ includePlugins: true } as never, {
    storage: null,
  })) {
    if (rows.length === 0)
      await db.pluginStorage.put({ pluginId: "b", key: "late", value: "1", bytes: 9 })
    if (section.section === "plugins") rows.push(...(section.rows as typeof rows))
  }
  expect(rows.map(({ id, storage }) => [id, storage])).toEqual([
    ["a", { cursor: "1" }],
    ["b", undefined],
  ])
})

it("keeps Eval parents and children as they were when the export began", async () => {
  const db = getDb()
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
  await db.evalDatasets.bulkPut([dataset, { ...dataset, id: "gone" }])
  await db.evalCases.bulkPut([testCase, { ...testCase, id: "gone-case", datasetId: "gone" }])
  await db.evalDatasetVersions.put(version)
  const children: unknown[] = []
  for await (const part of buildBackupSections(
    { includeSessions: false, includeApiKey: false, includeCoreData: true },
    { storage: null, pageSize: 1 }
  )) {
    if (part.section === "evalDatasets" && (part.rows[0] as { id: string }).id === "gone") {
      await db.transaction(
        "rw",
        [db.evalDatasets, db.evalCases, db.evalDatasetVersions],
        async () => {
          await db.evalDatasets.delete("gone")
          await db.evalCases.delete("gone-case")
          await db.evalDatasets.put({ ...dataset, id: "added" })
          await db.evalCases.put({ ...testCase, datasetId: "added", id: "late-case" })
          await db.evalDatasetVersions.put({
            ...version,
            datasetId: "added",
            id: "late-version",
            caseIds: ["late-case"],
          })
        }
      )
    }
    if (part.section === "evalCases" || part.section === "evalDatasetVersions")
      children.push(...part.rows)
  }
  expect(children).toMatchObject([{ id: "case" }, { id: "gone-case" }, { id: "v" }])
})

async function collect(source: AsyncIterable<BackupStreamReadEvent>) {
  const events: BackupStreamReadEvent[] = []
  for await (const event of source) events.push(event)
  return events
}

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(async () => {
  await dbFixture.restore()
  const db = getDb()
  await Promise.all([db.characters.clear(), db.skills.clear(), db.teams.clear()])
})

describe("buildBackupStream", () => {
  it("emits passphrase-wrapped retrieval keys only for an encrypted stream", async () => {
    const envelope = {
      version: 1 as const,
      profileId: "memory-shared",
      keyId: "dek-memory",
      encryption: {
        enabled: true as const,
        format: "aes-gcm-chunks-v1" as const,
        algorithm: "AES-GCM" as const,
        kdf: {
          algorithm: "PBKDF2" as const,
          hash: "SHA-256" as const,
          iterations: 600_000,
          salt: "salt",
        },
        noncePrefix: "nonce",
      },
      ciphertext: "wrapped",
    }
    const profileDekStore = {
      listProfileIds: jest.fn(async () => ["memory-shared"]),
      exportPortable: jest.fn(async () => envelope),
    }
    const sections = []
    for await (const section of buildBackupSections(
      { includeSessions: false, includeApiKey: false },
      { encryption: { passphrase: "backup-passphrase" }, profileDekStore, storage: null }
    )) {
      sections.push(section)
    }

    expect(sections).toContainEqual({ section: "retrievalProfileDeks", rows: [envelope] })
  })

  it("reads portable data in bounded pages while applying v3 privacy filters", async () => {
    const db = getDb()
    await saveSettings({ apiKey: "raw-secret", defaultModel: "test" })
    await db.characters.bulkPut([
      {
        id: "builtin",
        name: "Builtin",
        avatarColor: "black",
        systemPrompt: "x",
        isBuiltIn: true,
        createdAt: 1,
        updatedAt: 1,
      },
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `user-${index}`,
        name: `User ${index}`,
        avatarColor: "black",
        systemPrompt: "x",
        isBuiltIn: false,
        createdAt: index + 2,
        updatedAt: index + 2,
      })),
    ])
    await db.mcpServers.put({
      id: "mcp-secret",
      name: "Secret MCP",
      transport: "stdio",
      config: { command: "tool", env: { API_KEY: "mcp-raw-secret", COLOR: "blue" } },
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    })

    const events = await collect(
      readBackupStream(
        buildBackupStream(
          {
            includeSessions: false,
            includeApiKey: false,
            includePlugins: false,
            includeMemories: false,
          },
          { pageSize: 2, maxChunkBytes: 16_384, storage: null }
        )
      )
    )
    const characterChunks = events.filter(
      (event): event is Extract<BackupStreamReadEvent, { kind: "chunk" }> =>
        event.kind === "chunk" && event.section === "characters"
    )
    const settings = events.find((event) => event.kind === "chunk" && event.section === "settings")
    const mcpRows = events.flatMap((event) =>
      event.kind === "chunk" && event.section === "mcpServers" ? event.rows : []
    )
    const mcpManifest = events.flatMap((event) =>
      event.kind === "chunk" && event.section === "mcpCredentialManifest" ? event.rows : []
    )

    expect(characterChunks.every((chunk) => chunk.rows.length <= 2)).toBe(true)
    expect(characterChunks.flatMap((chunk) => chunk.rows)).toEqual(
      expect.arrayContaining(
        Array.from({ length: 5 }, (_, index) => expect.objectContaining({ id: `user-${index}` }))
      )
    )
    expect(characterChunks.flatMap((chunk) => chunk.rows)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "builtin" })])
    )
    expect(settings).toEqual(
      expect.objectContaining({ rows: [expect.not.objectContaining({ apiKey: "raw-secret" })] })
    )
    expect(JSON.stringify(mcpRows)).not.toContain("mcp-raw-secret")
    expect(mcpManifest).toEqual([
      { serverId: "mcp-secret", references: ["mcp/mcp-secret/env/API_KEY"] },
    ])
  })

  it("streams retrieval tombstones under the same per-entity gating as their content", async () => {
    const db = getDb()
    await db.retrievalTombstones.bulkPut([
      {
        id: "tomb-mem",
        entityType: "memory",
        entityId: "mem_1",
        corpusId: "memory",
        createdAt: 10,
        acknowledgedDeviceIds: ["dev-a"],
        pendingDeviceIds: ["dev-b"],
      },
      {
        id: "tomb-ckpt",
        entityType: "compaction_checkpoint",
        entityId: "ckpt_1",
        corpusId: "sessions",
        createdAt: 11,
        acknowledgedDeviceIds: [],
        pendingDeviceIds: [],
      },
    ])

    const events = await collect(
      readBackupStream(
        buildBackupStream(
          { includeSessions: false, includeApiKey: false, includeMemories: false },
          { pageSize: 50, storage: null }
        )
      )
    )
    const tombstoneRows = events.flatMap((event) =>
      event.kind === "chunk" && event.section === "retrievalTombstones" ? event.rows : []
    )
    expect(events[0]).toMatchObject({ kind: "header", manifest: { appVersion: "9.8.7" } })
    // includeMemories:false + includeSessions:false leaves no tombstone slice.
    expect(tombstoneRows).toEqual([])

    const fullEvents = await collect(
      readBackupStream(
        buildBackupStream({ includeSessions: false, includeApiKey: false }, { storage: null })
      )
    )
    const fullRows = fullEvents.flatMap((event) =>
      event.kind === "chunk" && event.section === "retrievalTombstones" ? event.rows : []
    )
    // The memory tombstone streams; the checkpoint one stays gated off.
    expect(fullRows).toEqual([expect.objectContaining({ id: "tomb-mem" })])
  })

  it("emits a section for every catalog-bound portable payload field", async () => {
    const events = await collect(
      readBackupStream(
        buildBackupStream(
          { includeSessions: true, includeApiKey: false },
          { pageSize: 2, storage: null }
        )
      )
    )
    const sections = new Set(
      events.flatMap((event) => (event.kind === "chunk" ? [event.section] : []))
    )

    for (const field of new Set(Object.values(PORTABLE_BACKUP_BINDINGS))) {
      expect(sections).toContain(field)
    }
  })

  it("streams provider profile documents as tagged rows instead of one aggregate", async () => {
    const db = getDb()
    await db.providerProfiles.put({
      id: "provider-1",
      displayName: "Provider",
      deploymentRefs: ["deployment-1"],
    })
    await db.deploymentProfiles.put({
      id: "deployment-1",
      providerRef: "provider-1",
      endpoint: "https://example.com",
      transportProfileRef: "transport-1",
      models: [],
    })
    await db.transportProfiles.put({
      id: "transport-1",
      protocol: "openai",
      auth: { scheme: "bearer" },
    })

    const events = await collect(
      readBackupStream(
        buildBackupStream(
          {
            includeSessions: false,
            includeApiKey: false,
            includeCoreData: false,
            includePlugins: false,
          },
          { pageSize: 1 }
        )
      )
    )
    const rows = events.flatMap((event) =>
      event.kind === "chunk" && event.section === "providerProfileStore" ? event.rows : []
    ) as Array<{ document: string; value: unknown }>

    expect(rows.map((row) => row.document)).toEqual([
      "manifest",
      "providerProfile",
      "deploymentProfile",
      "transportProfile",
    ])
  })
})

const cloudProvenance = {
  captureId: "46bc6e38-e2f3-4afc-88d7-998581a43532",
  connectionScoped: true as const,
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
  connectionRef: "private-connection",
  identityKey: "private-identity",
  accountId: "private-account",
  authorizationEpoch: "private-epoch",
  accountBinding: { accountId: "private-account" },
}
it("backs up citation-bearing messages with sanitized provenance", async () => {
  const db = getDb()
  await db.remoteDocumentConnections.put({
    captureId: cloudProvenance.captureId,
    providerId: cloudProvenance.providerId,
    connectionRef: "private-connection",
    identityKey: "private-identity",
    capturedAt: 1,
  } as never)
  await db.sessions.put({
    id: "cloud-backup",
    title: "Plan",
    kind: "direct",
    createdAt: 1,
    updatedAt: 1,
  } as never)
  await db.messages.put({
    id: "cloud-message",
    sessionId: "cloud-backup",
    role: "user",
    createdAt: 1,
    parts: [{ type: "file", text: "body", remoteDocument: injectedCloudProvenance }],
    metadata: { mentions: [{ kind: "doc", id: "google:doc" }] },
  } as never)
  const rows: unknown[] = []
  for await (const page of buildBackupSections(
    { includeSessions: true, includeApiKey: false },
    { storage: null }
  )) {
    expect(JSON.stringify(page)).not.toMatch(
      /remoteDocumentConnections|connectionRef|identityKey|private-connection|private-identity/
    )
    if (page.section === "messages") rows.push(...page.rows)
  }
  const row = rows.find((row) => (row as { id: string }).id === "cloud-message") as {
    parts: Array<{ remoteDocument: unknown }>
  }
  expect(row.parts[0].remoteDocument).toEqual(cloudProvenance)
  expect(JSON.stringify(row)).not.toMatch(
    /private-account|authorizationEpoch|accountBinding|connectionRef|identityKey|private-connection|private-identity/
  )
})

it("round-trips personal message marks through backup streaming and restore", async () => {
  const { applyBackupPackage } = await import("./apply-package")
  const db = getDb()
  const personalMarks = [{ person: { kind: "local-person" }, source: "google-docs", markedAt: 10 }]
  await db.sessions.put({
    id: "marked-backup",
    title: "Private",
    kind: "direct",
    createdAt: 1,
    updatedAt: 1,
  })
  await db.messages.put({
    id: "marked-backup-message",
    sessionId: "marked-backup",
    role: "assistant",
    parts: [{ type: "text", text: "private" }],
    metadata: { personalMarks, personalMarkVersion: 1 },
    createdAt: 10,
  })
  const payload: Record<string, unknown[]> = {}
  for await (const event of readBackupStream(
    buildBackupStream(
      { includeSessions: true, includeApiKey: false, includeLocalStorage: false },
      { storage: null }
    )
  )) {
    if (event.kind === "chunk")
      payload[event.section] = [...(payload[event.section] ?? []), ...event.rows]
  }
  await db.messages.delete("marked-backup-message")
  const transcriptPayload = { sessions: payload.sessions, messages: payload.messages }
  await applyBackupPackage(
    {
      version: "3.0",
      manifest: {
        version: "3.0",
        schemaVersion: 3,
        traceId: "marks",
        exportedAt: "2026-11-04T00:00:00.000Z",
        appVersion: "0.1.0",
        backend: "web-dexie",
        integrity: { algorithm: "SHA-256", checksum: "" },
      },
      payload: transcriptPayload as never,
    },
    {
      mergeStrategy: "overwrite",
      includeSessions: true,
      includeApiKey: false,
    }
  )
  expect((await db.messages.get("marked-backup-message"))?.metadata).toEqual({
    personalMarks,
    personalMarkVersion: 1,
  })
})

it("exports an explicit legacy personal mark without rewriting connector history", async () => {
  const db = getDb()
  await db.sessions.put({
    id: "legacy-backup",
    title: "Legacy",
    createdAt: 1,
    updatedAt: 1,
    platformBinding: {
      platform: "lark",
      adapterId: "backup-adapter",
      conversationKey: "chat",
      conversationRef: { platform: "lark", adapterId: "backup-adapter" },
    },
  })
  await db.adapterInstances.put({
    id: "backup-adapter",
    type: "lark",
    settings: { connectedUser: { openId: "owner" } },
  } as never)
  await db.messages.put({
    id: "legacy-backup-message",
    sessionId: "legacy-backup",
    role: "assistant",
    parts: [],
    createdAt: 10,
  })
  let copy: unknown
  for await (const page of buildBackupSections(
    { includeSessions: true, includeApiKey: false, includeLocalStorage: false },
    { storage: null }
  ))
    if (page.section === "messages")
      copy = page.rows.find((row) => (row as { id: string }).id === "legacy-backup-message") ?? copy
  expect(copy).toMatchObject({
    metadata: {
      personalMarks: [
        {
          person: {
            kind: "platform",
            platform: "lark",
            adapterId: "backup-adapter",
            remoteUserId: "owner",
          },
          source: "lark-user",
          markedAt: 10,
        },
      ],
    },
  })
  expect((await db.messages.get("legacy-backup-message"))?.metadata).toBeUndefined()
})

it("streams parent twins and projects canvasComments from contextComments like v3", async () => {
  const db = getDb()
  await db.twins.put({
    id: "twin_stream_1",
    name: "Stream Twin",
    createdAt: 10,
    updatedAt: 20,
  })
  await db.contextComments.put({
    id: "ctx_canvas_1",
    resourceKind: "canvas-document",
    resourceId: "doc_1",
    anchor: {
      kind: "text-range",
      start: 0,
      end: 5,
      lineRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 6 },
    },
    authorId: "u1",
    authorName: "Alice",
    content: "Canvas note",
    reactions: [],
    createdAt: 100,
  })
  await db.contextComments.put({
    id: "ctx_other_1",
    resourceKind: "artifact",
    resourceId: "art_1",
    anchor: { kind: "resource" },
    authorId: "u1",
    authorName: "Alice",
    content: "Artifact note",
    reactions: [],
    createdAt: 101,
  })

  const events = await collect(
    readBackupStream(
      buildBackupStream(
        { includeSessions: false, includeApiKey: false, includeLocalStorage: false },
        { storage: null }
      )
    )
  )
  const twinsRows = events.flatMap((e) =>
    e.kind === "chunk" && e.section === "twins" ? e.rows : []
  )
  const canvasCommentRows = events.flatMap((e) =>
    e.kind === "chunk" && e.section === "canvasComments" ? e.rows : []
  )
  expect(twinsRows).toEqual([expect.objectContaining({ id: "twin_stream_1", name: "Stream Twin" })])
  expect(canvasCommentRows).toEqual([
    expect.objectContaining({ id: "ctx_canvas_1", documentId: "doc_1", content: "Canvas note" }),
  ])
})

it.each([false, true])(
  "keeps dictation consent and vocabulary local with includeApiKey=%s",
  async (includeApiKey) => {
    await saveSettings({
      dictation: { allowUpload: true, autoFormat: true, hotwords: ["private"] },
    })
    for await (const section of buildBackupSections(
      { includeSessions: false, includeApiKey },
      { storage: null }
    )) {
      if (section.section === "settings") {
        expect(section.rows[0]).not.toHaveProperty("dictation")
        return
      }
    }
    throw new Error("Missing settings section")
  }
)
