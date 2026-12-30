import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

const listSkills = jest.fn()
jest.mock("@/lib/db/skills", () => ({
  listEnabledSkillsByIds: (...args: unknown[]) => listSkills(...args),
}))

const getAllProjectsMock = jest.fn()
const warnMock = jest.fn()
const restrictedMock = jest.fn(async (_path: string) => false)

jest.mock("@/lib/db/projects", () => ({
  getAllProjects: () => getAllProjectsMock(),
}))
jest.mock("@/lib/workspace/host-trust", () => ({
  getHostTrustStatus: async (path: string) => ({
    path,
    canonical: path,
    root: path,
    enforce: true,
    restricted: await restrictedMock(path),
  }),
}))
jest.mock("@cognia/logging", () => {
  const stub = {
    info: jest.fn(),
    warn: (...a: unknown[]) => warnMock(...a),
    error: jest.fn(),
    debug: jest.fn(),
  }
  return { loggers: { scheduler: stub } }
})

import {
  listAvailableTaskSkillIds,
  loadOwningWorkspace,
  missingOwningWorkspaceError,
  resolveScheduledWorkspaceTrust,
} from "./owning-workspace"

function makeProject(id: string): Project {
  return { id, name: id, rootPath: `/repos/${id}` } as unknown as Project
}

function rootedProject(id: string, path: string): Project {
  return {
    id,
    name: id,
    roots: [{ id: "r1", path, isPrimary: true }],
  } as unknown as Project
}

beforeEach(() => {
  getAllProjectsMock.mockReset()
  warnMock.mockReset()
  restrictedMock.mockReset().mockResolvedValue(false)
})

describe("loadOwningWorkspace", () => {
  it("resolves the workspace the run names", async () => {
    const owning = makeProject("proj-owning")
    getAllProjectsMock.mockResolvedValue([makeProject("proj-other"), owning])
    await expect(loadOwningWorkspace("proj-owning", { taskId: "t1" })).resolves.toEqual({
      project: owning,
      readFailed: false,
    })
  })

  it("does not read the workspaces when the run names none", async () => {
    const none = { project: null, readFailed: false }
    await expect(loadOwningWorkspace(null, { taskId: "t1" })).resolves.toEqual(none)
    await expect(loadOwningWorkspace(undefined, { taskId: "t1" })).resolves.toEqual(none)
    await expect(loadOwningWorkspace("", { taskId: "t1" })).resolves.toEqual(none)
    expect(getAllProjectsMock).not.toHaveBeenCalled()
  })

  it("reports a deleted workspace as missing, not as no workspace and not as any other (A10)", async () => {
    getAllProjectsMock.mockResolvedValue([makeProject("proj-other")])
    await expect(loadOwningWorkspace("proj-gone", { taskId: "t1" })).resolves.toEqual({
      project: null,
      readFailed: false,
      missing: true,
    })
    expect(warnMock).toHaveBeenCalledWith(
      expect.stringContaining("no longer exists"),
      expect.objectContaining({ taskId: "t1", projectId: "proj-gone" })
    )
    expect(missingOwningWorkspaceError("proj-gone")).toContain("proj-gone")
  })

  it("reports a failed read, and says why, instead of passing it off as no workspace", async () => {
    getAllProjectsMock.mockRejectedValue(new Error("db closed"))
    await expect(
      loadOwningWorkspace("proj-owning", { goalId: "g1", sessionId: "s1" })
    ).resolves.toEqual({ project: null, readFailed: true })
    expect(warnMock).toHaveBeenCalledWith(
      expect.stringContaining("owning workspace"),
      expect.objectContaining({
        goalId: "g1",
        sessionId: "s1",
        projectId: "proj-owning",
        err: "Error: db closed",
      })
    )
  })
})

describe("resolveScheduledWorkspaceTrust", () => {
  it("restricts an untrusted workspace and names its roots", async () => {
    restrictedMock.mockResolvedValue(true)
    const trust = await resolveScheduledWorkspaceTrust(
      { project: rootedProject("p", "/repo"), readFailed: false },
      { taskId: "t1" }
    )
    expect(trust).toEqual({ restricted: true, trustedRoots: [], untrustedRoots: ["/repo"] })
  })

  it("fails closed when the owning workspace could not be read", async () => {
    const trust = await resolveScheduledWorkspaceTrust(
      { project: null, readFailed: true },
      { taskId: "t1" }
    )
    expect(trust).toEqual({
      restricted: true,
      trustedRoots: [],
      untrustedRoots: [],
      unverified: true,
    })
    expect(restrictedMock).not.toHaveBeenCalled()
  })

  it("fails closed when the trust check itself throws", async () => {
    restrictedMock.mockRejectedValue(new Error("db closed"))
    const trust = await resolveScheduledWorkspaceTrust(
      { project: rootedProject("p", "/repo"), readFailed: false },
      { taskId: "t1" }
    )
    expect(trust).toEqual({
      restricted: true,
      trustedRoots: [],
      untrustedRoots: ["/repo"],
      unverified: true,
    })
  })

  it("leaves a run with no workspace ungated", async () => {
    await expect(
      resolveScheduledWorkspaceTrust({ project: null, readFailed: false }, {})
    ).resolves.toEqual({ restricted: false, trustedRoots: [], untrustedRoots: [] })
  })
})

describe("scheduled skill references", () => {
  it.each(["workspace", null])(
    "batches host reads and falls back to plugin skills in %s",
    async (projectId) => {
      listSkills.mockResolvedValueOnce([{ id: "host" }])
      const plugin = jest.fn((id: string) => (id === "plugin" ? { id } : undefined))
      const ids = ["host", "plugin", "missing"]
      const available = await listAvailableTaskSkillIds(ids, projectId, plugin)
      expect(available).toEqual(new Set(["host", "plugin"]))
      expect(listSkills).toHaveBeenCalledWith(
        ids,
        projectId ? { projectId } : { workspaceScoped: false },
        undefined
      )
      expect(plugin.mock.calls).toEqual([["plugin"], ["missing"]])
    }
  )
})
