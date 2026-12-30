import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { backfillRootsForRow, getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import {
  advanceProjectRemoval,
  assertProjectRemovalCurrent,
  claimProjectRemovalLease,
  releaseProjectRemoval,
  WorkspaceChangedDuringRemovalError,
  getAllProjects,
  putProject,
  deleteProjectRow,
  loadActiveProjectId,
  persistActiveProjectId,
} from "./projects"
import {
  metadataWithRemovalMarker,
  readRemovalMarker,
  type ProjectRemovalMarker,
} from "@/lib/workspace/workspace-removal"
import { WorkspaceRemovalInProgressError } from "@/lib/workspace/workspace-removal-fence"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
})
afterAll(dbFixture.dispose)

function makeProject(id: string, over: Partial<Project> = {}): Project {
  const now = new Date()
  return {
    id,
    name: id,
    roots: [{ id: `root-${id}`, path: `/tmp/${id}`, isPrimary: true }],
    rootDir: `/tmp/${id}`,
    knowledgeBase: [],
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
    lastAccessedAt: now,
    ...over,
  }
}

describe("projects table writers", () => {
  it("getAllProjects returns [] when nothing persisted", async () => {
    expect(await getAllProjects()).toEqual([])
  })

  it("putProject upserts a row and getAllProjects retrieves it", async () => {
    await putProject(makeProject("alpha"))
    const all = await getAllProjects()
    expect(all).toHaveLength(1)
    expect(all[0].id).toBe("alpha")
    expect(all[0].rootDir).toBe("/tmp/alpha")
  })

  it("putProject round-trips additionalDirs", async () => {
    await putProject(makeProject("multi", { additionalDirs: ["/a", "/b"] }))
    const row = (await getAllProjects())[0]
    expect(row.additionalDirs).toEqual(["/a", "/b"])
  })

  it("putProject overwrites an existing row (upsert by id)", async () => {
    await putProject(makeProject("alpha", { name: "first" }))
    await putProject(makeProject("alpha", { name: "second" }))
    const all = await getAllProjects()
    expect(all).toHaveLength(1)
    expect(all[0].name).toBe("second")
  })

  it("retains the project and tracker when the project tombstone fails", async () => {
    const { createIssueProject } = await import("./issue-projects")
    const db = getDb()
    await putProject(makeProject("alpha"))
    const tracker = await createIssueProject({ projectId: "alpha", name: "Mercury", key: "MERC" })
    const fail = (_key: unknown, row: { table: string }) => {
      if (row.table === "projects") throw new Error("write failed")
    }
    db.syncTombstones.hook("creating", fail)
    try {
      await expect(deleteProjectRow("alpha")).rejects.toThrow("write failed")
      expect(await db.projects.get("alpha")).toBeDefined()
      expect(await db.issueProjects.get(tracker.id)).toBeDefined()
      expect(await db.syncTombstones.get(["issueProjects", tracker.id])).toBeUndefined()
    } finally {
      db.syncTombstones.hook("creating").unsubscribe(fail)
    }
  })

  it("deleteProjectRow removes the row", async () => {
    await putProject(makeProject("alpha"))
    await deleteProjectRow("alpha")
    expect(await getAllProjects()).toEqual([])
  })

  it("deleteProjectRow is a no-op for an unknown id", async () => {
    await expect(deleteProjectRow("missing")).resolves.toBeUndefined()
  })

  it("deleteProjectRow cascades the issue tracker rows it owns", async () => {
    // Containers and issues are scoped by this workspace id and have no other
    // owner, so dropping the row alone stranded them where neither tracker
    // console could reach them (ADR-0132).
    const { createIssueProject, listIssueProjects } = await import("./issue-projects")
    const { createIssue, listIssues } = await import("./issues")

    await putProject(makeProject("alpha"))
    const container = await createIssueProject({ projectId: "alpha", name: "Mercury", key: "MERC" })
    await createIssue({
      projectId: "alpha",
      issueProjectId: container.id,
      title: "Something",
      createdBy: { kind: "human" },
    })

    await deleteProjectRow("alpha")

    expect(await listIssueProjects({ projectId: "alpha" })).toEqual([])
    expect(await listIssues({ projectId: "alpha" })).toEqual([])
  })
})

describe("active-workspace pointer (settings singleton)", () => {
  it("loadActiveProjectId returns null before anything is set", async () => {
    expect(await loadActiveProjectId()).toBeNull()
  })

  it("persistActiveProjectId + loadActiveProjectId round-trip", async () => {
    await persistActiveProjectId("alpha")
    expect(await loadActiveProjectId()).toBe("alpha")
  })

  it("persistActiveProjectId(null) clears the pointer", async () => {
    await persistActiveProjectId("alpha")
    await persistActiveProjectId(null)
    expect(await loadActiveProjectId()).toBeNull()
  })
})

