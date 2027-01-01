/**
 * @jest-environment jsdom
 *
 * Persistence coverage for the project store: `load()` hydrates from Dexie,
 * and every mutation (gated on `loaded`) mirrors to the `projects` table /
 * settings singleton. Distinct from `project-store.test.ts`, which covers the
 * plugin-hook dispatches with persistence disabled (never calls `load()`).
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    dispatchProjectCreate: jest.fn(async () => undefined),
    dispatchProjectUpdate: jest.fn(async () => undefined),
    dispatchProjectDelete: jest.fn(async () => undefined),
    dispatchProjectSwitch: jest.fn(),
    dispatchKnowledgeFileAdd: jest.fn(async () => undefined),
    dispatchKnowledgeFileRemove: jest.fn(),
    dispatchSessionLinked: jest.fn(),
    dispatchSessionUnlinked: jest.fn(),
  }),
}))

// Schedules live in the scheduler's store; the store's call into it is
// covered by `project-store.test.ts` and `rebind-workspace-schedules.test.ts`.
jest.mock("@/lib/workspace/rebind-workspace-schedules", () => ({
  planWorkspaceScheduleRebind: jest.fn(async () => []),
  applyWorkspaceScheduleRebind: jest.fn(async () => []),
}))

import Dexie from "dexie"
import { getDb } from "@/lib/db/schema"
import { getAllProjects, loadActiveProjectId, persistActiveProjectId } from "@/lib/db/projects"
import { saveSettings } from "@/lib/db/settings"
import { DEFAULT_PROJECT_ID } from "@/lib/db/project-defaults"
import { readRemovalMarker } from "@/lib/workspace/workspace-removal"
import { useProjectStore } from "./project-store"

const flush = () => new Promise((r) => setTimeout(r, 0))

/**
 * Barrier for the store's fire-and-forget active-pointer writes.
 *
 * `persistActiveProjectId` funnels into `saveSettings`, which is a
 * read-modify-write (`getSettings()` → merge → `put`) serialized on a
 * module-level tail Promise. The Dexie *write* transaction therefore isn't
 * even created until the read half resolves, so a single `flush()` macrotask
 * routinely returns before the pointer lands and the assertion reads the
 * previous value. Enqueueing an empty patch onto the same queue resolves only
 * after every write queued before it has committed — a real completion signal
 * rather than a longer sleep.
 */
const settleActivePointerWrites = () => saveSettings({})
async function waitForCondition(assertion: () => Promise<void> | void): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await assertion()
      return
    } catch (error) {
      lastError = error
      await flush()
    }
  }
  throw lastError
}

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
})

