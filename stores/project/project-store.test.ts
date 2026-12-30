/**
 * @jest-environment jsdom
 *
 * Coverage focus: every project-store mutation that owns a plugin hook
 * dispatch fires that dispatch exactly once after the state mutation
 * completes (and not at all when the mutation was a no-op).
 */

const dispatchProjectCreate = jest.fn<Promise<void>, unknown[]>(async () => undefined)
const dispatchProjectUpdate = jest.fn<Promise<void>, unknown[]>(async () => undefined)
const dispatchProjectDelete = jest.fn<Promise<void>, unknown[]>(async () => undefined)
const dispatchProjectSwitch = jest.fn<void, unknown[]>()
const dispatchKnowledgeFileAdd = jest.fn<Promise<void>, unknown[]>(async () => undefined)
const dispatchKnowledgeFileRemove = jest.fn<void, unknown[]>()
const dispatchSessionLinked = jest.fn<void, unknown[]>()
const dispatchSessionUnlinked = jest.fn<void, unknown[]>()
const getAllProjects = jest.fn()
const putProject = jest.fn()
const deleteProjectRow = jest.fn()
const loadActiveProjectId = jest.fn()
const persistActiveProjectId = jest.fn()
const ensureDefaultProject = jest.fn()
const deleteProjectCascade = jest.fn()
const mockLoadPort = jest.fn()
jest.mock("@/lib/modules/ports", () => ({
  ...jest.requireActual("@/lib/modules/ports"),
  loadPort: (name: string) => mockLoadPort(name),
}))
const detachProjectContents = jest.fn()
const releaseProjectPortLeases = jest.fn()
jest.mock("@/lib/task-workspace/execution-port-lease", () => ({
  releaseProjectPortLeases: (...args: unknown[]) => releaseProjectPortLeases(...args),
}))

jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    dispatchProjectCreate,
    dispatchProjectUpdate,
    dispatchProjectDelete,
    dispatchProjectSwitch,
    dispatchKnowledgeFileAdd,
    dispatchKnowledgeFileRemove,
    dispatchSessionLinked,
    dispatchSessionUnlinked,
  }),
}))

// The removal record's own rules (revision, lease) run for real over a one-table
// fake, so a test edits the TABLE to model another window.
const projectRows = new Map<string, Project>()
jest.mock("@/lib/db/schema", () => ({
  // Resolved per call: the real module reaches this store while it loads.
  captureDatabaseScope: () =>
    jest.requireActual<typeof import("@/lib/db/schema")>("@/lib/db/schema").captureDatabaseScope(),
  withDbReadRetry: (read: () => Promise<unknown>) =>
    jest.requireActual<typeof import("@/lib/db/schema")>("@/lib/db/schema").withDbReadRetry(read),
  getDb: () => ({
    projects: {
      get: async (id: string) => projectRows.get(id),
      put: async (row: Project) => void projectRows.set(row.id, row),
    },
    transaction: async (...args: unknown[]) => (args.at(-1) as () => Promise<unknown>)(),
  }),
}))
jest.mock("@/lib/db/projects", () => ({
  ...jest.requireActual("@/lib/db/projects"),
  getAllProjects: (...args: unknown[]) => getAllProjects(...args),
  putProject: (...args: unknown[]) => putProject(...args),
  deleteProjectRow: (...args: unknown[]) => deleteProjectRow(...args),
  loadActiveProjectId: (...args: unknown[]) => loadActiveProjectId(...args),
  persistActiveProjectId: (...args: unknown[]) => persistActiveProjectId(...args),
}))

const assertNoActiveIssueRunsInWorkspace = jest.fn()
jest.mock("@/lib/db/issue-projects", () => ({
  assertNoActiveIssueRunsInWorkspace: (...args: unknown[]) =>
    assertNoActiveIssueRunsInWorkspace(...args),
}))

const assertWorkspaceAppsConfirmed = jest.fn(async (..._args: unknown[]) => undefined)
const retryProjectCleanup = jest.fn()
jest.mock("@/lib/db/project-scope", () => ({
  ensureDefaultProject: (...args: unknown[]) => ensureDefaultProject(...args),
  deleteProjectCascade: (...args: unknown[]) => deleteProjectCascade(...args),
  detachProjectContents: (...args: unknown[]) => detachProjectContents(...args),
  assertWorkspaceAppsConfirmed: (...args: unknown[]) => assertWorkspaceAppsConfirmed(...args),
  retryProjectCleanup: (...args: unknown[]) => retryProjectCleanup(...args),
}))

const planWorkspaceScheduleRebind = jest.fn()
const applyWorkspaceScheduleRebind = jest.fn()
jest.mock("@/lib/workspace/rebind-workspace-schedules", () => ({
  planWorkspaceScheduleRebind: (...args: unknown[]) => planWorkspaceScheduleRebind(...args),
  applyWorkspaceScheduleRebind: (...args: unknown[]) => applyWorkspaceScheduleRebind(...args),
}))

const listWorkspaceSessions = jest.fn()
jest.mock("@/lib/db/sessions", () => ({
  listWorkspaceSessions: (...args: unknown[]) => listWorkspaceSessions(...args),
}))

const hasActiveSession = jest.fn()
jest.mock("@/lib/execution/broker", () => ({
  getExecutionBroker: () => ({ hasActiveSession: (id: string) => hasActiveSession(id) }),
}))

import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { useProjectStore } from "./project-store"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import {
  isWorkspaceBeingRemoved,
  WorkspaceRemovalInProgressError,
} from "@/lib/workspace/workspace-removal-fence"
import {
  currentRemovalLeaseOwnerId,
  hasActiveRemovalLease,
  metadataWithRemovalMarker,
  readRemovalMarker,
} from "@/lib/workspace/workspace-removal"

function projectFixture(overrides: Partial<Project> = {}): Project {
  const now = new Date("2026-01-01T00:00:00.000Z")
  return {
    id: "project-default",
    name: "Default",
    roots: [],
    knowledgeBase: [],
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
    lastAccessedAt: now,
    ...overrides,
  }
}

beforeEach(() => {
  releaseProjectPortLeases.mockReset().mockResolvedValue(undefined)
  clearActiveRuntimeTargetContext()
  useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
  dispatchProjectCreate.mockClear()
  dispatchProjectUpdate.mockClear()
  dispatchProjectDelete.mockClear()
  dispatchProjectSwitch.mockClear()
  dispatchKnowledgeFileAdd.mockClear()
  dispatchKnowledgeFileRemove.mockClear()
  dispatchSessionLinked.mockClear()
  dispatchSessionUnlinked.mockClear()
  projectRows.clear()
  getAllProjects.mockReset().mockResolvedValue([])
  putProject.mockReset().mockImplementation(async (row: Project) => {
    projectRows.set(row.id, row)
  })
  deleteProjectRow.mockReset().mockResolvedValue(undefined)
  loadActiveProjectId.mockReset().mockResolvedValue(null)
  persistActiveProjectId.mockReset().mockResolvedValue(undefined)
  ensureDefaultProject.mockReset().mockResolvedValue(projectFixture())
  mockLoadPort.mockReset()
  deleteProjectCascade
    .mockReset()
    .mockImplementation(async (_id, _installs, _uninstall, settle) => {
      await settle(["media", "runtime-objects", "vectors"])
      return { residue: [] }
    })
  detachProjectContents.mockReset().mockImplementation(async (_id, settle) => {
    await settle()
    return "project-default"
  })
  retryProjectCleanup.mockReset().mockResolvedValue([])
  planWorkspaceScheduleRebind.mockReset().mockResolvedValue([])
  applyWorkspaceScheduleRebind.mockReset().mockResolvedValue([])
  listWorkspaceSessions.mockReset().mockResolvedValue([])
  hasActiveSession.mockReset().mockReturnValue(false)
})

