import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

const enqueue = jest.fn(async (_input: unknown): Promise<unknown> => null)
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: (input: unknown) => enqueue(input),
}))

const store = {
  projects: [] as Project[],
  createProjectDurably: jest.fn(async (options: { name: string }) =>
    project({ id: "p-new", name: options.name })
  ),
  updateProjectDurably: jest.fn(
    async (id: string, updates: Partial<Project>) => ({ id, ...updates }) as Project
  ),
  deleteProject: jest.fn(async (_id: string, _mode: string) => ({ schedules: [] })),
}
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => store },
}))

import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import {
  createWorkspace,
  hostProjectChanges,
  isPairedWorkspaceClient,
  removeWorkspace,
  saveWorkspaceCapabilities,
  saveWorkspaceChanges,
  setWorkspaceArchived,
  WorkspaceHostManagedWriteError,
} from "./project-writes"

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: "p1",
    name: "Docs",
    description: "About",
    customInstructions: undefined,
    tags: ["a"],
    roots: [{ id: "r1", path: "/srv/docs", isPrimary: true }],
    knowledgeBase: [],
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    lastAccessedAt: new Date(0),
    ...overrides,
  }
}

beforeEach(() => {
  enqueue.mockReset().mockResolvedValue(null)
  store.projects = [project()]
  store.createProjectDurably.mockClear()
  store.updateProjectDurably.mockClear()
  store.deleteProject.mockClear()
  __resetRuntimeSnapshotForTesting()
  clearActiveRuntimeTargetContext()
})

describe("hostProjectChanges", () => {
  it("carries only what differs, clearing with null", () => {
    expect(
      hostProjectChanges(project(), {
        name: " Handbook ",
        description: undefined,
        customInstructions: undefined,
        tags: ["a"],
        roots: [{ id: "x", path: "/srv/docs", isPrimary: true }],
        defaultCharacterId: "agent-1",
      })
    ).toEqual({
      sendable: true,
      changes: { name: "Handbook", description: null, defaultCharacterId: "agent-1" },
    })
  })

  it("answers no change when the edit is the row as it is", () => {
    expect(hostProjectChanges(project(), { name: "Docs", tags: [" a "] })).toEqual({
      sendable: true,
      changes: null,
    })
  })

  it("is not sendable when the update names a field the wire does not carry", () => {
    expect(hostProjectChanges(project(), { name: "X", pinned: true })).toEqual({ sendable: false })
  })

  it("sends the whole folder list when it changes", () => {
    expect(
      hostProjectChanges(project(), {
        roots: [
          { id: "r1", path: "/srv/docs" },
          { id: "r2", path: "/srv/extra", label: "extra", isPrimary: true },
        ],
      })
    ).toEqual({
      sendable: true,
      changes: {
        roots: [{ path: "/srv/docs" }, { path: "/srv/extra", label: "extra", isPrimary: true }],
      },
    })
  })
})

describe("on a paired client (F13)", () => {
  beforeEach(() => {
    enqueue.mockResolvedValue({ id: "job-1" })
  })

  it("sends a rename to the Host and writes nothing here", async () => {
    await expect(saveWorkspaceChanges("p1", { name: "Handbook" })).resolves.toEqual({
      kind: "sent-to-host",
    })
    expect(enqueue).toHaveBeenCalledWith({
      action: { kind: "project.update", projectId: "p1", changes: { name: "Handbook" } },
    })
    expect(store.updateProjectDurably).not.toHaveBeenCalled()
  })

  it("sends nothing for an edit that changes nothing", async () => {
    await expect(saveWorkspaceChanges("p1", { name: "Docs" })).resolves.toMatchObject({
      kind: "written",
    })
    expect(enqueue).not.toHaveBeenCalled()
    expect(store.updateProjectDurably).not.toHaveBeenCalled()
  })

  it("sends archive, restore and removal", async () => {
    await expect(setWorkspaceArchived("p1", true)).resolves.toEqual({ kind: "sent-to-host" })
    await expect(removeWorkspace("p1", "delete-data")).resolves.toEqual({ kind: "sent-to-host" })
    expect(enqueue.mock.calls.map(([input]) => input)).toEqual([
      { action: { kind: "project.archive", projectId: "p1", archived: true } },
      { action: { kind: "project.remove", projectId: "p1", mode: "delete-data" } },
    ])
    expect(store.updateProjectDurably).not.toHaveBeenCalled()
    expect(store.deleteProject).not.toHaveBeenCalled()
  })

  it("lets a Host that does not offer the intent say so before anything is queued", async () => {
    enqueue.mockRejectedValueOnce(new Error("host_state_action_not_offered:project.archive"))
    await expect(setWorkspaceArchived("p1", true)).rejects.toThrow(/not_offered/)
    expect(store.updateProjectDurably).not.toHaveBeenCalled()
  })
})

