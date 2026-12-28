import type { ProjectEnvironmentDefinition } from "@/lib/db/project-environments"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

const mockDb = { save: jest.fn(), remove: jest.fn(), mirror: jest.fn(), known: jest.fn() }
jest.mock("@/lib/db/project-environments", () => ({
  saveProjectEnvironment: (...args: unknown[]) => mockDb.save(...args),
  deleteProjectEnvironment: (...args: unknown[]) => mockDb.remove(...args),
  getProjectEnvironment: (...args: unknown[]) => mockDb.known(...args),
  mirrorEnvironmentWrite: (...args: unknown[]) => mockDb.mirror(...args),
}))
const mockCall = jest.fn()
jest.mock("@/lib/task-workspace/user-action", () => ({
  callWithChangeApproval: (...args: unknown[]) => mockCall(...args),
}))
const mockPlace = { driving: jest.fn(), paired: jest.fn(), host: jest.fn(), announce: jest.fn() }
jest.mock("@/lib/tauri/transport-routing", () => ({
  isRemoteHostActive: () => mockPlace.driving(),
}))
jest.mock("@/lib/workspace/project-writes", () => ({
  isPairedWorkspaceClient: () => mockPlace.paired(),
}))
jest.mock("@/lib/workspace/environment-source", () => ({
  drivenHostEnvironments: (...args: unknown[]) => mockPlace.host(...args),
  announceDrivenHostWrite: () => mockPlace.announce(),
}))

import { deleteEnvironment, saveEnvironment } from "./environment-writes"

const environment = { id: "env", projectId: "app", name: "Tools" } as ProjectEnvironmentDefinition
const save = { environment, baseRevision: 2 }
const remove = { projectId: "app", environmentId: "env", baseRevision: 2 }
const stored = (projectId: string) => ({ ...environment, projectId }) as ProjectEnvironment

beforeEach(() => {
  jest.resetAllMocks()
  mockPlace.driving.mockReturnValue(false)
  mockPlace.paired.mockReturnValue(false)
})

it("writes here on the Host itself", async () => {
  const result = { ok: true, environment: stored("app"), defaultEnvironmentId: "env" }
  mockDb.save.mockResolvedValue(result)
  mockDb.remove.mockResolvedValue(result)
  await expect(saveEnvironment(save)).resolves.toBe(result)
  await deleteEnvironment(remove)
  expect(mockDb.save).toHaveBeenCalledWith(save)
  expect(mockDb.remove).toHaveBeenCalledWith(remove)
  expect(mockCall).not.toHaveBeenCalled()
})

describe("a phone or a web page", () => {
  beforeEach(() => mockPlace.paired.mockReturnValue(true))

  it("sends the change to the Host and takes over its answer", async () => {
    const result = { ok: true, environment: stored("app"), defaultEnvironmentId: null }
    mockCall.mockResolvedValue(result)
    await expect(saveEnvironment(save)).resolves.toBe(result)
    expect(mockCall).toHaveBeenCalledWith("project_environment_save", save)
    expect(mockDb.save).not.toHaveBeenCalled()
    expect(mockDb.mirror).toHaveBeenCalledWith("app", "env", result)
  })

  it("does not ask the owner about an edit of a version it knows is no longer the last", async () => {
    const current = { ...stored("app"), revision: 3 }
    mockDb.known.mockResolvedValue(current)
    const stale = { ok: false, reason: "stale", current }
    await expect(saveEnvironment(save)).resolves.toEqual(stale)
    await expect(deleteEnvironment(remove)).resolves.toEqual(stale)
    expect(mockDb.known).toHaveBeenCalledWith("env")
    expect(mockCall).not.toHaveBeenCalled()

    mockDb.known.mockResolvedValue({ ...current, revision: 2 })
    mockCall.mockResolvedValue({ ok: true, environment: null, defaultEnvironmentId: null })
    await deleteEnvironment(remove)
    expect(mockCall).toHaveBeenCalledTimes(1)
  })

  it("changes nothing while the owner has not approved", async () => {
    mockCall.mockRejectedValue(new Error("consent"))
    await expect(deleteEnvironment(remove)).rejects.toThrow("consent")
    expect(mockDb.mirror).not.toHaveBeenCalled()
    expect(mockDb.remove).not.toHaveBeenCalled()
  })
})

describe("a desktop that drives another Host", () => {
  beforeEach(() => mockPlace.driving.mockReturnValue(true))

  it("sends the Host's id for the workspace, shows its own, and keeps no copy", async () => {
    mockPlace.host.mockResolvedValue({ hostProjectId: "theirs", environments: [] })
    mockCall.mockResolvedValue({
      ok: true,
      environment: stored("theirs"),
      defaultEnvironmentId: "env",
    })
    await expect(saveEnvironment(save)).resolves.toMatchObject({
      environment: { projectId: "app" },
    })
    expect(mockCall).toHaveBeenCalledWith("project_environment_save", {
      ...save,
      environment: { ...environment, projectId: "theirs" },
    })
    expect(mockPlace.announce).toHaveBeenCalledTimes(1)
    expect(mockDb.mirror).not.toHaveBeenCalled()
  })

  it("shows its own id also in what a newer save left there", async () => {
    mockPlace.host.mockResolvedValue({ hostProjectId: "theirs", environments: [] })
    mockCall.mockResolvedValueOnce({ ok: false, reason: "stale", current: stored("theirs") })
    await expect(saveEnvironment(save)).resolves.toEqual({
      ok: false,
      reason: "stale",
      current: stored("app"),
    })
    mockCall.mockResolvedValueOnce({ ok: false, reason: "stale", current: null })
    await expect(deleteEnvironment(remove)).resolves.toEqual({
      ok: false,
      reason: "stale",
      current: null,
    })
    expect(mockCall).toHaveBeenLastCalledWith("project_environment_delete", {
      ...remove,
      projectId: "theirs",
    })
  })

  it("does not ask that Host's owner about an outdated edit", async () => {
    const current = { ...stored("app"), revision: 3 }
    mockPlace.host.mockResolvedValue({ hostProjectId: "theirs", environments: [current] })
    await expect(saveEnvironment(save)).resolves.toEqual({ ok: false, reason: "stale", current })
    expect(mockCall).not.toHaveBeenCalled()
  })

  it("writes here while that Host does not have the workspace", async () => {
    mockPlace.host.mockResolvedValue(null)
    await saveEnvironment(save)
    expect(mockDb.save).toHaveBeenCalledWith(save)
    expect(mockCall).not.toHaveBeenCalled()
  })
})