describe("load", () => {
  it("establishes the default project outside live queries when no active project is persisted", async () => {
    const fallback = projectFixture()
    getAllProjects.mockResolvedValueOnce([])
    loadActiveProjectId.mockResolvedValueOnce(null)
    ensureDefaultProject.mockResolvedValueOnce(fallback)

    await useProjectStore.getState().load()

    expect(ensureDefaultProject).toHaveBeenCalledTimes(1)
    expect(useProjectStore.getState().loaded).toBe(true)
    expect(useProjectStore.getState().activeProjectId).toBe(fallback.id)
    expect(useProjectStore.getState().projects).toEqual([fallback])
  })

  it("recovers the saved workspace when a database reopen interrupts startup", async () => {
    const project = projectFixture({ id: "saved" })
    getAllProjects
      .mockRejectedValueOnce(Object.assign(new Error("closed"), { name: "DatabaseClosedError" }))
      .mockResolvedValueOnce([project])
    loadActiveProjectId.mockResolvedValue(project.id)
    await useProjectStore.getState().load()
    expect(useProjectStore.getState().activeProjectId).toBe(project.id)
    expect(ensureDefaultProject).not.toHaveBeenCalled()
  })

  it("can retry a failed workspace hydration without resetting the account", async () => {
    const project = projectFixture({ id: "saved" })
    getAllProjects.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce([project])
    loadActiveProjectId.mockResolvedValue(project.id)
    await useProjectStore.getState().load()
    expect(useProjectStore.getState().loadFailed).toBe(true)
    await useProjectStore.getState().load()
    expect(useProjectStore.getState().activeProjectId).toBe(project.id)
    expect(useProjectStore.getState().loadFailed).toBe(false)
  })

  it("falls back to an in-memory loaded store when persistence is unavailable", async () => {
    getAllProjects.mockRejectedValueOnce(new Error("indexeddb unavailable"))

    await useProjectStore.getState().load()

    expect(useProjectStore.getState().loaded).toBe(true)
    expect(useProjectStore.getState().projects).toEqual([])
    expect(ensureDefaultProject).not.toHaveBeenCalled()
  })
})

describe("adoptPersistedProjects", () => {
  it("drops a row deleted elsewhere but keeps one whose write is in flight (F11)", async () => {
    await useProjectStore.getState().load()
    let finish: () => void = () => {}
    putProject.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
    const fresh = useProjectStore.getState().createProject({ name: "fresh" })
    const gone = projectFixture({ id: "gone" })
    useProjectStore.setState((state) => ({ projects: [...state.projects, gone] }))

    useProjectStore.getState().adoptPersistedProjects([projectFixture()])
    const ids = useProjectStore.getState().projects.map((p) => p.id)
    expect(ids).toContain(fresh.id)
    expect(ids).not.toContain("gone")

    finish()
    await Promise.resolve()
    await Promise.resolve()
    useProjectStore.getState().adoptPersistedProjects([projectFixture()])
    expect(useProjectStore.getState().projects.map((p) => p.id)).toEqual(["project-default"])
  })

  it("moves the active pointer off a workspace deleted or archived elsewhere (F11)", async () => {
    const other = projectFixture({ id: "other", lastAccessedAt: new Date("2026-02-01") })
    getAllProjects.mockResolvedValueOnce([projectFixture(), other, projectFixture({ id: "gone" })])
    loadActiveProjectId.mockResolvedValueOnce("gone")
    await useProjectStore.getState().load()
    expect(useProjectStore.getState().activeProjectId).toBe("gone")

    useProjectStore.getState().adoptPersistedProjects([projectFixture(), other])
    await Promise.resolve()
    expect(useProjectStore.getState().activeProjectId).toBe("other")
    expect(persistActiveProjectId).toHaveBeenLastCalledWith("other")

    useProjectStore
      .getState()
      .adoptPersistedProjects([projectFixture(), { ...other, isArchived: true }])
    await Promise.resolve()
    expect(useProjectStore.getState().activeProjectId).toBe("project-default")
  })
})

describe("load repairs the active pointer", () => {
  it("does not restore a pointer naming a workspace that no longer exists (F11)", async () => {
    getAllProjects.mockResolvedValueOnce([projectFixture()])
    loadActiveProjectId.mockResolvedValueOnce("deleted-elsewhere")
    await useProjectStore.getState().load()
    expect(useProjectStore.getState().activeProjectId).toBe("project-default")
    expect(persistActiveProjectId).toHaveBeenCalledWith("project-default")
  })
})

describe("createProjectDurably", () => {
  it("resolves once the row is written", async () => {
    await useProjectStore.getState().load()
    const project = await useProjectStore.getState().createProjectDurably({ name: "Saved" })
    expect(putProject).toHaveBeenCalledWith(project)
    expect(dispatchProjectCreate).toHaveBeenCalledWith(project)
  })

  it("takes the row back out and rejects when the write fails (F12)", async () => {
    await useProjectStore.getState().load()
    putProject.mockRejectedValueOnce(new Error("disk full"))
    await expect(useProjectStore.getState().createProjectDurably({ name: "Lost" })).rejects.toThrow(
      "disk full"
    )
    expect(useProjectStore.getState().projects.some((p) => p.name === "Lost")).toBe(false)
    expect(dispatchProjectCreate).not.toHaveBeenCalled()
  })
})

describe("createProject with an id it already has elsewhere", () => {
  it("keeps the id and the repository", () => {
    const project = useProjectStore.getState().createProject({
      id: "project-from-desktop",
      name: "App",
      repository: { remoteUrl: "https://github.com/acme/app.git", capturedAt: 1 },
    })
    expect(project.id).toBe("project-from-desktop")
    expect(project.repository).toEqual({
      remoteUrl: "https://github.com/acme/app.git",
      capturedAt: 1,
    })
  })
})

describe("createProject dispatch", () => {
  it("fires dispatchProjectCreate after the project lands in state", () => {
    const project = useProjectStore.getState().createProject({ name: "Alpha" })
    expect(useProjectStore.getState().projects).toHaveLength(1)
    expect(dispatchProjectCreate).toHaveBeenCalledTimes(1)
    expect(dispatchProjectCreate).toHaveBeenCalledWith(project)
  })

  it("normalizes blank names and clones initial tags", () => {
    const project = useProjectStore
      .getState()
      .createProject({ name: "  ", tags: ["alpha", "beta"] })

    expect(project.name).toBe("New Project")
    expect(project.tags).toEqual(["alpha", "beta"])
  })
})

describe("updateProject dispatch", () => {
  it("fires dispatchProjectUpdate with the updated project and the patch", () => {
    const project = useProjectStore.getState().createProject({ name: "Alpha" })
    dispatchProjectUpdate.mockClear()
    useProjectStore.getState().updateProject(project.id, { description: "added" })
    expect(dispatchProjectUpdate).toHaveBeenCalledTimes(1)
    const [updated, patch] = dispatchProjectUpdate.mock.calls[0]
    expect((updated as { id: string }).id).toBe(project.id)
    expect((updated as { description?: string }).description).toBe("added")
    expect(patch).toEqual({ description: "added" })
  })

  it("does not fire dispatchProjectUpdate when the project id is unknown", () => {
    useProjectStore.getState().updateProject("missing", { description: "x" })
    expect(dispatchProjectUpdate).not.toHaveBeenCalled()
  })
})