describe("on its own Host", () => {
  it("writes here, as the manager always did", async () => {
    await expect(saveWorkspaceChanges("p1", { name: "Handbook" })).resolves.toEqual({
      kind: "written",
      project: expect.objectContaining({ name: "Handbook" }),
    })
    expect(store.updateProjectDurably).toHaveBeenCalledWith("p1", { name: "Handbook" })
    await setWorkspaceArchived("p1", false)
    expect(store.updateProjectDurably).toHaveBeenLastCalledWith("p1", { isArchived: false })
    await expect(removeWorkspace("p1", "detach")).resolves.toEqual({
      kind: "removed",
      summary: { schedules: [] },
    })
    expect(store.deleteProject).toHaveBeenCalledWith("p1", "detach", undefined)
    const confirmed = { installIds: ["confirmed-id"], schedules: [] }
    await removeWorkspace("p1", "delete-data", confirmed)
    expect(store.deleteProject).toHaveBeenCalledWith("p1", "delete-data", confirmed)
  })

  it("writes locally an update naming a field the wire does not carry", async () => {
    enqueue.mockResolvedValue({ id: "job-1" })
    await saveWorkspaceChanges("p1", { pinned: true })
    expect(enqueue).not.toHaveBeenCalled()
    expect(store.updateProjectDurably).toHaveBeenCalledWith("p1", { pinned: true })
  })

  it("refuses an unknown workspace", async () => {
    await expect(setWorkspaceArchived("gone", true)).rejects.toThrow(/not found/)
  })

  it("refuses host-only workspace creation and capability writes on a paired client (F13)", async () => {
    setRuntimeSnapshot({
      target: { id: "host-1", kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
    })
    try {
      expect(isPairedWorkspaceClient()).toBe(true)
      await expect(createWorkspace({ name: "Orphan" })).rejects.toBeInstanceOf(
        WorkspaceHostManagedWriteError
      )
      await expect(
        saveWorkspaceCapabilities("p1", { skill: { "sk-1": false } })
      ).rejects.toBeInstanceOf(WorkspaceHostManagedWriteError)
      await expect(saveWorkspaceChanges("p1", { name: "LocalFallback" })).rejects.toBeInstanceOf(
        WorkspaceHostManagedWriteError
      )
      await expect(saveWorkspaceChanges("p1", { pinned: true })).rejects.toBeInstanceOf(
        WorkspaceHostManagedWriteError
      )
      await expect(setWorkspaceArchived("p1", true)).rejects.toBeInstanceOf(
        WorkspaceHostManagedWriteError
      )
      await expect(removeWorkspace("p1", "detach")).rejects.toBeInstanceOf(
        WorkspaceHostManagedWriteError
      )
      expect(store.createProjectDurably).not.toHaveBeenCalled()
      expect(store.updateProjectDurably).not.toHaveBeenCalled()
      expect(store.deleteProject).not.toHaveBeenCalled()
    } finally {
      __resetRuntimeSnapshotForTesting()
    }
  })

  it("permits workspace creation and capability writes on an unlocked local desktop Host (F13)", async () => {
    setActiveRuntimeTargetContext("acct_local1", "local-host")
    setRuntimeSnapshot({
      target: { id: "local-host", kind: "standalone", platform: "web" },
      vaultState: "unlocked",
      connectionState: "online",
    })
    try {
      expect(isPairedWorkspaceClient()).toBe(false)
      await expect(createWorkspace({ name: "Local" })).resolves.toMatchObject({ name: "Local" })
      await expect(
        saveWorkspaceCapabilities("p1", { skill: { "sk-1": false } })
      ).resolves.toMatchObject({ id: "p1" })
      expect(store.createProjectDurably).toHaveBeenCalledWith({ name: "Local" })
      expect(store.updateProjectDurably).toHaveBeenCalledWith("p1", {
        capabilityOverlay: { skill: { "sk-1": false } },
      })
    } finally {
      clearActiveRuntimeTargetContext()
      __resetRuntimeSnapshotForTesting()
    }
  })
})
