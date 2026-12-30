/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { flushPendingAccountWrites } from "@/lib/accounts/pending-write-flush"
import { startArtifactDexieBridge } from "@/lib/artifacts/dexie-bridge"
import { revealArtifactInWorkspace } from "@/lib/artifacts/reveal"
import { moveSessionWorkspaceRouted } from "@/lib/chat/session-workspace-move-writes"
import {
  DEFAULT_PROJECT_ID,
  restampSessionOwnedRows,
  sessionOwnedRowTables,
} from "@/lib/db/project-scope"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { removeWorkspace } from "@/lib/workspace/project-writes"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { useChatStore } from "@/stores/chat"
import { useProjectStore } from "@/stores/project/project-store"
import { createArtifactAPI } from "./artifact-api"
import { initializePluginPermissions } from "./permission-api"

jest.mock("@/lib/project-knowledge/ingest/persist", () => ({
  dropProjectVectorCollection: jest.fn(),
}))

const fixture = createDbTestFixture({ seeded: false })
const api = createArtifactAPI("workspace-test")
let stop: () => void
beforeAll(fixture.initialize)
afterAll(fixture.dispose)
beforeEach(async () => {
  await fixture.restore()
  initializePluginPermissions("workspace-test", ["artifact:read", "artifact:write"])
  const db = getDb()
  for (const id of ["A", "B"]) {
    const sessionId = "s" + id
    await db.projects.put({
      id,
      name: id,
      roots: [],
      knowledgeBase: [],
      messageCount: 0,
      lastAccessedAt: new Date(1),
      createdAt: new Date(1),
      updatedAt: new Date(1),
      sessionIds: [sessionId],
      sessionCount: 1,
      isArchived: false,
    })
    await db.sessions.put({ id: sessionId, projectId: id, title: id, createdAt: 1, updatedAt: 1 })
  }
  useProjectStore.setState({
    projects: await db.projects.toArray(),
    loaded: true,
    activeProjectId: "B",
  })
  useChatStore.setState({ activeSessionId: "sB" })
  clearWorkingSet()
  stop = startArtifactDexieBridge()
  await flushPendingAccountWrites()
})
afterEach(async () => {
  await flushPendingAccountWrites()
  stop()
})

function clearWorkingSet() {
  useArtifactStore.setState({
    artifacts: {},
    artifactVersions: {},
    activeArtifactIdBySession: {},
    openArtifactIdsBySession: {},
  })
}

async function create(sessionId: string) {
  const id = await api.createArtifact({
    sessionId,
    title: sessionId,
    content: "original",
    type: "document",
    language: "markdown",
  })
  api.updateArtifact(id, { expectedVersion: 1, content: "edited" })
  return id
}

async function expectOwnedBy(id: string, projectId: string) {
  await flushPendingAccountWrites()
  const db = getDb()
  expect(api.getArtifact(id)?.projectId).toBe(projectId)
  expect((await db.artifacts.get(id))?.projectId).toBe(projectId)
  const history = await db.artifactVersions.where("artifactId").equals(id).toArray()
  expect(history.length).toBeGreaterThan(0)
  expect(history.every((version) => version.projectId === projectId)).toBe(true)
}

it("keeps same-project background previews out of the focused conversation", async () => {
  const foreground = await create("sB")
  await getDb().sessions.put({
    id: "sOther",
    projectId: "B",
    title: "Other",
    createdAt: 1,
    updatedAt: 1,
  })
  const background = await create("sOther")
  expect(api.getArtifact(background)?.projectId).toBe("B")
  const tabs = useArtifactStore.getState().openArtifactIdsBySession.sB
  api.openArtifact(background)
  expect(api.getActiveArtifact()?.id).toBe(foreground)
  expect(useArtifactStore.getState().openArtifactIdsBySession.sB).toEqual(tabs)
  expect(revealArtifactInWorkspace(background)?.id).toBe(background)
  expect(api.getActiveArtifact()?.id).toBe(background)
  expect(api.getArtifact(background)?.sessionId).toBe("sOther")
})

it("stages a background restore in its own session without changing the foreground return path", async () => {
  const foreground = await create("sB")
  const background = await create("sA")
  const [version] = api.listVersions(background)
  expect(useArtifactStore.getState().artifactWorkspace.sessionId).toBe("sB")
  api.restoreVersion(background, version.id, 2, { agentAuthored: true })
  const store = useArtifactStore.getState()
  expect(store.getPendingReview(background)?.proposedContent).toBe("original")
  expect(store.activeArtifactIdBySession.sA).toBe(background)
  expect(api.getActiveArtifact()?.id).toBe(foreground)
  expect(store.artifactWorkspace.sessionId).toBe("sB")
})

