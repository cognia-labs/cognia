jest.mock("./ingest/ingest-file", () => {
  const actual = jest.requireActual("./ingest/ingest-file")
  return {
    ...actual,
    ingestKnowledgeFile: jest.fn(async () => ({ chunkCount: 1, skipped: false })),
  }
})
jest.mock("@/lib/retrieval/ingest/deps", () => ({
  ...jest.requireActual("@/lib/retrieval/ingest/deps"),
  buildRetrievalIngestDeps: jest.fn(),
}))
jest.mock("@/lib/db/project-chunks", () => ({
  deleteProjectChunksByFile: jest.fn(async () => 1),
  listProjectChunksByFile: jest.fn(async () => []),
}))

import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import {
  createProjectKnowledgeIngestController,
  diffKnowledgeBases,
  snapshotOf,
} from "./wire-ingest"
import { hashContent, ingestKnowledgeFile } from "./ingest/ingest-file"
import { buildRetrievalIngestDeps } from "@/lib/retrieval/ingest/deps"
import { deleteProjectChunksByFile, listProjectChunksByFile } from "@/lib/db/project-chunks"

const ingestMock = ingestKnowledgeFile as jest.Mock
const depsMock = buildRetrievalIngestDeps as jest.Mock
const deleteByFileMock = deleteProjectChunksByFile as jest.Mock
const listByFileMock = listProjectChunksByFile as jest.Mock