describe("v66 migration backfill", () => {
  it("backfillRootsForRow builds roots from rootDir + additionalDirs", () => {
    const row = {
      id: "legacy-1",
      name: "Legacy",
      rootDir: "/a",
      additionalDirs: ["/b", "/c"],
      knowledgeBase: [],
      sessionIds: [],
      sessionCount: 0,
      messageCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastAccessedAt: new Date(),
    } as unknown as Project
    const migrated = backfillRootsForRow(row)
    expect(migrated.roots?.[0]).toMatchObject({ path: "/a", isPrimary: true })
    expect(migrated.roots?.map((r) => r.path)).toEqual(["/a", "/b", "/c"])
  })

  it("backfillRootsForRow is idempotent when roots already present", () => {
    const existing = [{ id: "r", path: "/x", isPrimary: true }]
    const row = { id: "x", roots: existing } as unknown as Project
    expect(backfillRootsForRow(row).roots).toBe(existing)
  })

  it("backfillRootsForRow yields [] for a row with no dirs", () => {
    const row = { id: "y" } as unknown as Project
    expect(backfillRootsForRow(row).roots).toEqual([])
  })
})

describe("claimProjectRemovalLease (F27)", () => {
  it("atomically writes a removal lease and refuses when a foreign lease is active", async () => {
    await putProject(makeProject("leased"))
    const claimed = await claimProjectRemovalLease("leased", () => ({
      mode: "detach",
      startedAt: 100,
      done: [],
      schedules: [],
      residue: [],
      lease: { ownerId: "other-process", expiresAt: Date.now() + 60_000 },
    }))
    expect(readRemovalMarker(claimed)?.lease?.ownerId).toBe("other-process")

    await expect(
      claimProjectRemovalLease("leased", () => ({
        mode: "detach",
        startedAt: 200,
        done: [],
        schedules: [],
        residue: [],
        lease: { ownerId: "this-process", expiresAt: Date.now() + 60_000 },
      }))
    ).rejects.toBeInstanceOf(WorkspaceRemovalInProgressError)

    // Once expired, another process can atomically take over the lease.
    await putProject(
      makeProject("leased", {
        metadata: metadataWithRemovalMarker(undefined, {
          mode: "detach",
          startedAt: 100,
          done: [],
          schedules: [],
          residue: [],
          lease: { ownerId: "other-process", expiresAt: Date.now() - 1 },
        }),
      })
    )
    const reclaimed = await claimProjectRemovalLease("leased", () => ({
      mode: "detach",
      startedAt: 300,
      done: [],
      schedules: [],
      residue: [],
      lease: { ownerId: "this-process", expiresAt: Date.now() + 60_000 },
    }))
    expect(readRemovalMarker(reclaimed)?.lease?.ownerId).toBe("this-process")
  })
})

describe("a removal's revision (W01)", () => {
  const leased = (ownerId: string): ProjectRemovalMarker => ({
    mode: "detach",
    startedAt: 1,
    done: [],
    schedules: [],
    residue: [],
    lease: { ownerId, expiresAt: Date.now() + 60_000 },
  })

  it("checks the removal revision in the transaction deleting the project row", async () => {
    await putProject(makeProject("stale-removal"))
    const expected = await claimProjectRemovalLease("stale-removal", () => leased("me"))
    const newer = await advanceProjectRemoval(expected, { ...leased("me"), done: ["contents"] })
    await expect(deleteProjectRow(expected.id, expected)).rejects.toBeInstanceOf(
      WorkspaceChangedDuringRemovalError
    )
    expect(await getDb().projects.get(expected.id)).toEqual(newer)
    expect(await getDb().syncTombstones.get(["projects", expected.id])).toBeUndefined()
    await deleteProjectRow(newer.id, newer)
    expect(await getDb().projects.get(newer.id)).toBeUndefined()
  })

  it("advances over an equal copy of the row, and refuses an edited or replaced one", async () => {
    await putProject(makeProject("rev"))
    const claimed = await claimProjectRemovalLease("rev", () => ({ ...leased("me") }))
    const advanced = await advanceProjectRemoval(
      { ...claimed },
      { ...leased("me"), done: ["contents"] }
    )
    expect(+advanced.updatedAt).toBeGreaterThan(+claimed.updatedAt)
    await expect(assertProjectRemovalCurrent({ ...advanced })).resolves.toBeUndefined()
    // The revision before the advance is a stale one.
    await expect(advanceProjectRemoval(claimed, { ...leased("me") })).rejects.toBeInstanceOf(
      WorkspaceChangedDuringRemovalError
    )
    // Same stamp, no lease of ours: another account's row under the same id.
    await putProject({ ...advanced, metadata: undefined })
    await expect(assertProjectRemovalCurrent(advanced)).rejects.toBeInstanceOf(
      WorkspaceChangedDuringRemovalError
    )
  })

  it("stops on the latest row, keeping an edit made meanwhile, and only under its own lease", async () => {
    await putProject(makeProject("stop"))
    const claimed = await claimProjectRemovalLease("stop", () => ({ ...leased("me") }))
    await putProject({ ...claimed, name: "Renamed" })
    const failure = { stage: "contents", message: "x", at: 1 } as const
    expect(await releaseProjectRemoval("stop", "someone-else", failure)).toBeUndefined()
    const stopped = await releaseProjectRemoval("stop", "me", failure)
    expect(stopped?.name).toBe("Renamed")
    expect(readRemovalMarker(stopped)).toMatchObject({ failure })
    expect(readRemovalMarker(stopped)?.lease).toBeUndefined()
  })
})