it("keeps background results with the initiating conversation without replacing the foreground dock", async () => {
  const foreground = await create("sB")
  const background = await create("sA")
  api.openArtifact(background)
  expect(api.getActiveArtifact()?.id).toBe(foreground)
  await expectOwnedBy(background, "A")
  await removeWorkspace("B", "delete-data")
  await expectOwnedBy(background, "A")
  expect(await getDb().artifacts.get(foreground)).toBeUndefined()
})

it.each(["delete-data", "detach"] as const)(
  "preserves moved content and history after %s and another edit",
  async (mode) => {
    const id = await create("sB")
    await flushPendingAccountWrites()
    expect(await moveSessionWorkspaceRouted("sB", "A")).toMatchObject({ status: "moved" })
    await expectOwnedBy(id, "A")
    await removeWorkspace("B", mode)
    await expectOwnedBy(id, "A")
    api.updateArtifact(id, { expectedVersion: 2, content: "after removal" })
    await expectOwnedBy(id, "A")
    expect((await getDb().artifacts.get(id))?.content).toBe("after removal")
  }
)

it("preserves ownership of a detached conversation when a subsequent write crosses the bridge", async () => {
  const id = await create("sB")
  await flushPendingAccountWrites()
  await removeWorkspace("B", "detach")
  api.updateArtifact(id, { expectedVersion: 2, content: "after detach" })
  await expectOwnedBy(id, DEFAULT_PROJECT_ID)
})

it("keeps the old owner on rollback of the enclosing transaction", async () => {
  const id = await create("sB")
  await flushPendingAccountWrites()
  const db = getDb()
  await expect(
    db.transaction("rw", sessionOwnedRowTables(db), async () => {
      await restampSessionOwnedRows("sB", "A", 20, db)
      expect(api.getArtifact(id)?.projectId).toBe("B")
      throw new Error("cancel move")
    })
  ).rejects.toThrow("cancel move")
  await expectOwnedBy(id, "B")
})

it("returns the committed revision from a restore for the next edit", async () => {
  const id = await create("sB")
  const [v1] = api.listVersions(id)
  const restored = api.restoreVersion(id, v1!.id, 2)
  expect(restored).toMatchObject({ version: 3, content: "original" })
  expect(
    api.updateArtifact(id, { expectedVersion: restored.version, content: "next" }).version
  ).toBe(4)
  expect(() => api.restoreVersion(id, "unknown", 4)).toThrow()
})

it.each(["delete-data", "detach"] as const)(
  "applies %s to a standalone artifact even before the first flush",
  async (mode) => {
    const id = await create("")
    expect(api.getArtifact(id)?.projectId).toBe("B")
    expect(await getDb().artifacts.get(id)).toBeUndefined()
    await removeWorkspace("B", mode)
    if (mode === "detach") return expectOwnedBy(id, DEFAULT_PROJECT_ID)
    await flushPendingAccountWrites()
    expect(api.getArtifact(id)).toBeNull()
    expect(await getDb().artifacts.get(id)).toBeUndefined()
    expect(await getDb().artifactVersions.where("artifactId").equals(id).count()).toBe(0)
  }
)

it.each(["delete-data", "detach", "move"] as const)(
  "honors %s when a disposed bridge commits its first flush after workspace removal",
  async (operation) => {
    const bound = await create("sB")
    const standalone = await create("")
    const other = await create("sA")
    const db = getDb()
    expect(await db.artifacts.count()).toBe(0)
    const transaction = db.transaction.bind(db)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const delayed = jest.spyOn(db, "transaction").mockImplementationOnce((...args: unknown[]) => {
      started.resolve()
      return Dexie.Promise.resolve(release.promise.then(() => Reflect.apply(transaction, db, args)))
    })
    try {
      window.dispatchEvent(new Event("pagehide"))
      await started.promise
      stop()
      if (operation === "move") {
        expect(await moveSessionWorkspaceRouted("sB", "A")).toMatchObject({ status: "moved" })
      }
      await removeWorkspace("B", operation === "detach" ? "detach" : "delete-data")
    } finally {
      release.resolve()
      await delayed.mock.results[0].value
      delayed.mockRestore()
    }
    useArtifactStore.setState({
      artifacts: {},
      artifactVersions: {},
      activeArtifactIdBySession: {},
      openArtifactIdsBySession: {},
    })
    stop = startArtifactDexieBridge()
    await flushPendingAccountWrites()
    const detached = operation === "detach" ? DEFAULT_PROJECT_ID : undefined
    for (const [id, owner] of [
      [other, "A"],
      [bound, operation === "move" ? "A" : detached],
      [standalone, detached],
    ] as const) {
      if (owner) {
        expect(api.getArtifact(id)).toMatchObject({ projectId: owner, content: "edited" })
        expect(await api.loadVersions(id)).toMatchObject([{ content: "original" }])
        await expectOwnedBy(id, owner)
      } else {
        expect(api.getArtifact(id)).toBeNull()
        expect(await db.artifacts.get(id)).toBeUndefined()
        expect(await db.artifactVersions.where("artifactId").equals(id).count()).toBe(0)
      }
    }
  }
)