describe("deleteProject dispatch", () => {
  it("releases project subjects on deletion but retains them while archived", async () => {
    const project = useProjectStore.getState().createProject({ name: "leased", rootDir: "/repo" })
    const archivedAt = new Date(project.updatedAt.getTime() + 1000)
    jest.useFakeTimers({ now: archivedAt })
    try {
      useProjectStore.getState().archiveProject(project.id)
    } finally {
      jest.useRealTimers()
    }
    expect(releaseProjectPortLeases).not.toHaveBeenCalled()
    await useProjectStore.getState().deleteProject(project.id)
    expect(releaseProjectPortLeases).toHaveBeenCalledWith(
      project.id,
      undefined,
      {
        ...project,
        isArchived: true,
        updatedAt: archivedAt,
      },
      expect.objectContaining({ assertActive: expect.any(Function) })
    )
  })

  it("keeps the project when lease release fails", async () => {
    const project = useProjectStore.getState().createProject({ name: "leased", rootDir: "/repo" })
    const error = new Error("Occupied: 41000")
    releaseProjectPortLeases.mockRejectedValueOnce(error)
    await expect(useProjectStore.getState().deleteProject(project.id)).rejects.toBe(error)
    expect(useProjectStore.getState().projects).toContain(project)
    expect(deleteProjectRow).not.toHaveBeenCalled()
    expect(dispatchProjectDelete).not.toHaveBeenCalled()
  })

  it("does not acquire a removal lease across a round trip between Hosts", async () => {
    setActiveRuntimeTargetContext("acct_local", "host-a", 0)
    const project = projectFixture({ id: "interrupted" })
    getAllProjects.mockResolvedValue([project])
    loadActiveProjectId.mockResolvedValue(project.id)
    await useProjectStore.getState().load()
    planWorkspaceScheduleRebind.mockImplementationOnce(async () => {
      setActiveRuntimeTargetContext("acct_local", "host-b", 0)
      setActiveRuntimeTargetContext("acct_local", "host-a", 0)
      return []
    })
    await expect(
      useProjectStore.getState().deleteProject(project.id, "delete-data")
    ).rejects.toMatchObject({ code: "workspace_changed_during_removal" })
    expect(projectRows.has(project.id)).toBe(false)
    expect(deleteProjectCascade).not.toHaveBeenCalled()
    expect(dispatchProjectDelete).not.toHaveBeenCalled()
  })

  it.each(["uninstall", "cleanup", "commit"])(
    "keeps the new Host untouched if the target changes during %s",
    async (stage) => {
      setActiveRuntimeTargetContext("acct_local", "host-a")
      const project = projectFixture({ id: "reused", name: "First" })
      const replacement = projectFixture({ id: project.id, name: "Second" })
      getAllProjects.mockResolvedValue([project])
      loadActiveProjectId.mockResolvedValue(project.id)
      await useProjectStore.getState().load()
      const switchHost = () => {
        setActiveRuntimeTargetContext("acct_local", "host-b")
        projectRows.set(project.id, replacement)
        useProjectStore.setState({ projects: [replacement], activeProjectId: project.id })
      }
      const uninstallForDeletion = jest.fn().mockResolvedValue(undefined)
      if (stage === "uninstall") {
        deleteProjectCascade.mockImplementationOnce(async (_id, confirmed, uninstall) => {
          await uninstall(confirmed)
          return { residue: [] }
        })
        mockLoadPort.mockImplementationOnce(async () => {
          switchHost()
          return { uninstallForDeletion }
        })
      } else if (stage === "cleanup") {
        deleteProjectCascade.mockImplementationOnce(async (_id, _confirmed, _uninstall, settle) => {
          await settle(["media", "vectors"])
          switchHost()
          return { residue: ["vectors"] }
        })
      } else {
        deleteProjectRow.mockImplementationOnce(async () => switchHost())
      }
      const outcome = await useProjectStore
        .getState()
        .deleteProject(project.id, "delete-data", ["app"])
        .catch((error: unknown) => error)
      expect(uninstallForDeletion).not.toHaveBeenCalled()
      expect(projectRows.get(project.id)).toEqual(replacement)
      expect(useProjectStore.getState().projects).toEqual([replacement])
      expect(useProjectStore.getState().activeProjectId).toBe(replacement.id)
      expect(dispatchProjectDelete).not.toHaveBeenCalled()
      expect(dispatchProjectSwitch).not.toHaveBeenCalled()
      if (stage !== "commit") {
        expect(releaseProjectPortLeases).not.toHaveBeenCalled()
        expect(deleteProjectRow).not.toHaveBeenCalled()
      }
      expect(outcome).toMatchObject({ code: "workspace_changed_during_removal" })
      clearActiveRuntimeTargetContext()
      await useProjectStore.getState().load()
    }
  )

  it("resolves the uninstall port only for confirmed installs and keeps the project on refusal", async () => {
    const project = projectFixture({ id: "installed" })
    useProjectStore.setState({ projects: [project], loaded: true })
    deleteProjectCascade.mockImplementation(async (_id, confirmed, uninstall) => {
      await uninstall(confirmed)
      return { residue: [] }
    })
    const remove = () =>
      useProjectStore.getState().deleteProject(project.id, "delete-data", ["app"])
    mockLoadPort.mockResolvedValueOnce(null)
    await expect(remove()).rejects.toMatchObject({ code: "workspace_removal_incomplete" })
    expect(mockLoadPort).toHaveBeenCalledWith("artifact-installs")
    expect(deleteProjectRow).not.toHaveBeenCalled()
    const uninstallForDeletion = jest.fn().mockResolvedValue(undefined)
    mockLoadPort.mockResolvedValueOnce({ uninstallForDeletion })
    await remove()
    expect(uninstallForDeletion).toHaveBeenCalledWith(["app"])
    expect(deleteProjectRow).toHaveBeenCalled()
  })

  it("retains the lease when project cleanup refuses deletion", async () => {
    const project = projectFixture({ id: "leased-project" })
    useProjectStore.setState({ projects: [project], loaded: true })
    const refusal = new Error("gateway task is active")
    deleteProjectCascade.mockRejectedValueOnce(refusal)
    await expect(
      useProjectStore.getState().deleteProject(project.id, "delete-data")
    ).rejects.toMatchObject({ code: "workspace_removal_incomplete", cause: refusal })
    expect(releaseProjectPortLeases).not.toHaveBeenCalled()
    expect(deleteProjectRow).not.toHaveBeenCalled()
    const kept = useProjectStore.getState().projects.find((p) => p.id === project.id)
    expect(readRemovalMarker(kept)).toMatchObject({
      mode: "delete-data",
      done: [],
      failure: { stage: "contents", message: "gateway task is active" },
    })
    expect(isWorkspaceBeingRemoved(project.id)).toBe(false)
  })

  it.each(["detach", "delete-data"] as const)(
    "asks the issue tracker before the first irreversible step (%s, X18)",
    async (mode) => {
      const project = projectFixture({ id: "busy-project" })
      useProjectStore.setState({ projects: [project], loaded: true })
      const refusal = new Error("Issue i1 already has an active run (r1)")
      assertNoActiveIssueRunsInWorkspace.mockRejectedValueOnce(refusal)

      await expect(useProjectStore.getState().deleteProject(project.id, mode)).rejects.toBe(refusal)

      expect(assertNoActiveIssueRunsInWorkspace).toHaveBeenCalledWith(project.id)
      expect(ensureDefaultProject).not.toHaveBeenCalled()
      expect(detachProjectContents).not.toHaveBeenCalled()
      expect(deleteProjectCascade).not.toHaveBeenCalled()
      expect(applyWorkspaceScheduleRebind).not.toHaveBeenCalled()
      expect(releaseProjectPortLeases).not.toHaveBeenCalled()
      expect(deleteProjectRow).not.toHaveBeenCalled()
      expect(putProject).not.toHaveBeenCalled()
      expect(dispatchProjectDelete).not.toHaveBeenCalled()
      expect(useProjectStore.getState().projects).toContain(project)
    }
  )

  it.each([
    ["session-running", { id: "s1", projectId: "busy-project" }, true],
    [
      "session-locked",
      {
        id: "s1",
        projectId: "busy-project",
        handoffLock: { ticketId: "t", state: "frozen", at: 1 },
      },
      false,
    ],
  ] as const)(
    "refuses with nothing changed while a conversation is %s (F27)",
    async (reason, session, running) => {
      const project = projectFixture({ id: "busy-project" })
      useProjectStore.setState({ projects: [project], loaded: true })
      listWorkspaceSessions.mockResolvedValueOnce([session])
      hasActiveSession.mockReturnValue(running)

      await expect(useProjectStore.getState().deleteProject(project.id)).rejects.toMatchObject({
        code: "workspace_busy",
        reason,
      })

      expect(detachProjectContents).not.toHaveBeenCalled()
      expect(putProject).not.toHaveBeenCalled()
      expect(useProjectStore.getState().projects).toContain(project)
      expect(isWorkspaceBeingRemoved(project.id)).toBe(false)
    }
  )

  it("holds the workspace's write fence for the whole removal (F27)", async () => {
    const project = projectFixture({ id: "fenced" })
    useProjectStore.setState({ projects: [project], loaded: true })
    const fencedDuring: boolean[] = []
    detachProjectContents.mockImplementationOnce(async () => {
      fencedDuring.push(isWorkspaceBeingRemoved("fenced"))
      return "project-default"
    })
    applyWorkspaceScheduleRebind.mockImplementationOnce(async () => {
      fencedDuring.push(isWorkspaceBeingRemoved("fenced"))
      return []
    })
    await useProjectStore.getState().deleteProject(project.id)
    expect(fencedDuring).toEqual([true, true])
    expect(isWorkspaceBeingRemoved("fenced")).toBe(false)
  })

  it("records each stage, and a retry runs only what is left (F03)", async () => {
    const project = projectFixture({ id: "half" })
    useProjectStore.setState({ projects: [project], loaded: true })
    const plan = [{ taskId: "t1", name: "Nightly", action: "move", remote: false }]
    planWorkspaceScheduleRebind.mockResolvedValueOnce(plan)
    applyWorkspaceScheduleRebind.mockRejectedValueOnce(new Error("scheduler busy"))

    await expect(useProjectStore.getState().deleteProject(project.id)).rejects.toMatchObject({
      code: "workspace_removal_incomplete",
    })
    const halfway = useProjectStore.getState().projects.find((p) => p.id === "half")
    expect(readRemovalMarker(halfway)).toMatchObject({
      mode: "detach",
      done: ["contents"],
      schedules: plan,
      failure: { stage: "schedules", message: "scheduler busy" },
    })
    expect(deleteProjectRow).not.toHaveBeenCalled()

    applyWorkspaceScheduleRebind.mockResolvedValueOnce([{ ...plan[0], outcome: "settled" }])
    // The retry asks for "delete-data", but the contents already went to
    // Default: the mode the first attempt settled them with stands.
    await useProjectStore.getState().deleteProject(project.id, "delete-data")

    expect(detachProjectContents).toHaveBeenCalledTimes(1)
    expect(deleteProjectCascade).not.toHaveBeenCalled()
    expect(planWorkspaceScheduleRebind).toHaveBeenCalledTimes(1)
    expect(applyWorkspaceScheduleRebind).toHaveBeenLastCalledWith(
      plan,
      "half",
      "project-default",
      undefined,
      expect.objectContaining({ assertActive: expect.any(Function) })
    )
    expect(deleteProjectRow).toHaveBeenCalledWith("half", expect.objectContaining({ id: "half" }))
    expect(useProjectStore.getState().projects.some((p) => p.id === "half")).toBe(false)
  })

  it("does not reactivate an archived workspace from a direct pointer change", () => {
    useProjectStore.setState({
      loaded: true,
      projects: [projectFixture({ id: "old", isArchived: true })],
      activeProjectId: null,
    })
    // The caller is told, so it does not go on to open something there.
    expect(useProjectStore.getState().setActiveProject("old")).toBe(false)
    expect(useProjectStore.getState().activeProjectId).toBeNull()
  })

  it("keeps the row until cleanup a deletion left behind is finished (F28)", async () => {
    const project = projectFixture({ id: "residue" })
    useProjectStore.setState({ projects: [project], loaded: true })
    deleteProjectCascade.mockImplementationOnce(async (_id, _installs, _uninstall, settle) => {
      await settle(["media", "runtime-objects", "vectors"])
      return { residue: ["vectors"] }
    })

    await expect(
      useProjectStore.getState().deleteProject(project.id, "delete-data")
    ).rejects.toMatchObject({ code: "workspace_removal_incomplete" })
    const kept = useProjectStore.getState().projects.find((p) => p.id === "residue")
    expect(readRemovalMarker(kept)).toMatchObject({
      done: ["contents", "schedules", "ports"],
      residue: ["vectors"],
      failure: { stage: "cleanup" },
    })
    expect(deleteProjectRow).not.toHaveBeenCalled()

    retryProjectCleanup.mockResolvedValueOnce([])
    await useProjectStore.getState().deleteProject(project.id, "delete-data")
    expect(retryProjectCleanup).toHaveBeenCalledWith("residue", ["vectors"])
    expect(deleteProjectCascade).toHaveBeenCalledTimes(1)
    expect(releaseProjectPortLeases).toHaveBeenCalledTimes(1)
    expect(deleteProjectRow).toHaveBeenCalledWith(
      "residue",
      expect.objectContaining({ id: "residue" })
    )
  })

  it("releases the subject after cleanup and before deleting the durable project row", async () => {
    const project = projectFixture({ id: "leased-project" })
    useProjectStore.setState({ projects: [project], loaded: true })
    await useProjectStore.getState().deleteProject(project.id, "delete-data")
    expect(deleteProjectCascade.mock.invocationCallOrder[0]).toBeLessThan(
      releaseProjectPortLeases.mock.invocationCallOrder[0]
    )
    expect(releaseProjectPortLeases.mock.invocationCallOrder[0]).toBeLessThan(
      deleteProjectRow.mock.invocationCallOrder[0]
    )
  })
  it("fires dispatchProjectDelete with the deleted project id", async () => {
    const project = useProjectStore.getState().createProject({ name: "Alpha" })
    dispatchProjectDelete.mockClear()
    await useProjectStore.getState().deleteProject(project.id)
    expect(dispatchProjectDelete).toHaveBeenCalledWith(project.id)
  })

  it("does not fire dispatchProjectDelete when the id does not exist", async () => {
    await useProjectStore.getState().deleteProject("missing")
    expect(dispatchProjectDelete).not.toHaveBeenCalled()
  })
})

