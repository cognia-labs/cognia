/** @jest-environment node */

const mockProjects = jest.fn()
const mockCall = jest.fn()
jest.mock("@/lib/db/projects", () => ({ getAllProjects: () => mockProjects() }))
jest.mock("@/lib/task-workspace/origin", () => ({
  taskWorkspaceHostTransport: () => ({ call: (...args: unknown[]) => mockCall(...args) }),
}))

import { readNewCommits } from "./new-commits"

/** A repository as `git_log` shows it: the branch, and what each commit reaches. */
function repository(branch: string[], reachable: Record<string, string[]> = {}) {
  mockCall.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    expect(command).toBe("git_log")
    expect(args.repoPath).toBe("/work/app")
    const from = args.startRef as string | undefined
    const commits = from ? reachable[from] : branch
    if (!commits) throw { kind: "invalidArgument", detail: `cannot resolve ${from}` }
    return commits.slice(0, args.maxCount as number).map((hash) => ({ hash }))
  })
}

beforeEach(() => {
  mockCall.mockReset()
  mockProjects.mockReset()
  mockProjects.mockResolvedValue([
    { id: "ws", roots: [{ path: "/lib" }, { path: "/work/app", isPrimary: true }] },
    { id: "bare", roots: [] },
  ])
})

describe("readNewCommits", () => {
  it("runs the first time, when there is nothing to compare", async () => {
    repository(["c2", "c1"])
    await expect(readNewCommits("ws", undefined)).resolves.toEqual({ head: "c2", fresh: true })
  })

  it("sees that the branch stands where it stood", async () => {
    repository(["c2", "c1"])
    await expect(readNewCommits("ws", "c2")).resolves.toEqual({ head: "c2", fresh: false })
    expect(mockCall).toHaveBeenCalledTimes(1)
  })

  it("sees a commit made since", async () => {
    repository(["c3", "c2", "c1"], { c2: ["c2", "c1"] })
    await expect(readNewCommits("ws", "c2")).resolves.toEqual({ head: "c3", fresh: true })
  })

  it("does not take a branch that went back for new work", async () => {
    repository(["c1"], { c2: ["c2", "c1"] })
    await expect(readNewCommits("ws", "c2")).resolves.toEqual({ head: "c1", fresh: false })
  })

  it("starts over when the commit it knew is gone, as after a rebase", async () => {
    repository(["d1"])
    await expect(readNewCommits("ws", "c2")).resolves.toEqual({ head: "d1", fresh: true })
  })

  it("has nothing to run for on a branch without commits", async () => {
    repository([])
    await expect(readNewCommits("ws", undefined)).resolves.toEqual({ fresh: false })
  })

  it("fails, rather than answering, when it cannot read the repository", async () => {
    mockCall.mockRejectedValue(new Error("not a repository"))
    await expect(readNewCommits("ws", "c2")).rejects.toThrow("not a repository")
    await expect(readNewCommits("gone", "c2")).rejects.toThrow("not on this device")
    await expect(readNewCommits("bare", "c2")).rejects.toThrow("no folder")
  })
})