it.each(["delete-data", "detach"] as const)(
  "applies %s to both a failed final write and a subsequent interrupted visit",
  async (operation) => {
    const db = getDb()
    const first = await create("sA")
    const bound = await create("sB")
    const failure = jest.spyOn(db, "transaction").mockRejectedValueOnce(new Error("disk full"))
    try {
      stop()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(failure).toHaveBeenCalledTimes(1)
    } finally {
      failure.mockRestore()
    }
    clearWorkingSet()
    const release = Promise.withResolvers<void>()
    const read = jest
      .spyOn(db.artifacts, "toArray")
      .mockReturnValueOnce(Dexie.Promise.resolve(release.promise.then(() => [])))
    stop = startArtifactDexieBridge()
    let second: string
    let standalone: string
    try {
      second = await create("sA")
      standalone = await create("")
      expect(read).toHaveBeenCalledTimes(1)
      expect(await db.artifacts.count()).toBe(0)
    } finally {
      stop()
      release.resolve()
      read.mockRestore()
    }
    clearWorkingSet()
    await removeWorkspace("B", operation)
    stop = startArtifactDexieBridge()
    await flushPendingAccountWrites()
    for (const id of [first, second]) {
      await expectOwnedBy(id, "A")
      expect(api.getArtifact(id)?.content).toBe("edited")
      expect(await api.loadVersions(id)).toMatchObject([{ content: "original" }])
    }
    for (const id of [bound, standalone]) {
      if (operation === "detach") {
        await expectOwnedBy(id, DEFAULT_PROJECT_ID)
        expect(await api.loadVersions(id)).toMatchObject([{ content: "original" }])
      } else {
        expect(api.getArtifact(id)).toBeNull()
        expect(await db.artifacts.get(id)).toBeUndefined()
        expect(await db.artifactVersions.where("artifactId").equals(id).count()).toBe(0)
      }
    }
  }
)

it("does not revive the old owner when a queued revision lands after a move", async () => {
  const id = await create("sB")
  await flushPendingAccountWrites()
  const db = getDb()
  const move = db.transaction("rw", [...sessionOwnedRowTables(db), db.sessions], async () => {
    await db.sessions.update("sB", { projectId: "A" })
    await restampSessionOwnedRows("sB", "A", 30, db)
  })
  api.updateArtifact(id, { expectedVersion: 2, content: "third" })
  await Promise.all([move, flushPendingAccountWrites()])
  await expectOwnedBy(id, "A")
  expect((await db.artifacts.get(id))?.content).toBe("third")
  expect(await db.artifactVersions.where("artifactId").equals(id).count()).toBe(2)
})

it.each(["detach", "delete-data"] as const)(
  "honors a peer's committed %s for saved and pending standalone artifacts",
  async (mode) => {
    const db = getDb()
    const saved = await create("")
    await flushPendingAccountWrites()
    api.updateArtifact(saved, { expectedVersion: 2, content: "draft" })
    const fresh = await create("")
    const { artifacts, artifactVersions } = useArtifactStore.getState()
    await removeWorkspace("B", mode)
    expect(await db.projects.get("B")).toBeUndefined()
    useArtifactStore.setState({ artifacts, artifactVersions })
    await flushPendingAccountWrites()
    if (mode === "detach") {
      expect((await db.artifacts.get(saved))?.content).toBe("draft")
      for (const id of [fresh, saved]) await expectOwnedBy(id, DEFAULT_PROJECT_ID)
    } else {
      for (const id of [fresh, saved]) {
        expect(await db.artifacts.get(id)).toBeUndefined()
        expect(await db.artifactVersions.where("artifactId").equals(id).count()).toBe(0)
        expect(api.getArtifact(id)).toBeNull()
      }
    }
    expect(await db.syncTombstones.get(["projects", "B"])).toMatchObject({
      projectRemovalMode: mode,
    })
  }
)

