import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import {
  deleteArtifactSourcesInTransaction,
  deleteCanvasSourceInTransaction,
  documentOrigin,
  documentSourceTables,
  registerArtifactSources,
  resolveDocumentSources,
} from "./document-sources"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterEach(() => registerArtifactSources(() => ({})))
afterAll(fixture.dispose)

const rows = [
  { kind: "artifact", sourceId: "source" },
  { kind: "canvas", sourceId: "source" },
] as const

it("distinguishes an orphaned artifact from an independent document or installed app", () => {
  const live = new Set(["session"])
  expect(documentOrigin("artifact", undefined, live).originAlive).toBe(false)
  expect(documentOrigin("canvas", undefined, live).originAlive).toBe(true)
  expect(documentOrigin("artifact", "standalone", live)).toEqual({
    originAlive: true,
    originSessionId: undefined,
    sessionIds: [],
  })
  expect(documentOrigin("artifact", "missing", live, true)).toEqual({
    originAlive: true,
    originSessionId: "missing",
    sessionIds: [],
  })
  expect(documentOrigin("artifact", "session", live, true).sessionIds).toEqual(["session"])
})

it("uses a loaded document only until its durable owner becomes available", async () => {
  const db = getDb()
  const pending = { sessionId: "pending" }
  registerArtifactSources(
    () => ({ source: pending }),
    () => ({ source: pending })
  )
  const initial = await resolveDocumentSources(db, rows)
  expect(initial.get("artifact:source")?.loaded).toBe(pending)
  expect(initial.get("canvas:source")?.loaded).toBe(pending)
  const base = { id: "source", title: "title", content: "body", createdAt: 1, updatedAt: 1 }
  await db.artifacts.put({
    ...base,
    sessionId: "saved",
    messageId: "message",
    type: "html",
    version: 1,
  })
  await db.canvasDocuments.put({ ...base, type: "text", language: "markdown" })
  const saved = await resolveDocumentSources(db, rows)
  expect(saved.get("artifact:source")?.sessionId).toBe("saved")
  expect(saved.get("artifact:source")?.loaded).toBeUndefined()
  expect(saved.get("canvas:source")?.sessionId).toBeUndefined()
  expect(saved.get("canvas:source")?.loaded).toBeUndefined()
})

it("uses the same bounded table set for a cold cascade and preserves unrelated comments", async () => {
  const db = getDb()
  expect(documentSourceTables(db, [{ kind: "image" }], "purge")).toEqual([])
  expect(documentSourceTables(db, rows, "read").map((table) => table.name)).toEqual([
    "artifacts",
    "artifactAppInstalls",
    "canvasDocuments",
  ])
  for (const resourceKind of ["canvas-document", "project-file"] as const) {
    await db.contextComments.put({
      id: resourceKind,
      resourceKind,
      resourceId: "source",
      anchor: { kind: "resource" },
      authorId: "owner",
      authorName: "Owner",
      content: "comment",
      createdAt: 1,
      reactions: [],
    })
  }
  await db.artifactVersions.put({
    id: "v",
    artifactId: "source",
    content: "old",
    version: 1,
    createdAt: 1,
  })
  await db.transaction("rw", documentSourceTables(db, rows, "purge"), async () => {
    await deleteArtifactSourcesInTransaction(db, ["source"])
    await deleteCanvasSourceInTransaction(db, "source")
  })
  expect(await db.artifactVersions.count()).toBe(0)
  expect(await db.contextComments.toCollection().primaryKeys()).toEqual(["project-file"])
})
