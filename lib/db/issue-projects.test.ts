/**
 * @jest-environment jsdom
 */

const mockCascadeDeleteIssueWakeups = jest.fn()
jest.mock("@/lib/issues/wakeups/service", () => ({
  cascadeDeleteIssueWakeups: (...args: unknown[]) => mockCascadeDeleteIssueWakeups(...args),
}))
const mockReleaseHeldIssueWakeupsForProject = jest.fn(async (_id: string) => [] as string[])
jest.mock("@/lib/issues/wakeups/executor", () => ({
  releaseHeldIssueWakeupsForProject: (id: string) => mockReleaseHeldIssueWakeupsForProject(id),
}))
const mockRelayChildDepartures = jest.fn()
jest.mock("@/lib/issues/wakeups/bridge", () => ({
  relayChildDepartures: (...args: unknown[]) => mockRelayChildDepartures(...args),
}))

import Dexie from "dexie"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import { allocateIssueNumber } from "./issue-counters"
import { addIssueBlocker, createIssue, getIssue, getIssueByIdentifier } from "./issues"
import { createIssueCycle } from "./issue-cycles"
import { registerIssueSyncProvider, resetIssueSyncRegistry } from "@/lib/issues/sync/registry"
import type { IssueProjectResource } from "@cognia/plugin-contract/types/issues/index"
import { listIssueEvents } from "./issue-events"
import {
  addIssueProjectResource,
  createIssueProject,
  deleteIssueProject,
  getIssueProject,
  getIssueProjectByKey,
  listIssueProjects,
  deleteIssueDataForWorkspace,
  assertNoActiveIssueRunsInWorkspace,
  isIssueProjectOpen,
  listTakenProjectKeys,
  removeIssueProjectResource,
  updateIssueProject,
} from "./issue-projects"