it.each(["queued", "saved"] as const)(
  "preserves a %s Files favorite without an origin label on session deletion",
  async (stage) => {
    const db = getDb()
    const { deleteSession } = await import("@/lib/db/sessions")
    const { setLibraryItemFavorite } = await import("@/lib/db/files-library-items")
    const kept = await create("sB")
    const other = await create("sB")
    if (stage === "saved") await flushPendingAccountWrites()
    await setLibraryItemFavorite({ kind: "artifact", sourceId: kept, projectId: "B" }, true)
    expect(Boolean(await db.artifacts.get(kept))).toBe(stage === "saved")
    await deleteSession("sB")
    await flushPendingAccountWrites()
    expect(api.getArtifact(kept)?.content).toBe("edited")
    await expectOwnedBy(kept, "B")
    expect(api.getArtifact(other)).toBeNull()
    expect(await db.artifacts.get(other)).toBeUndefined()
    expect(await db.artifactVersions.where("artifactId").equals(other).count()).toBe(0)
  }
)

it.each(["queued", "wrong-origin", "no-project", "saved", "legacy"] as const)(
  "moves a %s Files favorite by source key when the origin is missing or stale",
  async (stage) => {
    const db = getDb()
    const { setLibraryItemFavorite } = await import("@/lib/db/files-library-items")
    const id = await create("sB")
    const saved = stage === "saved" || stage === "legacy"
    if (saved) await flushPendingAccountWrites()
    const key = "artifact:" + id
    if (stage === "legacy") {
      await db.libraryItems.put({
        key,
        kind: "artifact",
        sourceId: id,
        projectId: "B",
        createdAt: 1,
        updatedAt: 1,
        favoritedAt: 1,
      })
    } else {
      await setLibraryItemFavorite(
        {
          kind: "artifact",
          sourceId: id,
          projectId: stage === "no-project" ? undefined : "B",
          originSessionId: stage === "wrong-origin" ? "old-session" : undefined,
        },
        true
      )
    }
    expect(Boolean(await db.artifacts.get(id))).toBe(saved)
    await moveSessionWorkspaceRouted("sB", "A")
    await removeWorkspace("B", "delete-data")
    await expectOwnedBy(id, "A")
    expect(await db.libraryItems.get(key)).toMatchObject({
      originSessionId: "sB",
      projectId: "A",
      favoritedAt: expect.any(Number),
    })
  }
)

it("keeps a Files document in Default when its session was deleted before a peer detached the workspace", async () => {
  const db = getDb()
  const id = await create("sB")
  await flushPendingAccountWrites()
  await db.libraryItems.put({
    key: "artifact:" + id,
    kind: "artifact",
    sourceId: id,
    originSessionId: "sB",
    projectId: "B",
    ownedByFiles: true,
    createdAt: 1,
    updatedAt: 1,
  })
  await db.syncTombstones.put({ table: "sessions", id: "sB", deletedAt: 100 })
  await db.sessions.delete("sB")
  api.updateArtifact(id, { expectedVersion: 2, content: "kept edit" })
  const { artifacts, artifactVersions } = useArtifactStore.getState()
  await removeWorkspace("B", "detach")
  expect((await db.artifacts.get(id))?.projectId).toBe(DEFAULT_PROJECT_ID)
  useArtifactStore.setState({ artifacts, artifactVersions })
  await flushPendingAccountWrites()
  expect((await db.artifacts.get(id))?.content).toBe("kept edit")
  await expectOwnedBy(id, DEFAULT_PROJECT_ID)
})