describe("load()", () => {
  it("is idempotent and marks the store loaded", async () => {
    await useProjectStore.getState().load()
    expect(useProjectStore.getState().loaded).toBe(true)
    // second call short-circuits
    await useProjectStore.getState().load()
    expect(useProjectStore.getState().loaded).toBe(true)
  })

  it("hydrates persisted projects + active pointer", async () => {
    // Seed a first store lifecycle, then rehydrate a fresh one.
    await useProjectStore.getState().load()
    const p = useProjectStore.getState().createProject({ name: "Alpha", rootDir: "/tmp/a" })
    useProjectStore.getState().setActiveProject(p.id)
    await settleActivePointerWrites()

    // Simulate a restart: reset in-memory state, reload from Dexie.
    useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
    await useProjectStore.getState().load()

    const state = useProjectStore.getState()
    expect(state.projects.map((x) => x.id)).toContain(p.id)
    expect(state.activeProjectId).toBe(p.id)
  })

  it("merges + flushes a project created before hydration resolves (no data loss)", async () => {
    // A prior session persisted "Existing".
    await useProjectStore.getState().load()
    const existing = useProjectStore.getState().createProject({ name: "Existing", rootDir: "/e" })
    await flush()

    // Restart: a NEW project is created while load() is still in flight
    // (loaded === false), so persist() is gated and it lives only in memory.
    useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
    const racy = useProjectStore.getState().createProject({ name: "Racy", rootDir: "/r" })

    await useProjectStore.getState().load()
    await flush()

    const ids = useProjectStore.getState().projects.map((x) => x.id)
    // Both survive in memory — load() merged instead of overwriting.
    expect(ids).toEqual(expect.arrayContaining([existing.id, racy.id]))
    // The racy project was flushed, so it survives a future reload too.
    const rows = await getAllProjects()
    expect(rows.map((x) => x.id)).toEqual(expect.arrayContaining([existing.id, racy.id]))
  })

  it("keeps + persists an active pointer chosen before hydration", async () => {
    await getDb().projects.put({
      id: "pre-load-id",
      name: "Persisted",
      roots: [],
      knowledgeBase: [],
      sessionIds: [],
      sessionCount: 0,
      messageCount: 0,
      createdAt: new Date(1),
      updatedAt: new Date(1),
      lastAccessedAt: new Date(1),
    })
    useProjectStore.getState().setActiveProject("pre-load-id")
    await useProjectStore.getState().load()
    await settleActivePointerWrites()
    expect(useProjectStore.getState().activeProjectId).toBe("pre-load-id")
    expect(await loadActiveProjectId()).toBe("pre-load-id")
  })

  // A workspace shared with this person through the collaboration plane has no
  // local row (no folder here). It is not a local project, so it is never the
  // active workspace: every send, scope read and trust check resolves the
  // active workspace from local rows, and a pointer naming a shared id
  // resolves to none. A persisted shared id is moved to the most recently used
  // local workspace when the store loads.
  it("moves a pointer naming a shared workspace (no local row) to a local one on load", async () => {
    await useProjectStore.getState().load()
    const local = useProjectStore.getState().createProject({ name: "Local" })
    await flush()
    await persistActiveProjectId("collab-ws-shared")

    useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
    await useProjectStore.getState().load()
    await settleActivePointerWrites()

    expect(useProjectStore.getState().activeProjectId).toBe(local.id)
    expect(await loadActiveProjectId()).toBe(local.id)
  })

  it("does not keep a pointer chosen before hydration that names no workspace (F11)", async () => {
    useProjectStore.getState().setActiveProject("never-existed")
    await useProjectStore.getState().load()
    await settleActivePointerWrites()
    expect(useProjectStore.getState().activeProjectId).toBe(DEFAULT_PROJECT_ID)
    expect(await loadActiveProjectId()).toBe(DEFAULT_PROJECT_ID)
  })
})

