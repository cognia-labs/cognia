/** @jest-environment jsdom */
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { applyBackupPackage } from "./apply-package"
import { buildBackupPackage } from "./build-package"
import { buildBackupStream } from "./build-stream"
import { applyBackupStreamPackage, readStreamForPreview } from "./read-stream-package"
import { CopyCandidates, planRestoreCopies, RestoreCopies, remapToCopies } from "./restore-copies"
import type { ImportSummary } from "./types"

const fixture = createDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const EXPORT = { includeSessions: true, includeApiKey: false, includeSettings: false }
const RESTORE = { mergeStrategy: "duplicate", includeSessions: true, includeApiKey: false } as const
const EXTRAS = { storage: null, projectMcp: async () => [] }

const at = { createdAt: 1, updatedAt: 1 }

/** One row of everything that is named, and one of everything that names it. */
const ROWS: Record<string, Record<string, unknown>[]> = {
  characters: [
    { id: "char", name: "C", skillIds: ["skill"], mcpServerIds: ["mcp"], twinId: "twin", ...at },
  ],
  skills: [{ id: "skill", name: "S", content: "", ...at }],
  skillResources: [{ id: "res", skillId: "skill", name: "a.md", path: "a.md", ...at }],
  mcpServers: [
    { id: "mcp", name: "M", config: { type: "http", url: "https://example.com" }, ...at },
  ],
  teams: [
    {
      id: "team",
      name: "T",
      supervisorCharacterId: "char",
      mcpServerIds: ["mcp"],
      members: [{ characterId: "char", handoffTargets: ["char"], mcpServerIdsOverride: ["mcp"] }],
      ...at,
    },
  ],
  promptPresets: [{ id: "preset", name: "P", content: "", skillIds: ["skill"], ...at }],
  sessions: [
    {
      id: "conv",
      title: "V",
      characterId: "char",
      teamId: "team",
      activePresetId: "preset",
      disabledSkillIds: ["skill"],
      ...at,
    },
  ],
  messages: [
    { id: "msg", sessionId: "conv", role: "assistant", parts: [], senderId: "char", ...at },
  ],
  artifacts: [
    { id: "art", sessionId: "conv", messageId: "msg", title: "A", content: "", version: 1, ...at },
  ],
  artifactVersions: [{ id: "artver", artifactId: "art", version: 1, content: "", ...at }],
  artifactPublications: [
    { publicationId: "pub", artifactId: "art", sourceVersion: 1, digest: "d", createdAt: 1 },
  ],
  artifactAppData: [{ artifactId: "art", key: "k", value: 1, updatedAt: 1 }],
  artifactAppDataSnapshots: [{ artifactId: "art", publicationId: "pub", entries: [], ...at }],
  canvasDocuments: [
    {
      id: "doc",
      title: "D",
      content: "",
      currentVersionId: "docver",
      sourceArtifactId: "art",
      ...at,
    },
  ],
  canvasVersions: [{ id: "docver", documentId: "doc", content: "", title: "D", ...at }],
  canvasSessions: [{ id: "docsession", documentId: "doc", ownerId: "o", ...at }],
  contextComments: [
    {
      id: "comment",
      resourceId: "doc",
      resourceKind: "canvas-document",
      content: "first",
      authorId: "u",
      authorName: "U",
      anchor: { kind: "resource" },
      createdAt: 1,
    },
    {
      id: "reply",
      parentId: "comment",
      resourceId: "doc",
      resourceKind: "canvas-document",
      content: "second",
      authorId: "u",
      authorName: "U",
      anchor: { kind: "resource" },
      createdAt: 2,
    },
  ],
  twins: [{ id: "twin", name: "W", ...at }],
  twinSources: [{ id: "source", twinId: "twin", status: "parsed", kind: "note", ...at }],
  twinChunks: [
    {
      id: "chunk",
      twinId: "twin",
      sourceId: "source",
      content: "c",
      contentRedacted: "c",
      vectorCollection: "cognia_twin_twin",
      vectorDocId: "vector",
      createdAt: 1,
    },
  ],
  twinProfile: [
    {
      id: "twin",
      twinId: "twin",
      styleSamples: [{ id: "x", sourceChunkId: "chunk" }],
      playbooks: [
        { id: "y", examples: [{ sourceChunkIds: ["chunk"] }], promotedToSkillId: "skill" },
      ],
      entities: [],
      decisions: [],
      updatedAt: 1,
    },
  ],
  twinJobs: [
    { id: "job", twinId: "twin", sourceIds: ["source"], outputDraftIds: ["draft"], queuedAt: 1 },
  ],
  twinDrafts: [
    {
      id: "draft",
      twinId: "twin",
      jobId: "job",
      provenance: { chunkIds: ["chunk"], rationale: "" },
      acceptedAsId: "char",
      createdAt: 1,
    },
  ],
  scheduledTasks: [
    {
      id: "task",
      name: "N",
      status: "paused",
      onSuccessTaskIds: '["task"]',
      payload: '{"characterId":"char","sessionId":"conv","prompt":"char"}',
    },
  ],
  botDefinitions: [{ id: "botdef", name: "B", character: "char", ...at }],
  botInstallations: [{ id: "bot", definitionId: "botdef", config: {}, ...at }],
  petCharacterBindings: [{ characterId: "char", updatedAt: "2026-01-01" }],
  libraryItems: [{ key: "artifact:art", kind: "artifact", sourceId: "art", ...at }],
}