describe("setActiveProject dispatch", () => {
  it("fires dispatchProjectSwitch when activating a real project", () => {
    const project = useProjectStore.getState().createProject({ name: "Alpha" })
    useProjectStore.getState().setActiveProject(project.id)
    expect(dispatchProjectSwitch).toHaveBeenCalledWith(project.id, null)
  })

  it("fires dispatchProjectSwitch when clearing the active project", () => {
    const project = useProjectStore.getState().createProject({ name: "Alpha" })
    useProjectStore.getState().setActiveProject(project.id)
    dispatchProjectSwitch.mockClear()
    useProjectStore.getState().setActiveProject(null)
    expect(dispatchProjectSwitch).toHaveBeenCalledWith(null, project.id)
  })

  it("fires dispatchProjectSwitch even when the id is not in the projects list yet", () => {
    useProjectStore.getState().setActiveProject("pending-id")
    expect(dispatchProjectSwitch).toHaveBeenCalledWith("pending-id", null)
  })
})

describe("addKnowledgeFile dispatch", () => {
  it("fires dispatchKnowledgeFileAdd after the file is appended", () => {
    const project = useProjectStore.getState().createProject({ name: "Alpha" })
    dispatchKnowledgeFileAdd.mockClear()
    useProjectStore.getState().addKnowledgeFile(project.id, {
      name: "n",
      type: "text",
      content: "hello",
      size: 5,
    } as never)
    expect(dispatchKnowledgeFileAdd).toHaveBeenCalledTimes(1)
    const [pid, file] = dispatchKnowledgeFileAdd.mock.calls[0]
    expect(pid).toBe(project.id)
    expect((file as { name: string }).name).toBe("n")
    expect((file as { id: string }).id).toMatch(/^kbfile-/)
  })

  it("does not fire dispatchKnowledgeFileAdd when the project id is unknown", () => {
    useProjectStore.getState().addKnowledgeFile("missing", {
      name: "n",
      type: "text",
      content: "x",
      size: 1,
    } as never)
    expect(dispatchKnowledgeFileAdd).not.toHaveBeenCalled()
  })
})

