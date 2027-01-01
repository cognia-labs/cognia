/**
 * @jest-environment jsdom
 *
 * What a plugin's project calls really do: over the real project store, the real
 * write commands and a real database, with only the Host's queue stood in for.
 */

import "fake-indexeddb/auto"

import { DEFAULT_PROJECT_ID } from "@/lib/db/project-defaults"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import { useProjectStore } from "@/stores/project/project-store"
import { initializePluginPermissions } from "./permission-api"
import { createProjectAPI } from "./project-api"

const mockEnqueue = jest.fn(async (_input: unknown): Promise<unknown> => null)
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: (input: unknown) => mockEnqueue(input),
}))
const mockRunning = jest.fn((_sessionId: string) => false)
jest.mock("@/lib/execution/broker", () => ({
  getExecutionBroker: () => ({ hasActiveSession: (id: string) => mockRunning(id) }),
}))

setupDbTestFixture()

const api = createProjectAPI("writer")
const row = (id: string) => getDb().projects.get(id)

beforeAll(() => {
  initializePluginPermissions("writer", [
    "project:read",
    "project:write",
    "project:delete",
    "session:write",
  ])
  initializePluginPermissions("no-sessions", ["project:read", "project:write"])
})

beforeEach(async () => {
  mockEnqueue.mockReset().mockResolvedValue(null)
  mockRunning.mockReset().mockReturnValue(false)
  useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
  await useProjectStore.getState().load()
})
afterEach(() => {
  __resetRuntimeSnapshotForTesting()
  clearActiveRuntimeTargetContext()
  jest.restoreAllMocks()
})

async function conversation(id: string, projectId: string, extra: object = {}) {
  await getDb().sessions.put({
    id,
    projectId,
    title: id,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  } as never)
  await getDb().messages.put({ id: `m-${id}`, sessionId: id, projectId, createdAt: 1 } as never)
}

describe("writes resolve once they are saved (X03)", () => {
  it("creates, updates and tags a project in the database", async () => {
    const project = await api.createProject({ name: "Docs" })
    expect(await row(project.id)).toMatchObject({ name: "Docs" })
    await expect(api.updateProject(project.id, { name: "Handbook" })).resolves.toEqual({
      status: "done",
    })
    await api.addTag(project.id, "a")
    await api.addTag(project.id, "a")
    await api.addTag(project.id, "b")
    await Promise.all([api.addTag(project.id, "c"), api.addTag(project.id, "d")])
    expect((await row(project.id))?.tags).toEqual(["a", "b", "c", "d"])
    await Promise.all([api.removeTag(project.id, "c"), api.removeTag(project.id, "d")])
    await api.removeTag(project.id, "a")
    expect(await row(project.id)).toMatchObject({ name: "Handbook", tags: ["b"] })
  })

  it("rejects a change that was not saved, and one to a project that is not there", async () => {
    const project = await api.createProject({ name: "Docs" })
    jest.spyOn(getDb().projects, "put").mockRejectedValue(new Error("disk full"))
    await expect(api.updateProject(project.id, { name: "Lost" })).rejects.toThrow("disk full")
    expect((await api.getProject(project.id))?.name).toBe("Docs")
    await expect(api.updateProject("gone", { name: "x" })).rejects.toThrow("not found")
    await expect(api.deleteProject("gone")).rejects.toThrow("not found")
  })

  it("rejects a switch that did not happen", async () => {
    const project = await api.createProject({ name: "Docs" })
    await api.archiveProject(project.id)
    await expect(api.setActiveProject(project.id)).rejects.toThrow("archived")
    await expect(api.setActiveProject("gone")).rejects.toThrow("not found")
    expect(api.getCurrentProjectId()).not.toBe(project.id)
  })

  it("says what a removal that stopped part way is, and finishes it when called again", async () => {
    const project = await api.createProject({ name: "Docs" })
    const remove = jest.spyOn(getDb().projects, "delete").mockRejectedValue(new Error("disk full"))
    await expect(api.deleteProject(project.id)).rejects.toMatchObject({
      code: "workspace_removal_incomplete",
    })
    expect(await row(project.id)).toBeDefined()
    remove.mockRestore()
    await expect(api.deleteProject(project.id)).resolves.toEqual({ status: "done" })
    expect(await row(project.id)).toBeUndefined()
  })
})

describe("Default (X01)", () => {
  it("is refused the archive, and the rest of the same update", async () => {
    for (const attempt of [
      () => api.archiveProject(DEFAULT_PROJECT_ID),
      () => api.updateProject(DEFAULT_PROJECT_ID, { name: "Mine", isArchived: true }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: "workspace_default" })
    }
    expect(await row(DEFAULT_PROJECT_ID)).toMatchObject({ name: "Default", isArchived: false })
    await expect(api.setActiveProject(DEFAULT_PROJECT_ID)).resolves.toBeUndefined()
  })
})