const NAMED = [
  "characters",
  "skills",
  "mcpServers",
  "teams",
  "promptPresets",
  "sessions",
  "messages",
  "artifacts",
  "canvasDocuments",
  "canvasVersions",
  "twins",
  "twinSources",
  "twinChunks",
  "twinJobs",
  "twinDrafts",
  "scheduledTasks",
  "botDefinitions",
]

async function seed(): Promise<void> {
  const db = getDb()
  for (const [table, rows] of Object.entries(ROWS)) {
    await db.table(table).clear()
    await db.table(table).bulkPut(structuredClone(rows))
  }
}

async function restorePackage(): Promise<ImportSummary> {
  const pkg = JSON.parse(JSON.stringify(await buildBackupPackage(EXPORT, EXTRAS)))
  return applyBackupPackage(pkg, RESTORE, EXTRAS)
}

async function streamBytes(): Promise<() => AsyncIterable<Uint8Array>> {
  const parts: Uint8Array[] = []
  for await (const part of buildBackupStream(EXPORT, EXTRAS)) parts.push(part)
  return async function* () {
    yield* parts
  }
}

async function restoreStream(): Promise<ImportSummary> {
  return applyBackupStreamPackage(await streamBytes(), RESTORE, EXTRAS)
}

/** What the file dialog does with a small stream: preview it whole, then apply that. */
async function restorePreviewedStream(): Promise<ImportSummary> {
  const preview = await readStreamForPreview((await streamBytes())())
  if (preview.mode !== "buffered") throw new Error("expected a buffered preview")
  return applyBackupPackage(preview.pkg, RESTORE, { ...EXTRAS, ...preview.extras })
}