function kfile(id: string, content: string) {
  return {
    id,
    name: `${id}.md`,
    type: "text",
    content,
    size: content.length,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}
function project(id: string, files: Array<{ id: string; content: string }>): Project {
  return {
    id,
    name: id,
    roots: [],
    knowledgeBase: files.map((f) => kfile(f.id, f.content)),
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    lastAccessedAt: new Date(),
  } as unknown as Project
}

const store = { deleteDocuments: jest.fn(async () => undefined) }
const okDeps = { vectorBackend: "native", vector: { store, embedding: {} } }

beforeEach(() => {
  ingestMock.mockClear().mockResolvedValue({ chunkCount: 1, skipped: false })
  depsMock.mockReset().mockResolvedValue(okDeps)
  deleteByFileMock.mockClear().mockResolvedValue(1)
  listByFileMock.mockReset().mockResolvedValue([])
  store.deleteDocuments.mockClear()
})

describe("diffKnowledgeBases (pure)", () => {
  it("snapshots each project's files by content hash", () => {
    const snap = snapshotOf([project("p", [{ id: "f1", content: "a" }])])
    expect(snap.get("p")?.get("f1")).toBe(hashContent("a"))
  })

  it("flags new + changed files to ingest and removed files to remove", () => {
    const prev = snapshotOf([
      project("p", [
        { id: "f1", content: "a" },
        { id: "f2", content: "b" },
      ]),
    ])
    const next = [
      project("p", [
        { id: "f1", content: "a-EDITED" },
        { id: "f3", content: "c" },
      ]),
    ]
    const diff = diffKnowledgeBases(prev, next)
    expect(diff.toIngest).toEqual(
      expect.arrayContaining([
        { projectId: "p", fileId: "f1" },
        { projectId: "p", fileId: "f3" },
      ])
    )
    expect(diff.toRemove).toEqual([{ projectId: "p", fileId: "f2" }])
  })

  it("does not emit changes for unchanged files", () => {
    const prev = snapshotOf([project("p", [{ id: "f1", content: "a" }])])
    const diff = diffKnowledgeBases(prev, [project("p", [{ id: "f1", content: "a" }])])
    expect(diff.toIngest).toEqual([])
    expect(diff.toRemove).toEqual([])
  })

  it("ignores a fully-removed project (cascade handles it)", () => {
    const prev = snapshotOf([project("p", [{ id: "f1", content: "a" }])])
    const diff = diffKnowledgeBases(prev, [])
    expect(diff.toRemove).toEqual([])
  })

  it("tolerates a project with an undefined knowledgeBase", () => {
    const p = { id: "p" } as unknown as Project
    const snap = snapshotOf([p])
    expect(snap.get("p")?.size).toBe(0)
    const diff = diffKnowledgeBases(new Map(), [p])
    expect(diff.toIngest).toEqual([])
    expect(diff.toRemove).toEqual([])
  })
})

describe("controller.reconcile", () => {
  it("ingests new files when a backend is configured", async () => {
    const controller = createProjectKnowledgeIngestController()
    await controller.reconcile([project("p", [{ id: "f1", content: "hello" }])])
    expect(ingestMock).toHaveBeenCalledTimes(1)
    expect(ingestMock.mock.calls[0][0].projectId).toBe("p")
  })

  it("still ingests keyword rows while no embedding is configured", async () => {
    const keywordOnly = { vectorBackend: "native" }
    depsMock.mockResolvedValue(keywordOnly)
    const controller = createProjectKnowledgeIngestController()
    await controller.reconcile([project("p", [{ id: "f1", content: "hello" }])])
    expect(ingestMock).toHaveBeenCalledTimes(1)
    expect(ingestMock.mock.calls[0][0].deps).toBe(keywordOnly)
  })

  it("purges a file's vectors from the collection each of them is in (W03)", async () => {
    listByFileMock.mockResolvedValue([
      { vectorDocId: "v1", vectorCollection: "cognia_project_removed" },
      { vectorDocId: "v2", vectorCollection: "cognia_project_removed" },
      { vectorDocId: "v3", vectorCollection: "cognia_project_p" },
      { vectorDocId: "" },
    ])
    const controller = createProjectKnowledgeIngestController()
    await controller.reconcile([project("p", [{ id: "moved", content: "x" }])])
    await controller.reconcile([project("p", [])])
    expect(store.deleteDocuments.mock.calls).toEqual([
      ["cognia_project_removed", ["v1", "v2"]],
      ["cognia_project_p", ["v3"]],
    ])
  })

  it("purges a deleted file's vectors through the cleanup store without an embedding", async () => {
    const cleanupStore = { deleteDocuments: jest.fn(async () => undefined) }
    depsMock.mockResolvedValue({ vectorBackend: "qdrant", cleanupStore })
    listByFileMock.mockResolvedValue([{ vectorDocId: "p__f1__0" }])
    const controller = createProjectKnowledgeIngestController()
    await controller.reconcile([project("p", [{ id: "f1", content: "a" }])])
    await controller.reconcile([project("p", [])])
    expect(cleanupStore.deleteDocuments).toHaveBeenCalledWith("cognia_project_p", ["p__f1__0"])
  })

  it("does not re-ingest unchanged files on a second reconcile", async () => {
    const controller = createProjectKnowledgeIngestController()
    const projects = [project("p", [{ id: "f1", content: "hello" }])]
    await controller.reconcile(projects)
    ingestMock.mockClear()
    await controller.reconcile(projects)
    expect(ingestMock).not.toHaveBeenCalled()
  })

  it("keeps a failed file out of the snapshot so the next reconcile retries it", async () => {
    ingestMock.mockRejectedValueOnce(new Error("transient io failure"))
    const controller = createProjectKnowledgeIngestController()
    const projects = [project("p", [{ id: "f1", content: "hello" }])]
    await controller.reconcile(projects)
    expect(ingestMock).toHaveBeenCalledTimes(1)

    await controller.reconcile(projects)
    expect(ingestMock).toHaveBeenCalledTimes(2)
  })

  it("removes chunks (local + remote) for a deleted file", async () => {
    listByFileMock.mockResolvedValue([{ vectorDocId: "p__f1__0" }])
    const controller = createProjectKnowledgeIngestController()
    await controller.reconcile([project("p", [{ id: "f1", content: "a" }])])
    await controller.reconcile([project("p", [])])
    expect(deleteByFileMock).toHaveBeenCalledWith("p", "f1")
    expect(store.deleteDocuments).toHaveBeenCalledWith("cognia_project_p", ["p__f1__0"])
  })

  it("still drops local rows when the remote purge throws", async () => {
    listByFileMock.mockResolvedValue([{ vectorDocId: "p__f1__0" }])
    store.deleteDocuments.mockRejectedValueOnce(new Error("remote down"))
    const controller = createProjectKnowledgeIngestController()
    await controller.reconcile([project("p", [{ id: "f1", content: "a" }])])
    await controller.reconcile([project("p", [])])
    expect(deleteByFileMock).toHaveBeenCalledWith("p", "f1")
  })
})

describe("controller manual reindex", () => {
  it("reindexFile forces ingest (skipUnchanged false)", async () => {
    const controller = createProjectKnowledgeIngestController()
    await controller.reindexFile("p", kfile("f1", "x") as never)
    expect(ingestMock).toHaveBeenCalledTimes(1)
    expect(ingestMock.mock.calls[0][0].skipUnchanged).toBe(false)
  })

  it("reindexProject on a project with no knowledgeBase is a no-op", async () => {
    const controller = createProjectKnowledgeIngestController()
    await controller.reindexProject({ id: "p" } as unknown as Project)
    expect(ingestMock).not.toHaveBeenCalled()
  })

  it("reindexProject ingests every file and updates the snapshot", async () => {
    const controller = createProjectKnowledgeIngestController()
    const p = project("p", [
      { id: "f1", content: "a" },
      { id: "f2", content: "b" },
    ])
    await controller.reindexProject(p)
    expect(ingestMock).toHaveBeenCalledTimes(2)
    // A follow-up reconcile with the same content is now a no-op.
    ingestMock.mockClear()
    await controller.reconcile([p])
    expect(ingestMock).not.toHaveBeenCalled()
  })
})

it("reconciles structure-only edits so stale navigation cannot survive a generation", () => {
  const current = project("p", [{ id: "f1", content: "a" }])
  const previous = snapshotOf([current])
  current.knowledgeBase[0].structure = {
    version: 1,
    contentHash: hashContent("a"),
    textLength: 1,
    nodes: [],
    pages: [],
  }
  expect(diffKnowledgeBases(previous, [current]).toIngest).toEqual([
    { projectId: "p", fileId: "f1" },
  ])
})