it.each(["retained", "detach", "delete-data"] as const)(
  "honors a prior transfer of Files sources after the session and old workspace diverge (%s)",
  async (mode) => {
    const db = getDb()
    const saved = await create("sB")
    await flushPendingAccountWrites()
    const fresh = await create("sB")
    for (const id of [saved, fresh])
      await db.libraryItems.put({
        key: "artifact:" + id,
        kind: "artifact",
        sourceId: id,
        originSessionId: "sB",
        projectId: "B",
        ownedByFiles: true,
        createdAt: 1,
        updatedAt: 1,
      })
    api.updateArtifact(saved, { expectedVersion: 2, content: "retained edit" })
    const { artifacts, artifactVersions } = useArtifactStore.getState()
    await db.transaction("rw", [...sessionOwnedRowTables(db), db.sessions], async () => {
      await db.sessions.update("sB", { projectId: "A" })
      await restampSessionOwnedRows("sB", "A", 30, db)
    })
    await db.syncTombstones.put({ table: "sessions", id: "sB", deletedAt: 100 })
    await db.sessions.delete("sB")
    if (mode !== "retained") await removeWorkspace("B", mode)
    expect((await db.artifacts.get(saved))?.projectId).toBe("A")
    expect((await db.libraryItems.get("artifact:" + fresh))?.projectId).toBe("A")
    useArtifactStore.setState({ artifacts, artifactVersions })
    await flushPendingAccountWrites()
    expect((await db.artifacts.get(saved))?.content).toBe("retained edit")
    for (const id of [saved, fresh]) await expectOwnedBy(id, "A")
  }
)

it("preserves a standalone draft when an older project marker has no removal decision", async () => {
  const db = getDb()
  const id = await create("")
  await db.sessions.delete("sB")
  await db.projects.delete("B")
  await db.syncTombstones.put({ table: "projects", id: "B", deletedAt: 100 })
  await expectOwnedBy(id, DEFAULT_PROJECT_ID)
})

it("reconciles a peer window's deletion and move before the first save", async () => {
  const deleted = await create("sB")
  const saved = await create("sB")
  const moved = await create("sA")
  const db = getDb()
  await db.transaction("rw", [db.sessions, db.syncTombstones, db.libraryItems], async () => {
    await db.libraryItems.put({
      key: "artifact:" + saved,
      kind: "artifact",
      sourceId: saved,
      originSessionId: "sB",
      ownedByFiles: true,
      createdAt: 1,
      updatedAt: 1,
    })
    await db.sessions.update("sA", { projectId: "B" })
    await db.syncTombstones.put({ table: "sessions", id: "sB", deletedAt: 100 })
    await db.sessions.delete("sB")
  })
  await flushPendingAccountWrites()
  expect(await db.artifacts.get(deleted)).toBeUndefined()
  expect(await db.artifactVersions.where("artifactId").equals(deleted).count()).toBe(0)
  const state = useArtifactStore.getState()
  expect(state.artifacts[deleted]).toBeUndefined()
  expect(state.artifactVersions[deleted]).toBeUndefined()
  expect(state.openArtifactIdsBySession.sB).not.toContain(deleted)
  expect(state.artifactWorkspace.recentArtifactIds).not.toContain(deleted)
  await expectOwnedBy(saved, "B")
  await expectOwnedBy(moved, "B")
})

it("refuses to attach a late result to the foreground after its conversation was deleted", async () => {
  await removeWorkspace("A", "delete-data")
  await expect(create("sA")).rejects.toThrow(/session/i)
  expect(api.listArtifacts()).toHaveLength(0)
})

it("aborts after resolving the conversation without creating an artifact", async () => {
  const controller = new AbortController()
  const creating = api.createArtifact({
    sessionId: "sA",
    title: "A",
    content: "result",
    language: "markdown",
    signal: controller.signal,
  })
  controller.abort()
  await expect(creating).rejects.toMatchObject({ name: "AbortError" })
  expect(api.listArtifacts()).toHaveLength(0)
})

it("loads retained versions on demand for a closed artifact after a restart", async () => {
  const id = await create("sA")
  await flushPendingAccountWrites()
  const previous = api.listVersions(id)
  expect(previous).toHaveLength(1)
  stop()
  useArtifactStore.setState({
    artifacts: {},
    artifactVersions: {},
    activeArtifactIdBySession: {},
    openArtifactIdsBySession: {},
  })
  stop = startArtifactDexieBridge()
  await flushPendingAccountWrites()
  expect(api.listVersions(id)).toEqual([])
  const versions = await api.loadVersions(id)
  expect(versions.map((v) => v.id)).toEqual(previous.map((v) => v.id))
  expect(api.restoreVersion(id, versions[0].id, 2)).toMatchObject({
    content: "original",
    version: 3,
    projectId: "A",
  })
})

it("recognizes an unchanged restore after history reload and still requires review for real property edits", async () => {
  const id = await create("sB")
  const store = useArtifactStore.getState()
  store.saveArtifactVersion(id)
  const same = api.listVersions(id).find((version) => version.version === 2)!
  const original = api.getArtifact(id)
  expect(api.restoreVersion(id, same.id, 2, { agentAuthored: true })).toEqual(original)
  expect(api.getArtifact(id)).toBe(original)
  expect(store.getPendingReview(id)).toBeNull()
  expect(api.listVersions(id)).toHaveLength(2)
  expect(() =>
    api.updateArtifact(id, {
      expectedVersion: 2,
      agentAuthored: true,
      metadata: { technology: "different" },
    })
  ).toThrow(/content revision/)
})