describe.each([
  ["package", restorePackage],
  ["stream", restoreStream],
  ["previewed stream", restorePreviewedStream],
])("a duplicate restore of a %s", (_name, restore) => {
  let summary: ImportSummary
  const before: Record<string, unknown[]> = {}
  const copies: Record<string, string> = {}
  const copied = async (table: string, index = "id") => {
    const original = new Set(ROWS[table]!.map((row) => row[index]))
    const rows: Record<string, unknown>[] = await getDb().table(table).toArray()
    return rows.filter((row) => !original.has(row[index]))
  }

  beforeEach(async () => {
    await seed()
    for (const table of Object.keys(ROWS)) before[table] = await getDb().table(table).toArray()
    summary = await restore()
    for (const table of NAMED) {
      const [row, ...more] = await copied(table)
      expect({ table, more }).toEqual({ table, more: [] })
      copies[ROWS[table]![0]!.id as string] = row!.id as string
    }
  })

  it("leaves every original row as it was", async () => {
    for (const [table, rows] of Object.entries(before)) {
      expect({ table, rows: await getDb().table(table).toArray() }).toEqual({
        table,
        rows: expect.arrayContaining(rows),
      })
    }
  })

  it("keeps skill files, artifact history and canvas history with the copies", async () => {
    expect(await copied("skillResources")).toEqual([
      expect.objectContaining({ skillId: copies.skill }),
    ])
    expect(await copied("artifactVersions")).toEqual([
      expect.objectContaining({ artifactId: copies.art }),
    ])
    expect(await copied("canvasVersions")).toEqual([
      expect.objectContaining({ documentId: copies.doc }),
    ])
    expect(await copied("canvasSessions")).toEqual([
      expect.objectContaining({ documentId: copies.doc }),
    ])
    expect(await copied("canvasDocuments")).toEqual([
      expect.objectContaining({ currentVersionId: copies.docver, sourceArtifactId: copies.art }),
    ])
  })

  it("copies each comment once, on the copied document and under the copied parent", async () => {
    const comments = await copied("contextComments")
    expect(comments.map((row) => row.content).sort()).toEqual(["first", "second"])
    const first = comments.find((row) => row.content === "first")!
    const second = comments.find((row) => row.content === "second")!
    expect([first.resourceId, second.resourceId]).toEqual([copies.doc, copies.doc])
    expect(second.parentId).toBe(first.id)
    expect((summary.added.contextComments ?? 0) + (summary.added.canvasComments ?? 0)).toBe(2)
  })

  it("gives the copied twin its sources, fragments, profile, jobs and drafts", async () => {
    expect(await copied("twinSources")).toEqual([expect.objectContaining({ twinId: copies.twin })])
    expect(await copied("twinChunks")).toEqual([
      expect.objectContaining({
        twinId: copies.twin,
        sourceId: copies.source,
        // Removing the copy deletes by these two; neither may reach the original.
        vectorCollection: `cognia_twin_${copies.twin}`,
        vectorDocId: copies.chunk,
      }),
    ])
    expect(await copied("twinProfile")).toEqual([
      expect.objectContaining({
        id: copies.twin,
        twinId: copies.twin,
        styleSamples: [{ id: "x", sourceChunkId: copies.chunk }],
        playbooks: [
          {
            id: "y",
            examples: [{ sourceChunkIds: [copies.chunk] }],
            promotedToSkillId: copies.skill,
          },
        ],
      }),
    ])
    expect(await copied("twinJobs")).toEqual([
      expect.objectContaining({
        twinId: copies.twin,
        sourceIds: [copies.source],
        outputDraftIds: [copies.draft],
      }),
    ])
    expect(await copied("twinDrafts")).toEqual([
      expect.objectContaining({
        twinId: copies.twin,
        jobId: copies.job,
        provenance: { chunkIds: [copies.chunk], rationale: "" },
        acceptedAsId: copies.char,
      }),
    ])
  })

  it("points agents, conversations and schedules at the copies", async () => {
    expect(await copied("characters")).toEqual([
      expect.objectContaining({
        skillIds: [copies.skill],
        mcpServerIds: [copies.mcp],
        twinId: copies.twin,
      }),
    ])
    expect(await copied("teams")).toEqual([
      expect.objectContaining({
        supervisorCharacterId: copies.char,
        mcpServerIds: [copies.mcp],
        members: [
          {
            characterId: copies.char,
            handoffTargets: [copies.char],
            mcpServerIdsOverride: [copies.mcp],
          },
        ],
      }),
    ])
    expect(await copied("promptPresets")).toEqual([
      expect.objectContaining({ skillIds: [copies.skill] }),
    ])
    expect(await copied("sessions")).toEqual([
      expect.objectContaining({
        characterId: copies.char,
        teamId: copies.team,
        activePresetId: copies.preset,
        disabledSkillIds: [copies.skill],
      }),
    ])
    expect(await copied("messages")).toEqual([
      expect.objectContaining({ sessionId: copies.conv, senderId: copies.char }),
    ])
    expect(await copied("artifacts")).toEqual([
      expect.objectContaining({ sessionId: copies.conv, messageId: copies.msg }),
    ])
    const [task] = await copied("scheduledTasks")
    expect(JSON.parse(task!.onSuccessTaskIds as string)).toEqual([copies.task])
    expect(JSON.parse(task!.payload as string)).toEqual({
      characterId: copies.char,
      sessionId: copies.conv,
      prompt: "char",
    })
    expect(await copied("botDefinitions")).toEqual([
      expect.objectContaining({ character: copies.char }),
    ])
    expect(await copied("botInstallations")).toEqual([
      expect.objectContaining({ definitionId: copies.botdef }),
    ])
    expect(await copied("petCharacterBindings", "characterId")).toEqual([
      expect.objectContaining({ characterId: copies.char }),
    ])
    expect(await copied("libraryItems", "key")).toEqual([
      expect.objectContaining({ key: `artifact:${copies.art}`, sourceId: copies.art }),
    ])
  })

  it("moves app data to the copied artifact and leaves its publications behind", async () => {
    const db = getDb()
    expect(await db.artifactAppData.where("artifactId").equals(copies.art!).toArray()).toEqual([
      expect.objectContaining({ key: "k", value: 1 }),
    ])
    expect(await db.artifactPublications.count()).toBe(1)
    expect(await db.artifactAppDataSnapshots.count()).toBe(1)
    expect(summary.skipped).toMatchObject({ artifactPublications: 1, artifactAppDataSnapshots: 1 })
  })
})

