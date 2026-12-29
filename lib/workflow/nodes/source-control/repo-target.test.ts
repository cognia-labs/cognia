import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

let mockGit = true
jest.mock("@/lib/git/commands", () => ({ hasGitBridge: () => mockGit }))

let mockProjects: Record<string, unknown> = {}
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    projects: {
      get: async (id: string) => mockProjects[id],
    },
  }),
}))

import { boolParam, pathsParam, resolveRepo, strParam } from "./repo-target"

function ctx(params: Record<string, unknown>, projectId?: string): StepExecutionContext {
  return { params, ...(projectId ? { projectId } : {}) } as unknown as StepExecutionContext
}

beforeEach(() => {
  mockGit = true
  mockProjects = {}
})

describe("param readers", () => {
  it("strParam ignores non-strings and empties", () => {
    expect(strParam({ a: "x" }, "a")).toBe("x")
    expect(strParam({ a: "" }, "a")).toBeUndefined()
    expect(strParam({ a: 3 }, "a")).toBeUndefined()
    expect(strParam({}, "a")).toBeUndefined()
  })

  it("boolParam distinguishes false from absent", () => {
    expect(boolParam({ a: false }, "a")).toBe(false)
    expect(boolParam({}, "a")).toBeUndefined()
    expect(boolParam({ a: "true" }, "a")).toBeUndefined()
  })

  it("pathsParam defaults to the whole tree and drops junk", () => {
    expect(pathsParam({})).toEqual(["."])
    expect(pathsParam({ paths: [] })).toEqual(["."])
    expect(pathsParam({ paths: ["a.ts", "", 3, "b.ts"] })).toEqual(["a.ts", "b.ts"])
  })
})

describe("resolveRepo", () => {
  it("takes an explicit repoPath first", async () => {
    mockProjects.w1 = { roots: [{ path: "/workspace", isPrimary: true }] }
    expect(await resolveRepo(ctx({ repoPath: "/explicit" }, "w1"))).toBe("/explicit")
  })

  it("uses the folder of the run's workspace", async () => {
    mockProjects.w1 = { roots: [{ path: "/workspace", isPrimary: true }] }
    expect(await resolveRepo(ctx({}, "w1"))).toBe("/workspace")
  })

  it("lets a node override the run's workspace", async () => {
    mockProjects.w1 = { roots: [{ path: "/run-workspace", isPrimary: true }] }
    mockProjects.w2 = { roots: [{ path: "/node-workspace", isPrimary: true }] }
    expect(await resolveRepo(ctx({ projectId: "w2" }, "w1"))).toBe("/node-workspace")
  })

  it("commits in the run's own worktree, unless the node names a workspace", async () => {
    mockProjects.w1 = { roots: [{ path: "/run-workspace", isPrimary: true }] }
    mockProjects.w2 = { roots: [{ path: "/node-workspace", isPrimary: true }] }
    const inWorktree = (params: Record<string, unknown>) =>
      resolveRepo({
        ...ctx(params, "w1"),
        origin: { attended: true, workspaceRoot: "/worktrees/task" },
      })
    expect(await inWorktree({})).toBe("/worktrees/task")
    expect(await inWorktree({ projectId: "w2" })).toBe("/node-workspace")
  })

  it("fails on a workspace that is not here instead of picking another folder", async () => {
    // The run's own workspace exists, and is still not where the node pointed.
    mockProjects.w1 = { roots: [{ path: "/workspace", isPrimary: true }] }
    await expect(resolveRepo(ctx({ projectId: "deleted" }, "w1"))).rejects.toMatchObject({
      message: expect.stringMatching(/deleted is not on this Host/),
      retryable: false,
    })
    await expect(resolveRepo(ctx({}, "deleted"))).rejects.toThrow(/not on this Host/)
  })

  it.each([[[]], [[{ path: "   ", isPrimary: true }]]])(
    "names the workspace when it has no folder (%j)",
    async (roots) => {
      mockProjects.w1 = { roots }
      await expect(resolveRepo(ctx({}, "w1"))).rejects.toThrow(/workspace w1 has no folder/)
    }
  )

  it("says what to set when the run has no workspace", async () => {
    await expect(resolveRepo(ctx({}))).rejects.toThrow(/Set repoPath, or run in a workspace/)
  })

  it("fails where git is not available, whose commands would answer as if they had run", async () => {
    mockGit = false
    await expect(resolveRepo(ctx({ repoPath: "/explicit" }))).rejects.toMatchObject({
      message: expect.stringMatching(/git is not available/),
      retryable: false,
    })
  })
})