it("reviews an agent restore before touching history and saves the previous revision once on acceptance", async () => {
  const id = await api.createArtifact({
    sessionId: "sB",
    title: "Draft",
    content: "first",
    language: "markdown",
  })
  api.updateArtifact(id, {
    expectedVersion: 1,
    title: "Current",
    content: "second",
    metadata: { technology: "special" },
  })
  const [first] = api.listVersions(id)
  const restore = () => api.restoreVersion(id, first.id, 2, { agentAuthored: true })
  expect(restore()).toMatchObject({ staged: "review", content: "second", version: 2 })
  expect(() => restore()).toThrow(/pending/)
  const store = useArtifactStore.getState()
  store.rejectArtifactReview(id)
  expect(api.getArtifact(id)).toMatchObject({ title: "Current", content: "second", version: 2 })
  expect(api.listVersions(id)).toEqual([first])
  restore()
  const review = store.getPendingReview(id)!
  expect(review.proposedTitle).toBe("Draft")
  for (const item of review.items) store.setReviewItemStatus(id, item.id, "accepted")
  store.applyArtifactReview(id)
  expect(api.getArtifact(id)).toMatchObject({
    title: "Draft",
    content: "first",
    language: "markdown",
    version: 3,
  })
  expect(api.getArtifact(id)?.metadata?.technology).toBeUndefined()
  const versions = api.listVersions(id)
  expect(versions).toHaveLength(2)
  const undo = versions.find((v) => v.version === 2)!
  expect(api.restoreVersion(id, undo.id, 3)).toMatchObject({
    title: "Current",
    content: "second",
    version: 4,
    metadata: { technology: "special" },
  })
})

it.each(["delete-data", "detach", "move"] as const)(
  "reconciles an uncommitted revision with %s while the bridge is closed",
  async (operation) => {
    const id = await create("sB")
    const unaffected = await create("sA")
    const db = getDb()
    await flushPendingAccountWrites()
    api.updateArtifact(id, { expectedVersion: 2, content: "pending" })
    const failure = jest.spyOn(db, "transaction").mockRejectedValueOnce(new Error("disk full"))
    try {
      stop()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(failure).toHaveBeenCalledTimes(1)
    } finally {
      failure.mockRestore()
    }
    useArtifactStore.setState({ artifacts: {}, artifactVersions: {} })
    await db.artifacts.update(unaffected, { content: "remote edit", version: 3 })
    if (operation === "move") await moveSessionWorkspaceRouted("sB", "A")
    else await removeWorkspace("B", operation)
    stop = startArtifactDexieBridge()
    await flushPendingAccountWrites()
    if (operation === "delete-data") {
      expect(api.getArtifact(id)).toBeNull()
      expect(await db.artifacts.get(id)).toBeUndefined()
      expect(await db.artifactVersions.where("artifactId").equals(id).count()).toBe(0)
    } else {
      await expectOwnedBy(id, operation === "move" ? "A" : DEFAULT_PROJECT_ID)
      expect((await db.artifacts.get(id))?.content).toBe("pending")
      expect(await db.artifactVersions.where("artifactId").equals(id).count()).toBe(2)
    }
    expect(api.getArtifact(unaffected)?.content).toBe("remote edit")
    expect((await db.artifacts.get(unaffected))?.content).toBe("remote edit")
  }
)

it("preserves unrelated tabs when deleting a project before hydration", async () => {
  const gone = await create("sB")
  const keep = await create("sA")
  await flushPendingAccountWrites()
  stop()
  useArtifactStore.setState((state) => ({
    artifacts: {},
    artifactVersions: {},
    activeArtifactIdBySession: { sB: gone, sA: keep },
    openArtifactIdsBySession: { sB: [gone], sA: [keep] },
    artifactWorkspace: { ...state.artifactWorkspace, recentArtifactIds: [gone, keep] },
  }))
  await removeWorkspace("B", "delete-data")
  const state = useArtifactStore.getState()
  expect(state.activeArtifactIdBySession).toEqual({ sA: keep })
  expect(state.openArtifactIdsBySession).toEqual({ sA: [keep] })
  expect(state.artifactWorkspace.recentArtifactIds).toEqual([keep])
})