describe("removeKnowledgeFile dispatch", () => {
  it("fires dispatchKnowledgeFileRemove with project + file id", () => {
    const project = useProjectStore.getState().createProject({ name: "Alpha" })
    useProjectStore.getState().addKnowledgeFile(project.id, {
      name: "n",
      type: "text",
      content: "hello",
      size: 5,
    } as never)
    const fileId = useProjectStore.getState().projects[0].knowledgeBase[0].id
    dispatchKnowledgeFileRemove.mockClear()
    useProjectStore.getState().removeKnowledgeFile(project.id, fileId)
    expect(dispatchKnowledgeFileRemove).toHaveBeenCalledWith(project.id, fileId)
  })

  it("does not fire when the file id is unknown", () => {
    const project = useProjectStore.getState().createProject({ name: "Alpha" })
    dispatchKnowledgeFileRemove.mockClear()
    useProjectStore.getState().removeKnowledgeFile(project.id, "missing-file")
    expect(dispatchKnowledgeFileRemove).not.toHaveBeenCalled()
  })
})

describe("addSessionToProject dispatch", () => {
  it("fires dispatchSessionLinked with project + session id", () => {
    const project = useProjectStore.getState().createProject({ name: "Alpha" })
    useProjectStore.getState().addSessionToProject(project.id, "session-1")
    expect(dispatchSessionLinked).toHaveBeenCalledWith(project.id, "session-1")
  })

  it("does not re-fire when the session is already linked", () => {
    const project = useProjectStore.getState().createProject({ name: "Alpha" })
    useProjectStore.getState().addSessionToProject(project.id, "session-1")
    dispatchSessionLinked.mockClear()
    useProjectStore.getState().addSessionToProject(project.id, "session-1")
    expect(dispatchSessionLinked).not.toHaveBeenCalled()
  })
})

describe("removeSessionFromProject dispatch", () => {
  it("fires dispatchSessionUnlinked when the session was actually linked", () => {
    const project = useProjectStore.getState().createProject({ name: "Alpha" })
    useProjectStore.getState().addSessionToProject(project.id, "session-1")
    dispatchSessionUnlinked.mockClear()
    useProjectStore.getState().removeSessionFromProject(project.id, "session-1")
    expect(dispatchSessionUnlinked).toHaveBeenCalledWith(project.id, "session-1")
  })

  it("does not fire when the session was never linked", () => {
    const project = useProjectStore.getState().createProject({ name: "Alpha" })
    useProjectStore.getState().removeSessionFromProject(project.id, "missing-session")
    expect(dispatchSessionUnlinked).not.toHaveBeenCalled()
  })
})

describe("archive, knowledge file, and tag mutations", () => {
  it("archives and unarchives a project", () => {
    const project = useProjectStore.getState().createProject({ name: "Archive me" })

    useProjectStore.getState().archiveProject(project.id)
    expect(useProjectStore.getState().projects.find((p) => p.id === project.id)?.isArchived).toBe(
      true
    )

    useProjectStore.getState().unarchiveProject(project.id)
    expect(useProjectStore.getState().projects.find((p) => p.id === project.id)?.isArchived).toBe(
      false
    )
  })

  it("updates a knowledge file in place", () => {
    const project = useProjectStore.getState().createProject({ name: "Knowledge" })
    useProjectStore.getState().addKnowledgeFile(project.id, {
      name: "note",
      type: "text",
      content: "old",
      size: 3,
    } as never)
    const fileId = useProjectStore.getState().projects[0].knowledgeBase[0].id

    useProjectStore.getState().updateKnowledgeFile(project.id, fileId, "new content")

    const file = useProjectStore.getState().projects[0].knowledgeBase[0]
    expect(file.content).toBe("new content")
    expect(file.size).toBe("new content".length)
  })

  it("adds and removes tags without duplicating existing tags", () => {
    const project = useProjectStore.getState().createProject({ name: "Tags" })

    useProjectStore.getState().addTag(project.id, "alpha")
    useProjectStore.getState().addTag(project.id, "alpha")
    expect(useProjectStore.getState().projects[0].tags).toEqual(["alpha"])

    useProjectStore.getState().removeTag(project.id, "alpha")
    expect(useProjectStore.getState().projects[0].tags).toEqual([])
  })

  it("announces an in-place knowledge edit with the new file list", () => {
    const project = useProjectStore.getState().createProject({ name: "Knowledge" })
    useProjectStore.getState().addKnowledgeFile(project.id, {
      name: "note",
      type: "text",
      content: "old",
      size: 3,
    } as never)
    const fileId = useProjectStore.getState().projects[0].knowledgeBase[0].id
    dispatchProjectUpdate.mockClear()

    useProjectStore.getState().updateKnowledgeFile(project.id, fileId, "new")

    expect(dispatchProjectUpdate).toHaveBeenCalledTimes(1)
    const [row, updates] = dispatchProjectUpdate.mock.calls[0] as [
      { id: string },
      { knowledgeBase: Array<{ content: string }> },
    ]
    expect(row.id).toBe(project.id)
    expect(updates.knowledgeBase[0].content).toBe("new")
  })

  it("announces archive and tag changes to plugins, but not no-ops", () => {
    const project = useProjectStore.getState().createProject({ name: "Events" })
    dispatchProjectUpdate.mockClear()

    useProjectStore.getState().archiveProject(project.id)
    useProjectStore.getState().unarchiveProject(project.id)
    useProjectStore.getState().addTag(project.id, "alpha")
    useProjectStore.getState().addTag(project.id, "alpha")
    useProjectStore.getState().removeTag(project.id, "missing")
    useProjectStore.getState().removeTag(project.id, "alpha")
    useProjectStore.getState().archiveProject("unknown")

    expect(dispatchProjectUpdate.mock.calls.map(([, updates]) => updates)).toEqual([
      { isArchived: true },
      { isArchived: false },
      { tags: ["alpha"] },
      { tags: [] },
    ])
    expect(dispatchProjectUpdate.mock.calls[0][0]).toMatchObject({
      id: project.id,
      isArchived: true,
    })
  })

  it("preserves non-target projects across scoped mutations", () => {
    const untouched = useProjectStore.getState().createProject({ name: "Untouched" })
    const target = useProjectStore.getState().createProject({ name: "Target" })
    const expectUntouchedProjectToSurvive = (mutate: () => void) => {
      const before = useProjectStore.getState().projects.find((p) => p.id === untouched.id)
      mutate()
      const after = useProjectStore.getState().projects.find((p) => p.id === untouched.id)
      expect(after).toBe(before)
    }

    expectUntouchedProjectToSurvive(() => useProjectStore.getState().archiveProject(target.id))
    expectUntouchedProjectToSurvive(() => useProjectStore.getState().unarchiveProject(target.id))

    expectUntouchedProjectToSurvive(() =>
      useProjectStore.getState().addKnowledgeFile(target.id, {
        name: "first",
        type: "text",
        content: "one",
        size: 3,
      } as never)
    )
    useProjectStore.getState().addKnowledgeFile(target.id, {
      name: "second",
      type: "text",
      content: "two",
      size: 3,
    } as never)
    const [firstFile] = useProjectStore
      .getState()
      .projects.find((p) => p.id === target.id)!.knowledgeBase

    expectUntouchedProjectToSurvive(() =>
      useProjectStore.getState().updateKnowledgeFile(target.id, firstFile.id, "updated")
    )
    expectUntouchedProjectToSurvive(() =>
      useProjectStore.getState().removeKnowledgeFile(target.id, firstFile.id)
    )
    expectUntouchedProjectToSurvive(() =>
      useProjectStore.getState().addSessionToProject(target.id, "session-1")
    )
    expectUntouchedProjectToSurvive(() =>
      useProjectStore.getState().removeSessionFromProject(target.id, "session-1")
    )
    expectUntouchedProjectToSurvive(() => useProjectStore.getState().addTag(target.id, "alpha"))
    expectUntouchedProjectToSurvive(() => useProjectStore.getState().removeTag(target.id, "alpha"))

    expect(useProjectStore.getState().projects.find((p) => p.id === untouched.id)).toEqual(
      expect.objectContaining({ name: "Untouched", knowledgeBase: [], sessionIds: [] })
    )
  })

  it("removes tags from projects that do not yet have a tag list", () => {
    const project = useProjectStore.getState().createProject({ name: "No tags" })

    useProjectStore.getState().removeTag(project.id, "missing")

    expect(useProjectStore.getState().projects[0].tags).toEqual([])
  })
})