describe("planning copies", () => {
  const candidates = (rows: Record<string, unknown[]>) => {
    const result = new CopyCandidates()
    for (const [section, list] of Object.entries(rows)) result.add(section, list)
    return result
  }

  it("copies only rows that exist here and are not built in", async () => {
    const db = getDb()
    await db.skills.bulkPut([
      { id: "mine", name: "a", content: "", ...at },
      { id: "shipped", name: "b", content: "", isBuiltIn: true, ...at },
    ])
    const copies = await planRestoreCopies(
      db,
      candidates({ skills: [{ id: "mine" }, { id: "shipped" }, { id: "new" }, null] }),
      { mergeStrategy: "duplicate", includeSessions: true }
    )
    expect([...copies.ids("skills").keys()]).toEqual(["mine"])
    expect(
      remapToCopies(
        "skillResources",
        [{ skillId: "mine" }, { skillId: "shipped" }, { skillId: "new" }],
        copies
      )
    ).toEqual([
      { skillId: copies.copyOf("skills", "mine") },
      { skillId: "shipped" },
      { skillId: "new" },
    ])
  })

  it("plans nothing for another strategy, and no conversation that is not restored", async () => {
    const db = getDb()
    await db.sessions.put({ id: "conv", title: "", ...at } as never)
    const named = candidates({ sessions: [{ id: "conv" }] })
    expect(
      (await planRestoreCopies(db, named, { mergeStrategy: "overwrite", includeSessions: true }))
        .empty
    ).toBe(true)
    expect(
      (await planRestoreCopies(db, named, { mergeStrategy: "duplicate", includeSessions: false }))
        .empty
    ).toBe(true)
  })

  it("T005 keeps copied task dependencies and execution workspaces on the restored copies", () => {
    const copies = new RestoreCopies()
    copies.ids("scheduledTasks").set("producer", "new-producer")
    const trigger = JSON.stringify({ type: "event", dependsOn: ["producer", "external"] })
    const context = { projectId: "p", workspaceBinding: { kind: "project", projectId: "p" } }
    const payload = JSON.stringify({ executionContext: context, prompt: "p" })
    const [copy] = remapToCopies("scheduledTasks", [{ payload, trigger }], copies, {
      projects: new Map([["p", "copy-p"]]),
    })
    expect(JSON.parse(copy.trigger)).toEqual({
      type: "event",
      dependsOn: ["new-producer", "external"],
    })
    expect(JSON.parse(copy.payload)).toEqual({
      prompt: "p",
      executionContext: {
        projectId: "copy-p",
        workspaceBinding: { kind: "project", projectId: "copy-p" },
      },
    })
  })

  it("leaves a value it cannot read alone and shares what did not change", () => {
    const copies = new RestoreCopies()
    copies.ids("characters").set("char", "copy")
    const broken = { payload: "{not json", onSuccessTaskIds: 3, createdBy: null }
    const untouched = { payload: '{"characterId":"other"}' }
    const [first, second] = remapToCopies("scheduledTasks", [broken, untouched], copies)
    expect(first).toBe(broken)
    expect(second).toBe(untouched)
  })

  it("resolves a reference to an authored row through the authored ids", () => {
    const [app] = remapToCopies("workflowApps", [{ workflowId: "flow" }], new RestoreCopies(), {
      workflows: new Map([["flow", "flow-copy"]]),
    })
    expect(app).toEqual({ workflowId: "flow-copy" })
  })

  it("renames a collection that does not carry the twin's id", () => {
    const copies = new RestoreCopies()
    copies.ids("twins").set("twin", "twin-copy")
    const [chunk] = remapToCopies(
      "twinChunks",
      [{ id: "c", twinId: "twin", sourceId: "s", vectorCollection: "shared", vectorDocId: "v" }],
      copies
    )
    expect(chunk).toEqual({
      id: "c",
      twinId: "twin-copy",
      sourceId: "s",
      vectorCollection: "shared_twin-copy",
      vectorDocId: "v",
    })
  })
})