describe("mutations persist (only after load)", () => {
  it("does NOT persist before load() has run", async () => {
    useProjectStore.getState().createProject({ name: "Ghost" })
    await flush()
    expect(await getAllProjects()).toEqual([])
  })

  it("createProject persists rootDir + additionalDirs after load", async () => {
    await useProjectStore.getState().load()
    const p = useProjectStore
      .getState()
      .createProject({ name: "Beta", rootDir: "/tmp/b", additionalDirs: ["/x", "/y"] })
    await flush()
    const rows = await getAllProjects()
    const row = rows.find((project) => project.id === p.id)
    expect(row?.rootDir).toBe("/tmp/b")
    expect(row?.additionalDirs).toEqual(["/x", "/y"])
  })

  it("updateProject persists changes", async () => {
    await useProjectStore.getState().load()
    const p = useProjectStore.getState().createProject({ name: "Gamma" })
    useProjectStore.getState().updateProject(p.id, { rootDir: "/tmp/g", additionalDirs: ["/z"] })
    await flush()
    const row = (await getAllProjects()).find((x) => x.id === p.id)
    expect(row?.rootDir).toBe("/tmp/g")
    expect(row?.additionalDirs).toEqual(["/z"])
  })

  it("updateProjectDurably resolves only once the row is written", async () => {
    await useProjectStore.getState().load()
    const p = useProjectStore.getState().createProject({ name: "Durable", rootDir: "/d" })
    const saved = await useProjectStore
      .getState()
      .updateProjectDurably(p.id, { customInstructions: "Use pnpm." })
    expect(saved.customInstructions).toBe("Use pnpm.")
    expect((await getDb().projects.get(p.id))?.customInstructions).toBe("Use pnpm.")
  })

  // F13: a failed write used to be swallowed while the caller reported success.
  it("updateProjectDurably rejects a failed write and puts the previous row back", async () => {
    await useProjectStore.getState().load()
    const p = useProjectStore.getState().createProject({ name: "Durable", rootDir: "/d" })
    await waitForCondition(async () => expect(await getDb().projects.get(p.id)).toBeDefined())
    const quota = Object.assign(new Error("quota"), { name: "QuotaExceededError" })
    const put = jest.spyOn(getDb().projects, "put").mockRejectedValueOnce(quota)
    try {
      await expect(
        useProjectStore.getState().updateProjectDurably(p.id, { customInstructions: "Lost?" })
      ).rejects.toMatchObject({ name: "QuotaExceededError" })
    } finally {
      put.mockRestore()
    }
    const inMemory = useProjectStore.getState().projects.find((x) => x.id === p.id)
    expect(inMemory?.customInstructions).toBeUndefined()
    expect((await getDb().projects.get(p.id))?.customInstructions).toBeUndefined()
  })

  it("updateProjectDurably refuses an unknown workspace and an unhydrated store", async () => {
    await expect(
      useProjectStore.getState().updateProjectDurably("nope", { description: "x" })
    ).rejects.toThrow("not loaded")
    await useProjectStore.getState().load()
    await expect(
      useProjectStore.getState().updateProjectDurably("nope", { description: "x" })
    ).rejects.toThrow("not found")
  })

  it("deleteProject removes the persisted row and points the active pointer at Default", async () => {
    await useProjectStore.getState().load()
    const p = useProjectStore.getState().createProject({ name: "Delta" })
    useProjectStore.getState().setActiveProject(p.id)
    await flush()
    await useProjectStore.getState().deleteProject(p.id)
    await waitForCondition(async () => {
      expect((await getAllProjects()).find((x) => x.id === p.id)).toBeUndefined()
    })
    await settleActivePointerWrites()
    expect(await loadActiveProjectId()).toBe(DEFAULT_PROJECT_ID)
  })

  it.each(["detach", "delete-data"] as const)(
    "deleteProject (%s) completes while the app's own subscription re-adopts every write (W01)",
    async (mode) => {
      await useProjectStore.getState().load()
      const p = useProjectStore.getState().createProject({ name: "Live" })
      await waitForCondition(async () => expect(await getDb().projects.get(p.id)).toBeDefined())
      await getDb().sessions.put({
        id: "s-live",
        projectId: p.id,
        title: "Chat",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      let emissions = 0
      const subscription = Dexie.liveQuery(() => getAllProjects()).subscribe((rows) => {
        emissions += 1
        useProjectStore.getState().adoptPersistedProjects(rows)
      })
      try {
        await waitForCondition(() => expect(emissions).toBeGreaterThan(0))
        await useProjectStore.getState().deleteProject(p.id, mode)
      } finally {
        subscription.unsubscribe()
      }
      expect(await getDb().projects.get(p.id)).toBeUndefined()
      const session = await getDb().sessions.get("s-live")
      if (mode === "detach") expect(session?.projectId).toBe(DEFAULT_PROJECT_ID)
      else expect(session).toBeUndefined()
    }
  )

  it("never writes a pointer to a workspace this device does not have (W04)", async () => {
    await useProjectStore.getState().load()
    const local = useProjectStore.getState().createProject({ name: "Local" })
    useProjectStore.getState().setActiveProject(local.id)
    useProjectStore.getState().setActiveProject("removed")
    await settleActivePointerWrites()
    expect(await loadActiveProjectId()).toBe(local.id)
  })

  it.each(["detach", "delete-data"] as const)(
    "deleteProject (%s) refuses while an agent works on one of the workspace's issues, and changes nothing (X18)",
    async (mode) => {
      const { createIssueProject } = await import("@/lib/db/issue-projects")
      const { createIssue } = await import("@/lib/db/issues")
      const { claimIssueRun, settleIssueRun, IssueRunActiveError } =
        await import("@/lib/db/issue-runs")
      await useProjectStore.getState().load()
      const p = useProjectStore.getState().createProject({ name: "Busy" })
      await waitForCondition(async () => expect(await getDb().projects.get(p.id)).toBeDefined())
      await getDb().sessions.put({
        id: "s-busy",
        projectId: p.id,
        title: "Chat",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      const human = { kind: "human" } as const
      const container = await createIssueProject({ projectId: p.id, name: "Busy", key: "BSY" })
      const issue = await createIssue({
        projectId: p.id,
        issueProjectId: container.id,
        title: "Work",
        createdBy: human,
      })
      const run = await claimIssueRun({
        issueId: issue.id,
        projectId: p.id,
        adapterId: "agent-task",
        kind: "agent-task",
        by: human,
        status: "running",
        targetId: "engine-1",
      })

      await expect(useProjectStore.getState().deleteProject(p.id, mode)).rejects.toBeInstanceOf(
        IssueRunActiveError
      )

      // Refused before the first step: the conversation was neither handed to
      // Default nor deleted, and the tracker still holds the run.
      expect(useProjectStore.getState().projects.map((x) => x.id)).toContain(p.id)
      expect(await getDb().projects.get(p.id)).toBeDefined()
      expect(await getDb().sessions.get("s-busy")).toMatchObject({ projectId: p.id })
      expect(await getDb().issueRuns.get(run.id)).toMatchObject({ status: "running" })

      // Once the person stops the run, the same removal goes through.
      await settleIssueRun(run.id, { status: "cancelled", reason: "stopped by a person" })
      await useProjectStore.getState().deleteProject(p.id, mode)
      expect(await getDb().projects.get(p.id)).toBeUndefined()
      // Kept with the rest of the contents, or deleted with them (W02).
      const left = [await getDb().issues.get(issue.id), await getDb().issueRuns.get(run.id)]
      expect(left.map((row) => row?.projectId)).toEqual(
        mode === "detach" ? [DEFAULT_PROJECT_ID, DEFAULT_PROJECT_ID] : [undefined, undefined]
      )
    }
  )

  it("setActiveProject persists the pointer", async () => {
    await useProjectStore.getState().load()
    const p = useProjectStore.getState().createProject({ name: "Eps" })
    useProjectStore.getState().setActiveProject(p.id)
    await settleActivePointerWrites()
    expect(await loadActiveProjectId()).toBe(p.id)
  })
})

describe("the stored row is what an edit changes", () => {
  const note = { name: "a.md", type: "markdown", content: "a", size: 1 } as const
  const store = () => useProjectStore.getState()
  const stored = (id: string) => getDb().projects.get(id)

  async function loadedWorkspace(name: string) {
    await store().load()
    return store().createProjectDurably({ name })
  }

  it("keeps the edits made in the same tick a workspace is created", async () => {
    await store().load()
    const { id } = store().createProject({ name: "New" })
    store().updateProject(id, { description: "first" })
    store().addSessionToProject(id, "s1")
    await waitForCondition(async () =>
      expect(await stored(id)).toMatchObject({ description: "first", sessionIds: ["s1"] })
    )
  })

  it("leaves what was written beside it, whichever edit follows (W03)", async () => {
    const { id } = await loadedWorkspace("Landing")
    const landed = { ...note, id: "landed", createdAt: new Date(1), updatedAt: new Date(1) }
    // As a removal does: the files it moved here, which this copy has not seen yet.
    const land = () => getDb().projects.update(id, { knowledgeBase: [landed] } as never)
    const edits: Array<[string, () => unknown, Record<string, unknown>]> = [
      ["rename", () => store().updateProjectDurably(id, { name: "Renamed" }), { name: "Renamed" }],
      ["open", () => store().setActiveProject(id), {}],
      ["pin", () => store().updateProject(id, { pinned: true }), { pinned: true }],
      ["link", () => store().addSessionToProject(id, "s1"), { sessionIds: ["s1"] }],
      ["unlink", () => store().removeSessionFromProject(id, "s1"), { sessionIds: [] }],
    ]
    for (const [name, edit, changed] of edits) {
      useProjectStore.setState((state) => ({
        projects: state.projects.map((p) => (p.id === id ? { ...p, knowledgeBase: [] } : p)),
      }))
      await land()
      await edit()
      await waitForCondition(async () => expect(await stored(id)).toMatchObject(changed))
      await flush()
      expect([name, (await stored(id))?.knowledgeBase]).toEqual([name, [landed]])
    }

    const added = await store().addKnowledgeFile(id, { ...note, name: "b.md" })
    expect((await stored(id))?.knowledgeBase).toEqual([landed, added])
    // What is on screen catches up with the row it changed.
    expect(store().projects.find((p) => p.id === id)?.knowledgeBase).toEqual([landed, added])
  })

  it("counts both of two edits derived from the row at the same time", async () => {
    const { id } = await loadedWorkspace("Tagged")
    const tag = (next: string) =>
      store().updateProjectDurably(id, ({ tags }) => ({ tags: [...(tags ?? []), next] }))
    await Promise.all([tag("a"), tag("b")])
    expect((await stored(id))?.tags).toEqual(["a", "b"])
  })

  it("takes no file and no restore once its contents have left, and keeps the record of it", async () => {
    const { applyWorkspaceScheduleRebind } = jest.requireMock(
      "@/lib/workspace/rebind-workspace-schedules"
    ) as { applyWorkspaceScheduleRebind: jest.Mock }
    const { id } = await loadedWorkspace("Half gone")
    applyWorkspaceScheduleRebind.mockRejectedValueOnce(new Error("scheduler busy"))
    await expect(store().deleteProject(id)).rejects.toThrow()

    const removing = { code: "workspace_removal_in_progress" }
    await expect(store().addKnowledgeFile(id, note)).rejects.toMatchObject(removing)
    await expect(store().updateProjectDurably(id, { isArchived: false })).rejects.toMatchObject(
      removing
    )
    // A plugin writes `metadata` whole, and the record of the removal is in it.
    await store().updateProjectDurably(id, { metadata: { plugin: 1 } })
    expect(readRemovalMarker(await stored(id))?.done).toEqual(["contents"])
    expect((await stored(id))?.metadata).toMatchObject({ plugin: 1 })

    await store().deleteProject(id)
    expect(await stored(id)).toBeUndefined()
  })
})

describe("a removal that stopped after its contents moved (W08)", () => {
  it("files a conversation asked for by the old id where the others went", async () => {
    const { applyWorkspaceScheduleRebind } = jest.requireMock(
      "@/lib/workspace/rebind-workspace-schedules"
    ) as { applyWorkspaceScheduleRebind: jest.Mock }
    const { createSession } = await import("@/lib/db/sessions")
    await useProjectStore.getState().load()
    const doomed = useProjectStore.getState().createProject({ name: "Doomed" })
    await waitForCondition(async () => expect(await getDb().projects.get(doomed.id)).toBeDefined())
    applyWorkspaceScheduleRebind.mockRejectedValueOnce(new Error("scheduler busy"))
    await expect(useProjectStore.getState().deleteProject(doomed.id)).rejects.toThrow()

    const late = await createSession({
      title: "Late",
      projectId: doomed.id,
      executionContext: { projectId: doomed.id, location: "local", projectRoot: "/x" } as never,
    })
    const row = await getDb().sessions.get(late.id)
    expect(row?.projectId).toBe(DEFAULT_PROJECT_ID)
    expect(row?.executionContext).toBeUndefined()
    expect(late.projectId).toBe(DEFAULT_PROJECT_ID)

    await useProjectStore.getState().deleteProject(doomed.id)
    expect(await getDb().sessions.where("projectId").equals(doomed.id).count()).toBe(0)
  })
})

it("refuses to delete data over an unconfirmed installed app before touching the workspace (W05)", async () => {
  await useProjectStore.getState().load()
  const kept = useProjectStore.getState().createProject({ name: "Has app" })
  await waitForCondition(async () => expect(await getDb().projects.get(kept.id)).toBeDefined())
  await getDb().artifacts.put({ id: "art", projectId: kept.id, updatedAt: 1 } as never)
  await getDb().artifactAppInstalls.put({ installId: "app-1", artifactId: "art" } as never)

  await expect(
    useProjectStore.getState().deleteProject(kept.id, "delete-data")
  ).rejects.toMatchObject({ code: "workspace_apps_unconfirmed", installIds: ["app-1"] })
  expect((await getDb().projects.get(kept.id))?.metadata).toBeUndefined()
})