import { primaryRootOf, additionalDirsOf } from "@/lib/workspace/roots"

describe("project-store roots", () => {
  beforeEach(() => {
    clearActiveRuntimeTargetContext()
    useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
  })

  it("createProject seeds roots from rootDir + additionalDirs and syncs mirrors", () => {
    const p = useProjectStore
      .getState()
      .createProject({ name: "W", rootDir: "/a", additionalDirs: ["/b"] })
    expect(primaryRootOf(p)?.path).toBe("/a")
    expect(additionalDirsOf(p)).toEqual(["/b"])
    expect(p.rootDir).toBe("/a")
    expect(p.additionalDirs).toEqual(["/b"])
  })

  it("createProject with no dirs yields empty roots", () => {
    const p = useProjectStore.getState().createProject({ name: "W" })
    expect(p.roots).toEqual([])
    expect(p.rootDir).toBeUndefined()
  })

  it("createProject accepts an explicit roots array", () => {
    const p = useProjectStore.getState().createProject({
      name: "W",
      roots: [
        { id: "r1", path: "/x" },
        { id: "r2", path: "/y", isPrimary: true },
      ],
    })
    expect(primaryRootOf(p)?.path).toBe("/y")
    expect(p.rootDir).toBe("/y")
  })

  it("updateProject with roots recomputes the derived mirrors", () => {
    const p = useProjectStore.getState().createProject({ name: "W", rootDir: "/a" })
    useProjectStore.getState().updateProject(p.id, {
      roots: [
        { id: "r1", path: "/x", isPrimary: true },
        { id: "r2", path: "/y" },
      ],
    })
    const updated = useProjectStore.getState().projects.find((q) => q.id === p.id)!
    expect(updated.rootDir).toBe("/x")
    expect(updated.additionalDirs).toEqual(["/y"])
  })

  it("updateProject with legacy rootDir rebuilds roots", () => {
    const p = useProjectStore.getState().createProject({ name: "W" })
    useProjectStore.getState().updateProject(p.id, { rootDir: "/z" })
    const updated = useProjectStore.getState().projects.find((q) => q.id === p.id)!
    expect(primaryRootOf(updated)?.path).toBe("/z")
  })

  it("updateProject with legacy additionalDirs preserves the existing primary root", () => {
    const p = useProjectStore.getState().createProject({ name: "W", rootDir: "/root" })
    useProjectStore.getState().updateProject(p.id, { additionalDirs: ["/extra"] })
    const updated = useProjectStore.getState().projects.find((q) => q.id === p.id)!
    expect(primaryRootOf(updated)?.path).toBe("/root")
    expect(additionalDirsOf(updated)).toEqual(["/extra"])
  })
  describe("removing a workspace", () => {
    it("hands its contents to Default by default, destroying nothing", async () => {
      // Removing a workspace is not the same decision as destroying the
      // conversations that were in it.
      const project = projectFixture({ id: "p_gone" })
      useProjectStore.setState({ projects: [project], loaded: true })

      await useProjectStore.getState().deleteProject("p_gone")
      await Promise.resolve()

      expect(detachProjectContents).toHaveBeenCalledWith("p_gone", expect.any(Function))
      expect(deleteProjectCascade).not.toHaveBeenCalled()
    })

    it("retains the project, active pointer and deletion event on native cleanup failure", async () => {
      const project = projectFixture({ id: "p_retry" })
      useProjectStore.setState({ projects: [project], activeProjectId: project.id, loaded: true })
      const refusal = new Error("gateway task is active")
      deleteProjectCascade.mockRejectedValueOnce(refusal)
      await expect(
        useProjectStore.getState().deleteProject(project.id, "delete-data")
      ).rejects.toMatchObject({ cause: refusal })
      expect(useProjectStore.getState().projects.map((item) => item.id)).toEqual([project.id])
      expect(useProjectStore.getState().activeProjectId).toBe(project.id)
      expect(deleteProjectRow).not.toHaveBeenCalled()
      expect(dispatchProjectDelete).not.toHaveBeenCalled()
      await useProjectStore.getState().deleteProject(project.id, "delete-data")
      // The retried removal succeeds and the active pointer lands on Default.
      expect(useProjectStore.getState().projects.map((item) => item.id)).toEqual([
        "project-default",
      ])
      expect(deleteProjectRow).toHaveBeenCalledWith(
        project.id,
        expect.objectContaining({ id: project.id })
      )
    })

    it("does not remove a replacement workspace loaded during native cleanup", async () => {
      const project = projectFixture({ id: "p_scope" })
      useProjectStore.setState({ projects: [project], loaded: true })
      deleteProjectCascade.mockImplementationOnce(async (_id, _installs, _uninstall, settle) => {
        const replacement = { ...project, name: "Another account" }
        projectRows.set(project.id, replacement)
        useProjectStore.setState({ projects: [replacement] })
        await settle(["media"])
        return { residue: [] }
      })
      await expect(
        useProjectStore.getState().deleteProject(project.id, "delete-data")
      ).rejects.toMatchObject({
        cause: new Error("Workspace changed during deletion; retry deletion"),
      })
      const [replacement] = useProjectStore.getState().projects
      expect(replacement.name).toBe("Another account")
      // The other account's row carries no removal record of this one.
      expect(readRemovalMarker(replacement)).toBeUndefined()
      expect(deleteProjectRow).not.toHaveBeenCalled()
    })

    it("is not interrupted by the table re-emitting its own writes (W01)", async () => {
      const project = projectFixture({ id: "p_live" })
      useProjectStore.setState({ projects: [project], loaded: true })
      const emit = () =>
        useProjectStore
          .getState()
          .adoptPersistedProjects([...projectRows.values()].map((row) => ({ ...row })))
      detachProjectContents.mockImplementationOnce(async (_id, settle) => {
        emit()
        await settle()
        emit()
        return "project-default"
      })
      applyWorkspaceScheduleRebind.mockImplementationOnce(async () => {
        emit()
        return []
      })
      releaseProjectPortLeases.mockImplementationOnce(async () => emit())

      await useProjectStore.getState().deleteProject(project.id)

      expect(deleteProjectRow).toHaveBeenCalledWith(
        project.id,
        expect.objectContaining({ id: project.id })
      )
      expect(useProjectStore.getState().projects.some((p) => p.id === project.id)).toBe(false)
    })

    it("destroys the contents only when asked to", async () => {
      const project = projectFixture({ id: "p_gone" })
      useProjectStore.setState({ projects: [project], loaded: true })

      await useProjectStore.getState().deleteProject("p_gone", "delete-data")
      await Promise.resolve()

      expect(deleteProjectCascade).toHaveBeenCalledWith(
        "p_gone",
        [],
        expect.any(Function),
        expect.any(Function)
      )
      expect(mockLoadPort).not.toHaveBeenCalled()
      expect(detachProjectContents).not.toHaveBeenCalled()
    })

    it("refuses to remove Default, in either mode", async () => {
      const fallback = projectFixture()
      useProjectStore.setState({ projects: [fallback], activeProjectId: fallback.id, loaded: true })

      await expect(useProjectStore.getState().deleteProject(fallback.id)).rejects.toThrow(
        "Default workspace"
      )
      await expect(
        useProjectStore.getState().deleteProject(fallback.id, "delete-data")
      ).rejects.toThrow("Default workspace")

      expect(deleteProjectCascade).not.toHaveBeenCalled()
      expect(detachProjectContents).not.toHaveBeenCalled()
      expect(useProjectStore.getState().projects).toEqual([fallback])
    })

    it("refuses deletion when another process holds an active removal lease (F27 / X11)", async () => {
      const foreignLeased = projectFixture({
        id: "p_foreign_lease",
        metadata: metadataWithRemovalMarker(undefined, {
          mode: "detach",
          startedAt: Date.now() - 1_000,
          done: [],
          schedules: [],
          residue: [],
          lease: { ownerId: "other-brain", expiresAt: Date.now() + 60_000 },
        }),
      })
      useProjectStore.setState({ projects: [foreignLeased], loaded: true })
      getAllProjects.mockResolvedValueOnce([foreignLeased])

      await expect(
        useProjectStore.getState().deleteProject(foreignLeased.id, "detach")
      ).rejects.toBeInstanceOf(WorkspaceRemovalInProgressError)
      expect(detachProjectContents).not.toHaveBeenCalled()
      expect(deleteProjectCascade).not.toHaveBeenCalled()
      expect(deleteProjectRow).not.toHaveBeenCalled()
    })

    it("clears its own durable removal lease on failure even when the in-memory reference diverged (F27 / X11)", async () => {
      const project = projectFixture({ id: "p_diverge_lease" })
      useProjectStore.setState({ projects: [project], loaded: true })
      // Another window saves an edit while the contents are moving.
      detachProjectContents.mockImplementationOnce(async (_id, settle) => {
        const latest = projectRows.get(project.id)!
        projectRows.set(project.id, {
          ...latest,
          name: "Edited concurrently",
          updatedAt: new Date(+new Date(latest.updatedAt) + 5_000),
        })
        await settle()
        return "project-default"
      })

      await expect(
        useProjectStore.getState().deleteProject(project.id, "detach")
      ).rejects.toMatchObject({
        cause: new Error("Workspace changed during deletion; retry deletion"),
      })
      const latestPersisted = projectRows.get(project.id)
      expect(latestPersisted?.name).toBe("Edited concurrently")
      // The contents did not move, so nothing may claim they did.
      expect(readRemovalMarker(latestPersisted)).toMatchObject({
        done: [],
        failure: { stage: "contents" },
      })
      expect(hasActiveRemovalLease(latestPersisted)).toBe(false)
      const [inMemory] = useProjectStore.getState().projects
      expect(readRemovalMarker(inMemory)?.lease?.ownerId).not.toBe(currentRemovalLeaseOwnerId)
    })

    it("makes Default active when the active workspace is removed", async () => {
      const project = projectFixture({ id: "p_active" })
      const fallback = projectFixture()
      ensureDefaultProject.mockResolvedValueOnce(fallback)
      useProjectStore.setState({ projects: [project], activeProjectId: project.id, loaded: true })

      await useProjectStore.getState().deleteProject(project.id)

      const state = useProjectStore.getState()
      expect(state.activeProjectId).toBe(fallback.id)
      // The row the pointer now names is in the list the switcher renders.
      expect(state.projects).toEqual([fallback])
      expect(persistActiveProjectId).toHaveBeenCalledWith(fallback.id)
      expect(dispatchProjectSwitch).toHaveBeenCalledWith(fallback.id, project.id)
    })

    it("clears the pointer, and says so, when no persistence has loaded", async () => {
      // Without a loaded store there is no Default row to hand the pointer to.
      const project = projectFixture({ id: "p_mem" })
      useProjectStore.setState({ projects: [project], activeProjectId: project.id, loaded: false })

      await useProjectStore.getState().deleteProject(project.id)

      expect(useProjectStore.getState().activeProjectId).toBeNull()
      expect(ensureDefaultProject).not.toHaveBeenCalled()
      expect(applyWorkspaceScheduleRebind).not.toHaveBeenCalled()
      expect(dispatchProjectSwitch).toHaveBeenCalledWith(null, project.id)
    })

    it("leaves the active pointer alone when another workspace is removed", async () => {
      const fallback = projectFixture()
      const project = projectFixture({ id: "p_other" })
      useProjectStore.setState({
        projects: [fallback, project],
        activeProjectId: fallback.id,
        loaded: true,
      })

      await useProjectStore.getState().deleteProject(project.id)

      expect(useProjectStore.getState().activeProjectId).toBe(fallback.id)
      expect(persistActiveProjectId).not.toHaveBeenCalled()
      expect(dispatchProjectSwitch).not.toHaveBeenCalled()
    })

    it("sends schedules where the conversations went, or unbinds them with the data", async () => {
      useProjectStore.setState({
        projects: [projectFixture({ id: "p_a" }), projectFixture({ id: "p_b" })],
        loaded: true,
      })

      await useProjectStore.getState().deleteProject("p_a")
      await useProjectStore.getState().deleteProject("p_b", "delete-data")

      expect(planWorkspaceScheduleRebind.mock.calls).toEqual([
        ["p_a", "detach", []],
        ["p_b", "delete-data", []],
      ])
      expect(applyWorkspaceScheduleRebind.mock.calls).toEqual([
        [
          [],
          "p_a",
          "project-default",
          undefined,
          expect.objectContaining({ assertActive: expect.any(Function) }),
        ],
        [
          [],
          "p_b",
          null,
          undefined,
          expect.objectContaining({ assertActive: expect.any(Function) }),
        ],
      ])
    })

    it("keeps the workspace when its schedules cannot be rebound", async () => {
      const project = projectFixture({ id: "p_sched" })
      useProjectStore.setState({ projects: [project], activeProjectId: project.id, loaded: true })
      applyWorkspaceScheduleRebind.mockRejectedValueOnce(new Error("scheduler db closed"))

      await expect(useProjectStore.getState().deleteProject(project.id)).rejects.toMatchObject({
        cause: new Error("scheduler db closed"),
      })

      expect(deleteProjectRow).not.toHaveBeenCalled()
      expect(useProjectStore.getState().projects.map((item) => item.id)).toEqual([project.id])
      expect(useProjectStore.getState().activeProjectId).toBe(project.id)
    })
  })
})