/** Let the lazily imported wakeup hooks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)
afterEach(resetIssueSyncRegistry)

const HUMAN = { kind: "human" } as const

describe("plugin resource persistence", () => {
  const resource: Extract<IssueProjectResource, { kind: "plugin" }> = {
    kind: "plugin",
    providerId: "plugin:db-test/tracker",
    schemaVersion: 1,
    config: { project: "remote", filter: { a: 1, b: 2 } },
  }
  it("uses canonical config while unavailable and descriptor identity while registered, including removal", async () => {
    const project = await createIssueProject({
      projectId: "w1",
      name: "Plugins",
      resources: [resource],
    })
    await addIssueProjectResource(project.id, {
      ...resource,
      config: { filter: { b: 2, a: 1 }, project: "remote" },
    })
    expect((await getIssueProject(project.id))!.resources).toHaveLength(1)
    registerIssueSyncProvider({
      id: resource.providerId,
      label: "Tracker",
      pullFields: [],
      pushFields: [],
      resolveBindings: () => [],
      pull: async () => ({ items: [], notModified: true }),
      resource: {
        label: "Tracker",
        schemaVersion: 1,
        schema: { type: "object", properties: {} },
        describe: (config) => ({ key: String(config.project), label: String(config.project) }),
      },
    })
    await addIssueProjectResource(project.id, {
      ...resource,
      config: { project: "remote", filter: "different but same identity" },
    })
    expect((await getIssueProject(project.id))!.resources).toHaveLength(1)
    await removeIssueProjectResource(project.id, resource)
    expect((await getIssueProject(project.id))!.resources).toEqual([])
  })

  it("saves a migration only explicitly, strips extra properties and refuses private config", async () => {
    const project = await createIssueProject({
      projectId: "w1",
      name: "Plugins",
      resources: [{ ...resource, connectionRef: "do-not-store" } as typeof resource],
    })
    expect((await getIssueProject(project.id))!.resources).toEqual([resource])
    await addIssueProjectResource(
      project.id,
      { ...resource, schemaVersion: 2, config: { ...resource.config, migrated: true } },
      resource
    )
    expect((await getIssueProject(project.id))!.resources).toEqual([
      expect.objectContaining({ schemaVersion: 2 }),
    ])
    await expect(
      addIssueProjectResource(project.id, { ...resource, config: { connectionRef: "private" } })
    ).rejects.toThrow(/portable/)
    await expect(
      createIssueProject({
        projectId: "w1",
        name: "Unsafe",
        resources: [{ ...resource, config: { accountId: "private" } }],
      })
    ).rejects.toThrow(/portable/)
  })
})

describe("createIssueProject", () => {
  it("derives a key from the name and defaults the rest", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "Cognia" })
    expect(project).toMatchObject({
      projectId: "w1",
      key: "COGN",
      name: "Cognia",
      status: "backlog",
      priority: "none",
      resources: [],
    })
  })

  it("derives a non-colliding key when the natural one is taken", async () => {
    await createIssueProject({ projectId: "w1", name: "Cognia" })
    const second = await createIssueProject({ projectId: "w1", name: "Cognia" })
    expect(second.key).toBe("COGN2")
  })

  it("keys are unique across workspaces, so a pasted identifier is unambiguous", async () => {
    await createIssueProject({ projectId: "w1", name: "Cognia" })
    const other = await createIssueProject({ projectId: "w2", name: "Cognia" })
    expect(other.key).not.toBe("COGN")
  })

  it("accepts and uppercases an explicit key", async () => {
    expect((await createIssueProject({ projectId: "w1", name: "X", key: "merc" })).key).toBe("MERC")
  })

  it("rejects an invalid explicit key", async () => {
    await expect(
      createIssueProject({ projectId: "w1", name: "X", key: "TOOLONG" })
    ).rejects.toThrow(/Invalid project key/)
    await expect(createIssueProject({ projectId: "w1", name: "X", key: "1AB" })).rejects.toThrow(
      /Invalid project key/
    )
  })

  it("rejects a duplicate explicit key rather than silently renaming it", async () => {
    await createIssueProject({ projectId: "w1", name: "A", key: "MERC" })
    await expect(createIssueProject({ projectId: "w1", name: "B", key: "MERC" })).rejects.toThrow(
      /already in use/
    )
  })

  it("requires a name", async () => {
    await expect(createIssueProject({ projectId: "w1", name: "  " })).rejects.toThrow(/required/i)
  })
})

describe("reads", () => {
  it("gets by id and by key (case-insensitively)", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X", key: "MERC" })
    expect(await getIssueProject(project.id)).toMatchObject({ key: "MERC" })
    expect(await getIssueProjectByKey("merc")).toMatchObject({ id: project.id })
    expect(await getIssueProjectByKey("nope")).toBeUndefined()
  })

  it("scopes the list to a workspace", async () => {
    await createIssueProject({ projectId: "w1", name: "One" })
    await createIssueProject({ projectId: "w2", name: "Two" })
    expect((await listIssueProjects({ projectId: "w1" })).map((p) => p.name)).toEqual(["One"])
    expect(await listIssueProjects()).toHaveLength(2)
  })

  it("filters by status", async () => {
    await createIssueProject({ projectId: "w1", name: "One", status: "planned" })
    await createIssueProject({ projectId: "w1", name: "Two", status: "completed" })
    expect(
      (await listIssueProjects({ projectId: "w1", statuses: ["planned"] })).map((p) => p.name)
    ).toEqual(["One"])
  })

  it("collects every key in use", async () => {
    await createIssueProject({ projectId: "w1", name: "X", key: "AAA" })
    await createIssueProject({ projectId: "w2", name: "Y", key: "BBB" })
    expect([...(await listTakenProjectKeys())].sort()).toEqual(["AAA", "BBB"])
  })
})

describe("updateIssueProject", () => {
  it("patches scalar fields", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X" })
    await updateIssueProject(project.id, {
      name: "  Renamed ",
      status: "in_progress",
      priority: "high",
    })
    expect(await getIssueProject(project.id)).toMatchObject({
      name: "Renamed",
      status: "in_progress",
      priority: "high",
    })
  })

  it("cannot change the key — it is immutable by omission from the patch type", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X", key: "MERC" })
    await updateIssueProject(project.id, { name: "Y" })
    expect((await getIssueProject(project.id))!.key).toBe("MERC")
  })

  it("clears optional fields when passed null", async () => {
    const project = await createIssueProject({
      projectId: "w1",
      name: "X",
      lead: HUMAN,
      startDate: 1,
      targetDate: 2,
    })
    await updateIssueProject(project.id, { lead: null, startDate: null, targetDate: null })
    const reloaded = await getIssueProject(project.id)
    expect(reloaded).not.toHaveProperty("lead")
    expect(reloaded).not.toHaveProperty("startDate")
    expect(reloaded).not.toHaveProperty("targetDate")
  })

  it("is a no-op for an unknown id", async () => {
    await expect(updateIssueProject("nope", { name: "x" })).resolves.toBeUndefined()
  })

  it("keeps both of two edits to different fields made at once (audit A09)", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X", status: "in_progress" })
    await Promise.all([
      updateIssueProject(project.id, { status: "paused" }),
      updateIssueProject(project.id, { targetDate: 12_000 }),
    ])
    expect(await getIssueProject(project.id)).toMatchObject({
      status: "paused",
      targetDate: 12_000,
    })
  })

  it("releases held wakeups only when the project opens again", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X", status: "in_progress" })
    await updateIssueProject(project.id, { status: "paused" })
    await updateIssueProject(project.id, { status: "completed" })
    await settle()
    expect(mockReleaseHeldIssueWakeupsForProject).not.toHaveBeenCalled()
    await updateIssueProject(project.id, { status: "in_progress" })
    await settle()
    expect(mockReleaseHeldIssueWakeupsForProject).toHaveBeenCalledWith(project.id)
    mockReleaseHeldIssueWakeupsForProject.mockClear()
    await updateIssueProject(project.id, { status: "planned" })
    await settle()
    expect(mockReleaseHeldIssueWakeupsForProject).not.toHaveBeenCalled()
  })

  it("names which statuses let derived work start", () => {
    expect(isIssueProjectOpen("backlog")).toBe(true)
    expect(isIssueProjectOpen("planned")).toBe(true)
    expect(isIssueProjectOpen("in_progress")).toBe(true)
    expect(isIssueProjectOpen("paused")).toBe(false)
    expect(isIssueProjectOpen("completed")).toBe(false)
    expect(isIssueProjectOpen("canceled")).toBe(false)
  })

  it("stores the sub-issue default instruction trimmed, and clears it when blank or null", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X" })
    await updateIssueProject(project.id, { childrenDoneInstruction: "  Merge and tag.  " })
    expect((await getIssueProject(project.id))?.childrenDoneInstruction).toBe("Merge and tag.")
    await updateIssueProject(project.id, { childrenDoneInstruction: "   " })
    expect(await getIssueProject(project.id)).not.toHaveProperty("childrenDoneInstruction")
    await updateIssueProject(project.id, { childrenDoneInstruction: "again" })
    await updateIssueProject(project.id, { childrenDoneInstruction: null })
    expect(await getIssueProject(project.id)).not.toHaveProperty("childrenDoneInstruction")
    await expect(
      updateIssueProject(project.id, { childrenDoneInstruction: "x".repeat(2001) })
    ).rejects.toThrow(/limited/)
  })
})

describe("resources", () => {
  const REPO = { kind: "github-repo", repoFullName: "o/r", addedAt: 1 } as const
  const ROOT = { kind: "workspace-root", rootId: "root-1", addedAt: 1 } as const

  it("adds repo and directory references", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X" })
    await addIssueProjectResource(project.id, REPO)
    await addIssueProjectResource(project.id, ROOT)
    expect((await getIssueProject(project.id))!.resources).toEqual([REPO, ROOT])
  })

  it("is idempotent per target", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X" })
    await addIssueProjectResource(project.id, REPO)
    await addIssueProjectResource(project.id, { ...REPO, addedAt: 999 })
    expect((await getIssueProject(project.id))!.resources).toHaveLength(1)
  })

  it("refuses a repo another project already syncs, in any workspace, and names it", async () => {
    const owner = await createIssueProject({ projectId: "w1", name: "Owner", resources: [REPO] })
    const other = await createIssueProject({ projectId: "w2", name: "Other" })
    const again = { ...REPO, repoFullName: REPO.repoFullName.toUpperCase(), addedAt: 2 }
    await expect(addIssueProjectResource(other.id, again)).rejects.toMatchObject({
      name: "RemoteContainerOwnedError",
      owner: { id: owner.id, projectId: "w1", name: "Owner" },
    })
    await expect(
      createIssueProject({ projectId: "w2", name: "Third", resources: [again] })
    ).rejects.toThrow(/already syncs/)
    expect((await getIssueProject(other.id))!.resources).toEqual([])
    // Once the owner lets go, it can move.
    await removeIssueProjectResource(owner.id, REPO)
    await addIssueProjectResource(other.id, again)
    expect((await getIssueProject(other.id))!.resources).toEqual([again])
  })

  it("does not confuse a repo with a directory", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X" })
    await addIssueProjectResource(project.id, REPO)
    await removeIssueProjectResource(project.id, ROOT)
    expect((await getIssueProject(project.id))!.resources).toEqual([REPO])
  })

  it("removes a reference", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X" })
    await addIssueProjectResource(project.id, REPO)
    await removeIssueProjectResource(project.id, REPO)
    expect((await getIssueProject(project.id))!.resources).toEqual([])
  })

  it("is a no-op for an unknown project", async () => {
    await expect(addIssueProjectResource("nope", REPO)).resolves.toBeUndefined()
    await expect(removeIssueProjectResource("nope", REPO)).resolves.toBeUndefined()
  })

  it.each([
    {
      kind: "lark-tasklist" as const,
      adapterId: "cai_1",
      tasklistGuid: "list",
      name: "List",
      addedAt: 1,
    },
    {
      kind: "lark-bitable" as const,
      adapterId: "cai_1",
      appToken: "app",
      tableId: "table",
      name: "Table",
      fieldMap: { title: "Title" },
      addedAt: 1,
    },
  ])("binds a $kind once and unbinds it (audit A08)", async (resource) => {
    const project = await createIssueProject({ projectId: "w1", name: "X" })
    await addIssueProjectResource(project.id, resource)
    await addIssueProjectResource(project.id, { ...resource, name: "Renamed", addedAt: 2 })
    expect((await getIssueProject(project.id))!.resources).toEqual([resource])
    await removeIssueProjectResource(project.id, resource)
    expect((await getIssueProject(project.id))!.resources).toEqual([])
  })

  it("tells two Lark tasklists of one adapter apart", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X" })
    const a = {
      kind: "lark-tasklist",
      adapterId: "cai_1",
      tasklistGuid: "a",
      name: "A",
      addedAt: 1,
    } as const
    const b = { ...a, tasklistGuid: "b", name: "B" }
    await addIssueProjectResource(project.id, a)
    await addIssueProjectResource(project.id, b)
    await removeIssueProjectResource(project.id, a)
    expect((await getIssueProject(project.id))!.resources).toEqual([b])
  })

  it("refuses an edit that would turn one binding into another already bound", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X" })
    const other = { ...REPO, repoFullName: "o/other" }
    await addIssueProjectResource(project.id, REPO)
    await addIssueProjectResource(project.id, other)
    await expect(addIssueProjectResource(project.id, other, REPO)).rejects.toThrow(/already bound/)
    expect((await getIssueProject(project.id))!.resources).toEqual([REPO, other])
  })

  it("keeps two resources added at once", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X" })
    await Promise.all([
      addIssueProjectResource(project.id, REPO),
      addIssueProjectResource(project.id, ROOT),
    ])
    expect((await getIssueProject(project.id))!.resources).toHaveLength(2)
  })
})

describe("deleteIssueProject", () => {
  it("refuses while one of its issues has an active run, and deletes nothing", async () => {
    const { claimIssueRun, IssueRunActiveError } = await import("./issue-runs")
    const project = await createIssueProject({ projectId: "w1", name: "Busy" })
    const issue = await createIssue({
      projectId: "w1",
      issueProjectId: project.id,
      title: "t",
      createdBy: HUMAN,
    })
    await claimIssueRun({
      issueId: issue.id,
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      by: HUMAN,
      status: "running",
      targetId: "engine-1",
    })
    await expect(deleteIssueProject(project.id)).rejects.toBeInstanceOf(IssueRunActiveError)
    expect(await getIssueProject(project.id)).toBeDefined()
    expect(await getDb().issues.get(issue.id)).toBeDefined()
  })

  it("cascades to its issues, their events and its counter", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X" })
    const issue = await createIssue({
      projectId: "w1",
      issueProjectId: project.id,
      title: "t",
      createdBy: HUMAN,
    })
    expect(await listIssueEvents({ issueId: issue.id })).not.toHaveLength(0)

    await deleteIssueProject(project.id)

    const db = getDb()
    expect(await getIssueProject(project.id)).toBeUndefined()
    expect(await db.issues.get(issue.id)).toBeUndefined()
    expect(await listIssueEvents({ issueId: issue.id })).toEqual([])
    expect(await db.issueCounters.get(project.id)).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockCascadeDeleteIssueWakeups).toHaveBeenCalledWith([issue.id])
  })

  it("releases the key, but a project reusing it continues its numbering", async () => {
    const project = await createIssueProject({ projectId: "w1", name: "X", key: "MERC" })
    const old = await createIssue({
      projectId: "w1",
      issueProjectId: project.id,
      title: "old",
      createdBy: HUMAN,
    })
    expect(old.identifier).toBe("MERC-1")
    await deleteIssueProject(project.id)
    expect(await listTakenProjectKeys()).not.toContain("MERC")

    const reused = await createIssueProject({ projectId: "w1", name: "Y", key: "MERC" })
    const fresh = await createIssue({
      projectId: "w1",
      issueProjectId: reused.id,
      title: "fresh",
      createdBy: HUMAN,
    })
    expect(fresh.identifier).toBe("MERC-2")
    // An old link to MERC-1 now finds nothing, never the new issue.
    expect(await getIssueByIdentifier("MERC-1")).toBeUndefined()
  })

  it("keeps the highest count when a reused key is retired again", async () => {
    const first = await createIssueProject({ projectId: "w1", name: "X", key: "MERC" })
    for (let i = 0; i < 3; i += 1) await allocateIssueNumber(first.id, "MERC")
    await deleteIssueProject(first.id)
    const second = await createIssueProject({ projectId: "w1", name: "Y", key: "MERC" })
    expect(await allocateIssueNumber(second.id, "MERC")).toBe(4)
    await deleteIssueProject(second.id)
    const third = await createIssueProject({ projectId: "w1", name: "Z", key: "MERC" })
    expect(await allocateIssueNumber(third.id, "MERC")).toBe(5)
  })

  it("unlinks surviving issues from the deleted ones and their milestones (audit A11)", async () => {
    const mercury = await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })
    const venus = await createIssueProject({ projectId: "w1", name: "Venus", key: "VEN" })
    const sprint = await createIssueCycle({ projectId: "w1", kind: "cycle", name: "Sprint" })
    const removed = await createIssue({
      projectId: "w1",
      issueProjectId: mercury.id,
      title: "shared dependency",
      createdBy: HUMAN,
    })
    const kept = await createIssue({
      projectId: "w1",
      issueProjectId: venus.id,
      title: "remaining issue",
      createdBy: HUMAN,
      parentId: removed.id,
      blockedBy: [removed.id],
      cycleId: sprint.id,
      stage: 2,
    })
    const other = await createIssue({
      projectId: "w1",
      issueProjectId: venus.id,
      title: "other blocker",
      createdBy: HUMAN,
    })
    await addIssueBlocker(kept.id, other.id, HUMAN)
    // A row written before milestones were bound to their project.
    const milestone = await createIssueCycle({
      projectId: "w1",
      issueProjectId: mercury.id,
      kind: "milestone",
      name: "M1",
    })
    await getDb().issues.update(other.id, { cycleId: milestone.id })
    await deleteIssueProject(mercury.id)
    const survivor = await getIssue(kept.id)
    expect(survivor).not.toHaveProperty("parentId")
    expect(survivor?.blockedBy).toEqual([other.id])
    // A workspace-wide cycle outlives the project; its milestone does not.
    expect(survivor?.cycleId).toBe(sprint.id)
    expect(await getIssue(other.id)).not.toHaveProperty("cycleId")
  })

  it("rechecks a surviving parent whose child went with the project (audit A12)", async () => {
    const mercury = await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })
    const venus = await createIssueProject({ projectId: "w1", name: "Venus", key: "VEN" })
    const parent = await createIssue({
      projectId: "w1",
      issueProjectId: venus.id,
      title: "parent",
      createdBy: HUMAN,
    })
    const child = await createIssue({
      projectId: "w1",
      issueProjectId: mercury.id,
      title: "child",
      createdBy: HUMAN,
      parentId: parent.id,
      status: "todo",
      stage: 1,
    })
    await deleteIssueProject(mercury.id)
    await settle()
    expect(mockRelayChildDepartures).toHaveBeenCalledWith([
      { parentId: parent.id, childId: child.id, status: "todo", stage: 1 },
    ])
  })

  it("leaves another project's issues alone", async () => {
    const keep = await createIssueProject({ projectId: "w1", name: "Keep" })
    const drop = await createIssueProject({ projectId: "w1", name: "Drop" })
    const kept = await createIssue({
      projectId: "w1",
      issueProjectId: keep.id,
      title: "kept",
      createdBy: HUMAN,
    })
    await deleteIssueProject(drop.id)
    expect(await getDb().issues.get(kept.id)).toBeDefined()
  })
})

describe("deleteIssueDataForWorkspace", () => {
  async function seedWorkspace(workspaceId: string, key: string) {
    const container = await createIssueProject({ projectId: workspaceId, name: key, key })
    const issue = await createIssue({
      projectId: workspaceId,
      issueProjectId: container.id,
      title: `${key} work`,
      createdBy: HUMAN,
    })
    return { container, issue }
  }

  it("keeps the workspace if a conversation arrived after contents were settled", async () => {
    const db = getDb()
    await db.projects.put({ id: "w1" } as never)
    await db.sessions.put({ id: "late", projectId: "w1", updatedAt: Date.now() } as never)
    await expect(deleteIssueDataForWorkspace("w1", { deleteProjectRow: true })).rejects.toThrow(
      "conversations"
    )
    expect(await db.projects.get("w1")).toBeDefined()
    expect(await db.sessions.get("late")).toMatchObject({ projectId: "w1" })
    await db.sessions.update("late", { projectId: "other" })
    await deleteIssueDataForWorkspace("w1", { deleteProjectRow: true })
    expect(await db.projects.get("w1")).toBeUndefined()
  })

  it("keeps the workspace until late local schedules move out, excluding remote placeholders", async () => {
    const db = getDb()
    await db.projects.put({ id: "w1" } as never)
    await db.scheduledTasks.put({ id: "late", projectId: "w1" } as never)
    await db.scheduledTasks.put({
      id: "elsewhere",
      projectId: "w1",
      owner: JSON.stringify({
        kind: "remote-host",
        hostId: "h",
        hostLabel: "host",
        operationId: "op",
        remoteItemId: "remote",
        movedAt: 1,
      }),
    } as never)
    const remove = () => deleteIssueDataForWorkspace("w1", { deleteProjectRow: true })
    await expect(remove()).rejects.toThrow("schedules")
    expect(await db.projects.get("w1")).toBeDefined()
    expect(await db.syncTombstones.get(["projects", "w1"])).toBeUndefined()
    await db.scheduledTasks.update("late", { projectId: "other" })
    await remove()
    expect(await db.projects.get("w1")).toBeUndefined()
    expect(await db.scheduledTasks.get("elsewhere")).toBeDefined()
  })

  it.each(["detach", "delete-data"] as const)(
    "retains the settled %s decision across final row retries",
    async (mode) => {
      const { metadataWithRemovalMarker } = await import("@/lib/workspace/workspace-removal")
      const db = getDb()
      const marker = { mode, startedAt: 1, done: ["contents" as const], schedules: [], residue: [] }
      await db.projects.put({
        id: "w1",
        metadata: metadataWithRemovalMarker({}, marker),
        updatedAt: 7,
      } as never)
      await deleteIssueDataForWorkspace("w1", { deleteProjectRow: true })
      const receipt = await db.syncTombstones.get(["projects", "w1"])
      expect(receipt).toMatchObject({ projectRemovalMode: mode })
      await deleteIssueDataForWorkspace("w1", { deleteProjectRow: true })
      expect(await db.syncTombstones.get(["projects", "w1"])).toEqual(receipt)
    }
  )

  it("keeps the project when only its tracker is being removed", async () => {
    const db = getDb()
    await db.projects.put({ id: "w1" } as never)
    await deleteIssueDataForWorkspace("w1")
    expect(await db.projects.get("w1")).toBeDefined()
    expect(await db.syncTombstones.get(["projects", "w1"])).toBeUndefined()
    await deleteIssueDataForWorkspace("w1", { deleteProjectRow: true })
    expect(await db.projects.get("w1")).toBeUndefined()
    expect(await db.syncTombstones.get(["projects", "w1"])).toBeDefined()
  })

  it("rolls back an empty workspace and its tombstone on a Host change during deletion", async () => {
    const db = getDb()
    await db.projects.put({ id: "empty" } as never)
    const changeHost = () => setActiveRuntimeTargetContext("acct_local", "new-host")
    db.projects.hook("deleting", changeHost)
    try {
      await expect(
        deleteIssueDataForWorkspace("empty", { deleteProjectRow: true })
      ).rejects.toMatchObject({ code: "workspace_changed_during_removal" })
      expect(await db.projects.get("empty")).toBeDefined()
      expect(await db.syncTombstones.get(["projects", "empty"])).toBeUndefined()
    } finally {
      db.projects.hook("deleting").unsubscribe(changeHost)
      clearActiveRuntimeTargetContext()
    }
  })

  it("does not dispatch wakeups for a different account after the workspace commit", async () => {
    await seedWorkspace("w1", "AAA")
    const db = getDb()
    mockCascadeDeleteIssueWakeups.mockClear()
    const leave = () => {
      Dexie.currentTransaction!.on("complete", () => activateAccountDatabase("other-issue-account"))
    }
    db.issues.hook("deleting", leave)
    try {
      await deleteIssueDataForWorkspace("w1", { deleteProjectRow: true })
      await settle()
      expect(mockCascadeDeleteIssueWakeups).not.toHaveBeenCalled()
    } finally {
      db.issues.hook("deleting").unsubscribe(leave)
      clearAccountDatabaseSelection()
    }
  })

  it("takes every container, issue and trail row in the workspace", async () => {
    const doomed = await seedWorkspace("w1", "AAA")
    const kept = await seedWorkspace("w2", "BBB")

    const removed = await deleteIssueDataForWorkspace("w1")

    expect(removed).toEqual([doomed.container.id])
    expect(await listIssueProjects({ projectId: "w1" })).toEqual([])
    expect(await getDb().issues.where("projectId").equals("w1").count()).toBe(0)
    expect(await listIssueEvents({ issueId: doomed.issue.id })).toEqual([])

    // Scoped by workspace, so the neighbouring one is untouched.
    expect(await listIssueProjects({ projectId: "w2" })).toHaveLength(1)
    expect(await getDb().issues.get(kept.issue.id)).toBeDefined()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockCascadeDeleteIssueWakeups).toHaveBeenLastCalledWith([doomed.issue.id])
  })

  it("releases the container key back to the pool", async () => {
    await seedWorkspace("w1", "AAA")
    await deleteIssueDataForWorkspace("w1")

    expect(await listTakenProjectKeys()).not.toContain("AAA")
    // Proves the release is real: the key can be claimed again.
    await expect(
      createIssueProject({ projectId: "w3", name: "Again", key: "AAA" })
    ).resolves.toBeDefined()
  })

  it("collects an issue whose container was already orphaned", async () => {
    const { container, issue } = await seedWorkspace("w1", "AAA")
    // Drop the container row alone, the pre-fix shape of this bug.
    await getDb().issueProjects.delete(container.id)

    await deleteIssueDataForWorkspace("w1")

    expect(await getDb().issues.get(issue.id)).toBeUndefined()
  })

  it("is a no-op for a workspace that owns nothing", async () => {
    await expect(deleteIssueDataForWorkspace("empty")).resolves.toEqual([])
  })

  it("records a tombstone for every table it cascades", async () => {
    const { container, issue } = await seedWorkspace("w1", "AAA")
    await deleteIssueDataForWorkspace("w1")

    const tombstoned = await getDb().syncTombstones.toArray()
    const byTable = new Map(tombstoned.map((row) => [row.table, row]))
    expect(byTable.has("issueProjects")).toBe(true)
    expect(byTable.has("issues")).toBe(true)
    expect(byTable.has("issueEvents")).toBe(true)
    expect(tombstoned.map((row) => row.id)).toEqual(
      expect.arrayContaining([container.id, issue.id])
    )
  })

  async function claimRun(issueId: string, status: "queued" | "running") {
    const { claimIssueRun } = await import("./issue-runs")
    return claimIssueRun({
      issueId,
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      by: HUMAN,
      status,
      targetId: "engine-1",
    })
  }

  it.each(["queued", "running"] as const)(
    "refuses while one of its issues has a %s run, and deletes nothing (X18)",
    async (status) => {
      const { IssueRunActiveError } = await import("./issue-runs")
      const { container, issue } = await seedWorkspace("w1", "AAA")
      const run = await claimRun(issue.id, status)

      await expect(deleteIssueDataForWorkspace("w1")).rejects.toBeInstanceOf(IssueRunActiveError)

      expect(await getIssueProject(container.id)).toBeDefined()
      expect(await getDb().issues.get(issue.id)).toBeDefined()
      expect(await getDb().issueRuns.get(run.id)).toMatchObject({ status })
      expect(await getDb().syncTombstones.count()).toBe(0)
      expect(mockCascadeDeleteIssueWakeups).not.toHaveBeenCalled()
    }
  )

  it("takes the runs once they have settled", async () => {
    const { settleIssueRun } = await import("./issue-runs")
    const { issue } = await seedWorkspace("w1", "AAA")
    const run = await claimRun(issue.id, "running")
    await settleIssueRun(run.id, { status: "cancelled", reason: "stopped by a person" })

    await deleteIssueDataForWorkspace("w1")

    expect(await getDb().issueRuns.get(run.id)).toBeUndefined()
    expect(await getDb().issues.get(issue.id)).toBeUndefined()
  })
})

describe("assertNoActiveIssueRunsInWorkspace", () => {
  it("names the busy issue in its own workspace only", async () => {
    const { claimIssueRun, IssueRunActiveError } = await import("./issue-runs")
    const container = await createIssueProject({ projectId: "w1", name: "Busy", key: "BUS" })
    const issue = await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: "t",
      createdBy: HUMAN,
    })
    const run = await claimIssueRun({
      issueId: issue.id,
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      by: HUMAN,
      status: "running",
      targetId: "engine-1",
    })

    const refusal = await assertNoActiveIssueRunsInWorkspace("w1").catch((error) => error)
    expect(refusal).toBeInstanceOf(IssueRunActiveError)
    expect(refusal).toMatchObject({ issueId: issue.id, activeRunId: run.id })
    await expect(assertNoActiveIssueRunsInWorkspace("w2")).resolves.toBeUndefined()
    await expect(assertNoActiveIssueRunsInWorkspace("empty")).resolves.toBeUndefined()
  })
})
