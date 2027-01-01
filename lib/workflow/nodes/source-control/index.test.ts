import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

const gitStage = jest.fn().mockResolvedValue(undefined)
const gitCommit = jest.fn().mockResolvedValue("hash123")
const gitPush = jest.fn().mockResolvedValue({
  target: { remote: "fork", targetRef: "refs/heads/main", sourceOid: "c0ffee" },
  upToDate: false,
})
const gitStatus = jest.fn(async (..._args: unknown[]) => ({
  changes: [
    { path: "a.ts", origPath: null },
    { path: "new.ts", origPath: "old.ts" },
  ],
  merge: [],
}))
const gitCreateBranch = jest.fn().mockResolvedValue(undefined)
const gitCheckoutBranch = jest.fn().mockResolvedValue(undefined)
const gitBranches = jest.fn(async (..._args: unknown[]) => [] as unknown[])

jest.mock("@/lib/git/commands", () => ({
  hasGitBridge: () => true,
  gitStatus: (repo: string) => gitStatus(repo),
  gitBranches: (repo: string) => gitBranches(repo),
  gitStage: (repo: string, paths: string[]) => gitStage(repo, paths),
  gitCommit: (repo: string, msg: string, amend: boolean, signoff: boolean) =>
    gitCommit(repo, msg, amend, signoff),
  gitPush: (repo: string, opts: unknown) => gitPush(repo, opts),
  gitCreateBranch: (repo: string, name: string, checkout: boolean, from?: string) =>
    gitCreateBranch(repo, name, checkout, from),
  gitCheckoutBranch: (repo: string, name: string) => gitCheckoutBranch(repo, name),
}))

let mockProjects: Record<string, unknown> = {}
const projectsGet = jest.fn(async (id: string) => mockProjects[id])
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ projects: { get: (id: string) => projectsGet(id) } }),
}))

import "."
import { getExecutor } from "../registry"

function run(kind: string, params: Record<string, unknown>, projectId: string | null = "ws") {
  const reg = getExecutor(kind as never, 1)
  if (!reg) throw new Error(`no executor for ${kind}`)
  return reg.execute({
    params,
    ...(projectId ? { projectId } : {}),
  } as unknown as StepExecutionContext)
}

beforeEach(() => {
  jest.clearAllMocks()
  mockProjects = { ws: { roots: [{ path: "/repo", isPrimary: true }] } }
})

describe("action.git.* node executors", () => {
  it("stage: stages explicit paths against the bound repo", async () => {
    const r = await run("action.git.stage", { paths: ["a.ts", "b.ts"] })
    expect(gitStage).toHaveBeenCalledWith("/repo", ["a.ts", "b.ts"])
    expect(r.output).toMatchObject({ repoPath: "/repo", staged: ["a.ts", "b.ts"] })
  })

  it("stage: without paths stages each changed file and reports them", async () => {
    const r = await run("action.git.stage", {})
    expect(gitStage).toHaveBeenCalledWith("/repo", ["a.ts", "old.ts", "new.ts"])
    expect(r.output).toMatchObject({ staged: ["a.ts", "old.ts", "new.ts"] })
  })

  it("stage: an empty selection stages nothing", async () => {
    const r = await run("action.git.stage", { paths: [] })
    expect(gitStage).not.toHaveBeenCalled()
    expect(r.output).toMatchObject({ staged: [] })
  })

  it("commit: commits with the message and returns the hash", async () => {
    const r = await run("action.git.commit", { message: "feat: x", signoff: true })
    expect(gitCommit).toHaveBeenCalledWith("/repo", "feat: x", false, true)
    expect(r.output).toMatchObject({ hash: "hash123", message: "feat: x" })
  })

  it("commit: throws without a message", async () => {
    await expect(run("action.git.commit", {})).rejects.toThrow(/message/)
  })

  it("push: forwards remote/branch/setUpstream and reports where it went", async () => {
    const r = await run("action.git.push", { remote: "origin", branch: "main", setUpstream: true })
    expect(gitPush).toHaveBeenCalledWith("/repo", {
      remote: "origin",
      branch: "main",
      setUpstream: true,
    })
    expect(r.output).toEqual({
      repoPath: "/repo",
      pushed: true,
      upToDate: false,
      remote: "fork",
      ref: "refs/heads/main",
      commit: "c0ffee",
    })
  })

  it("branch: creates and checks out by default", async () => {
    const r = await run("action.git.branch", { name: "feature" })
    expect(gitCreateBranch).toHaveBeenCalledWith("/repo", "feature", true, undefined)
    expect(r.output).toMatchObject({ branch: "feature", checkedOut: true })
  })

  it("branch: switches to a branch that already exists", async () => {
    gitBranches.mockResolvedValueOnce([{ name: "existing", isRemote: false }])
    const r = await run("action.git.branch", { name: "existing" })
    expect(gitCheckoutBranch).toHaveBeenCalledWith("/repo", "existing")
    expect(gitCreateBranch).not.toHaveBeenCalled()
    expect(r.output).toMatchObject({ checkedOut: true, created: false })
  })

  it("branch: leaves an existing branch to git's refusal when it was only asked to create one", async () => {
    gitBranches.mockResolvedValueOnce([{ name: "existing", isRemote: false }])
    gitCreateBranch.mockRejectedValueOnce(new Error("a branch named 'existing' already exists"))
    await expect(run("action.git.branch", { name: "existing", checkout: false })).rejects.toThrow(
      "a branch named 'existing' already exists"
    )
    expect(gitCheckoutBranch).not.toHaveBeenCalled()
  })

  it("branch: keeps git's own error and stays put when creating fails", async () => {
    gitBranches.mockResolvedValueOnce([{ name: "feature", isRemote: true }])
    gitCreateBranch.mockRejectedValueOnce(new Error("invalid reference: nowhere"))
    await expect(run("action.git.branch", { name: "feature", from: "nowhere" })).rejects.toThrow(
      "invalid reference: nowhere"
    )
    expect(gitCheckoutBranch).not.toHaveBeenCalled()
  })

  it("branch: does not pass an old branch off as one created from a start point", async () => {
    gitBranches.mockResolvedValueOnce([{ name: "existing", isRemote: false }])
    await expect(run("action.git.branch", { name: "existing", from: "main" })).rejects.toThrow(
      /already exists, so it was not created from main/
    )
    expect(gitCheckoutBranch).not.toHaveBeenCalled()
  })

  it("uses an explicit repoPath over the bound root", async () => {
    await run("action.git.stage", { repoPath: "/other", paths: ["x"] })
    expect(gitStage).toHaveBeenCalledWith("/other", ["x"])
  })

  it("throws when no repo is bound and none is given", async () => {
    await expect(run("action.git.stage", {}, null)).rejects.toThrow(/no repository/)
  })
})