it("invalidates derived source structure and embedding text on a knowledge edit", () => {
  const project = useProjectStore.getState().createProject({ name: "Knowledge lifecycle" })
  const structure = { version: 1 as const, contentHash: "old", textLength: 3, nodes: [], pages: [] }
  useProjectStore.getState().addKnowledgeFile(project.id, {
    name: "guide.pdf",
    type: "pdf",
    content: "old",
    size: 3,
    mimeType: "application/pdf",
    embeddableContent: "old projection",
    structure,
    pageCount: 3,
  })
  const fileId = useProjectStore.getState().projects.find((p) => p.id === project.id)!
    .knowledgeBase[0].id
  useProjectStore.getState().updateKnowledgeFile(project.id, fileId, "changed text")
  const updated = useProjectStore.getState().projects.find((p) => p.id === project.id)!
    .knowledgeBase[0]
  expect(updated.structure).toBeUndefined()
  expect(updated.embeddableContent).toBeUndefined()
  expect(updated.pageCount).toBeUndefined()
  expect(updated.mimeType).toBe("application/pdf")
  expect(updated.content).toBe("changed text")
})

it("preserves valid derived metadata when a knowledge edit leaves source text unchanged", () => {
  const project = useProjectStore.getState().createProject({ name: "Knowledge unchanged" })
  const structure = {
    version: 1 as const,
    contentHash: "original",
    textLength: 3,
    nodes: [],
    pages: [],
  }
  useProjectStore.getState().addKnowledgeFile(project.id, {
    name: "guide.md",
    type: "markdown",
    content: "old",
    size: 3,
    embeddableContent: "projection",
    structure,
  })
  const fileId = useProjectStore.getState().projects.find((p) => p.id === project.id)!
    .knowledgeBase[0].id
  useProjectStore.getState().updateKnowledgeFile(project.id, fileId, "old")
  const updated = useProjectStore.getState().projects.find((p) => p.id === project.id)!
    .knowledgeBase[0]
  expect(updated.structure).toEqual(structure)
  expect(updated.embeddableContent).toBe("projection")
})