describe("sessions of a project are the ones that belong to it (X02)", () => {
  it("links by moving the conversation, and follows it when the project is deleted", async () => {
    const project = await api.createProject({ name: "Docs" })
    await conversation("s1", DEFAULT_PROJECT_ID)
    await expect(api.linkSession(project.id, "s1")).resolves.toEqual({ status: "done" })
    await expect(api.linkSession(project.id, "s1")).resolves.toEqual({ status: "done" })
    expect(await getDb().sessions.get("s1")).toMatchObject({
      projectId: project.id,
      executionContext: expect.objectContaining({ projectId: project.id }),
    })
    expect(await getDb().messages.get("m-s1")).toMatchObject({ projectId: project.id })
    expect(await api.getProjectSessions(project.id)).toEqual(["s1"])
    expect(await api.getProjectSessions(DEFAULT_PROJECT_ID)).toEqual([])

    await api.deleteProject(project.id)
    expect(await api.getProjectSessions(DEFAULT_PROJECT_ID)).toEqual(["s1"])
  })

  it("unlinks to Default, and only from the project it is in", async () => {
    const project = await api.createProject({ name: "Docs" })
    const other = await api.createProject({ name: "Other" })
    await conversation("s1", project.id)
    await api.unlinkSession(other.id, "s1")
    expect(await api.getProjectSessions(project.id)).toEqual(["s1"])
    await expect(api.unlinkSession(project.id, "s1")).resolves.toEqual({ status: "done" })
    expect(await api.getProjectSessions(DEFAULT_PROJECT_ID)).toEqual(["s1"])
    await expect(api.unlinkSession(DEFAULT_PROJECT_ID, "s1")).rejects.toThrow("Default")
  })

  it("rejects with why a conversation stays", async () => {
    const project = await api.createProject({ name: "Docs" })
    await conversation("busy", DEFAULT_PROJECT_ID)
    await conversation("old", DEFAULT_PROJECT_ID, { archivedAt: 1 })
    mockRunning.mockImplementation((id) => id === "busy")
    await expect(api.linkSession(project.id, "busy")).rejects.toMatchObject({
      code: "session-running",
    })
    await expect(api.linkSession(project.id, "old")).rejects.toMatchObject({
      code: "session-archived",
    })
    await expect(api.linkSession("gone", "old")).rejects.toMatchObject({
      code: "unknown-workspace",
    })
    expect(await api.getProjectSessions(project.id)).toEqual([])
  })

  it("needs the permission to change sessions", async () => {
    const project = await api.createProject({ name: "Docs" })
    await conversation("s1", DEFAULT_PROJECT_ID)
    const limited = createProjectAPI("no-sessions")
    await expect(limited.linkSession(project.id, "s1")).rejects.toThrow("session:write")
    expect(await api.getProjectSessions(project.id)).toEqual([])
  })
})

describe("on a device paired to a Host (X03)", () => {
  it("sends each change there, says so, and writes nothing here", async () => {
    const project = await api.createProject({ name: "Docs" })
    await conversation("s1", DEFAULT_PROJECT_ID)
    setActiveRuntimeTargetContext("acct_local", "host-1")
    setRuntimeSnapshot({
      target: { id: "host-1", kind: "companion", platform: "web", hostKind: "desktop" },
    } as never)
    mockEnqueue.mockResolvedValue({ id: "job" })
    const sent = { status: "sent-to-host" }
    await expect(api.updateProject(project.id, { name: "Sent" })).resolves.toEqual(sent)
    await expect(api.addTag(project.id, "a")).resolves.toEqual(sent)
    await expect(api.archiveProject(project.id)).resolves.toEqual(sent)
    await expect(api.linkSession(project.id, "s1")).resolves.toEqual(sent)
    await expect(api.deleteProject(project.id)).resolves.toEqual(sent)
    expect(mockEnqueue).toHaveBeenCalledTimes(5)
    await expect(api.createProject({ name: "Local" })).rejects.toThrow("managed on the Host")
    await expect(api.addKnowledgeFile(project.id, { name: "a.md", content: "x" })).rejects.toThrow(
      "managed on the Host"
    )
    expect(await row(project.id)).toMatchObject({ name: "Docs", isArchived: false })
    expect(await getDb().sessions.get("s1")).toMatchObject({ projectId: DEFAULT_PROJECT_ID })
  })
})