describe("Host scoped project hydration", () => {
  it.each([true, false])(
    "does not act on stale rows before the next Host loads (same id present %s)",
    async (exists) => {
      setActiveRuntimeTargetContext("acct_local", "host-a")
      const first = projectFixture({ id: "visible-a", name: "First" })
      getAllProjects.mockResolvedValue([first])
      loadActiveProjectId.mockResolvedValue(first.id)
      await useProjectStore.getState().load()
      expect(useProjectStore.getState().projects).toEqual([first])
      setActiveRuntimeTargetContext("acct_local", "host-b")
      const second = projectFixture({ id: first.id, name: "Second" })
      if (exists) projectRows.set(second.id, second)
      const result = await useProjectStore
        .getState()
        .deleteProject(first.id, "delete-data")
        .catch((error: unknown) => error)
      expect(projectRows.get(first.id)).toEqual(exists ? second : undefined)
      expect(deleteProjectCascade).not.toHaveBeenCalled()
      expect(dispatchProjectDelete).not.toHaveBeenCalled()
      expect(result).toMatchObject({ code: "workspace_changed_during_removal" })
    }
  )

  it("does not delete a stale row when only the database partition changed", async () => {
    const { activateAccountDatabase, clearAccountDatabaseSelection } =
      jest.requireActual<typeof import("@/lib/db/schema")>("@/lib/db/schema")
    const first = projectFixture({ id: "cross-db" })
    getAllProjects.mockResolvedValue([first])
    loadActiveProjectId.mockResolvedValue(first.id)
    await useProjectStore.getState().load()
    activateAccountDatabase("new-removal-account")
    try {
      await expect(useProjectStore.getState().deleteProject(first.id)).rejects.toMatchObject({
        code: "workspace_changed_during_removal",
      })
      expect(projectRows.has(first.id)).toBe(false)
      expect(detachProjectContents).not.toHaveBeenCalled()
    } finally {
      clearAccountDatabaseSelection()
    }
  })

  it("does not finish a pre-hydration removal on another Host", async () => {
    setActiveRuntimeTargetContext("acct_local", "host-before")
    const row = useProjectStore.getState().createProject({ name: "pending" })
    releaseProjectPortLeases.mockImplementationOnce(async (_id, _namespace, _row, scope) => {
      setActiveRuntimeTargetContext("acct_local", "host-after")
      scope?.assertActive()
    })
    await expect(useProjectStore.getState().deleteProject(row.id)).rejects.toMatchObject({
      code: "workspace_changed_during_removal",
    })
    expect(releaseProjectPortLeases).toHaveBeenCalledTimes(1)
    expect(useProjectStore.getState().projects).toEqual([row])
    expect(dispatchProjectDelete).not.toHaveBeenCalled()
  })

  it("drops the previous Host selection while the new Host waits for a retry", async () => {
    setActiveRuntimeTargetContext("acct_local", "host-a")
    getAllProjects.mockResolvedValue([projectFixture({ id: "only-a" })])
    loadActiveProjectId.mockResolvedValue("only-a")
    await useProjectStore.getState().load()
    setActiveRuntimeTargetContext("acct_local", "host-b")
    getAllProjects
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce([projectFixture({ id: "only-b" })])
    loadActiveProjectId.mockResolvedValue("only-b")
    await useProjectStore.getState().load()
    expect(useProjectStore.getState()).toMatchObject({
      projects: [],
      activeProjectId: null,
      loadFailed: true,
    })
    await useProjectStore.getState().load()
    expect(useProjectStore.getState().activeProjectId).toBe("only-b")
    expect(persistActiveProjectId).not.toHaveBeenCalled()
  })

  it("replaces old Host projects while preserving a selection present on the new Host", async () => {
    setActiveRuntimeTargetContext("acct_local", "host-a")
    getAllProjects.mockResolvedValue([
      projectFixture({ id: "shared", name: "Host A" }),
      projectFixture({ id: "only-a" }),
    ])
    loadActiveProjectId.mockResolvedValue("shared")
    await useProjectStore.getState().load()
    setActiveRuntimeTargetContext("acct_local", "host-b")
    getAllProjects.mockResolvedValue([projectFixture({ id: "shared", name: "Host B" })])
    await useProjectStore.getState().load()
    expect(useProjectStore.getState().projects.map((row) => row.name)).toEqual(["Host B"])
    expect(useProjectStore.getState().activeProjectId).toBe("shared")
    expect(putProject).not.toHaveBeenCalled()
  })

  it("discards an old Host load resolving after new Host hydration", async () => {
    setActiveRuntimeTargetContext("acct_local", "host-a")
    let resolve!: (projects: Project[]) => void
    getAllProjects.mockReturnValueOnce(
      new Promise<Project[]>((done) => {
        resolve = done
      })
    )
    const oldLoad = useProjectStore.getState().load()
    setActiveRuntimeTargetContext("acct_local", "host-b")
    getAllProjects.mockResolvedValue([projectFixture({ id: "host-b" })])
    loadActiveProjectId.mockResolvedValue("host-b")
    await useProjectStore.getState().load()
    resolve([projectFixture({ id: "host-a" })])
    await oldLoad
    expect(useProjectStore.getState().activeProjectId).toBe("host-b")
    expect(useProjectStore.getState().projects.map((row) => row.id)).toEqual(["host-b"])
    expect(putProject).not.toHaveBeenCalled()
  })

  it("short-circuits no-op archive, unarchive, tag, session, and knowledge mutations without touching Dexie", () => {
    const project = projectFixture({
      id: "p-noop",
      isArchived: false,
      tags: ["alpha"],
      sessionIds: ["s-1"],
      knowledgeBase: [],
    })
    useProjectStore.setState({ projects: [project], loaded: true })
    putProject.mockClear()

    const before = useProjectStore.getState()
    useProjectStore.getState().unarchiveProject("p-noop")
    useProjectStore.getState().removeTag("p-noop", "missing-tag")
    useProjectStore.getState().removeSessionFromProject("p-noop", "missing-session")
    useProjectStore.getState().updateKnowledgeFile("p-noop", "missing-file", "x")
    useProjectStore.getState().removeKnowledgeFile("p-noop", "missing-file")
    expect(useProjectStore.getState()).toBe(before)
    expect(putProject).not.toHaveBeenCalled()

    useProjectStore.getState().archiveProject("p-noop")
    expect(putProject).toHaveBeenCalledTimes(1)
    const archivedState = useProjectStore.getState()
    useProjectStore.getState().archiveProject("p-noop")
    expect(useProjectStore.getState()).toBe(archivedState)
    expect(putProject).toHaveBeenCalledTimes(1)
  })
})
