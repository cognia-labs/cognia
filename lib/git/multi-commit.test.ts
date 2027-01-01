const gitCommit = jest.fn()
jest.mock("@/lib/git/commands", () => ({
  gitCommit: (...args: unknown[]) => gitCommit(...args),
  runGitUserAction: (_command: string, run: () => unknown) => run(),
}))
const pushCommit = jest.fn()
jest.mock("@/lib/git/push-commit", () => ({
  pushCommit: (...args: unknown[]) => pushCommit(...args),
}))

import type { GitFileChange, GitStatus } from "@cognia/plugin-contract/types/git/index"
import { useGitStore } from "@/stores/git/git-store"
import {
  commitScopes,
  planCommit,
  runRepositoryCommit,
  type RepositoryCommitProgress,
} from "./multi-commit"

const change = (path: string, over: Partial<GitFileChange> = {}): GitFileChange => ({
  path,
  origPath: null,
  status: "modified",
  staged: false,
  group: "changes",
  ...over,
})

const status = (over: Partial<GitStatus> = {}): GitStatus => ({
  branch: "main",
  headOid: "head",
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [],
  changes: [],
  merge: [],
  isRebasing: false,
  isMerging: false,
  ...over,
})

const options = { message: "m", signoff: true, push: true }

describe("commitScopes", () => {
  it("offers what is staged first and everything after it, each file once", () => {
    const scopes = commitScopes(
      status({ staged: [change("a", { staged: true })], changes: [change("a"), change("b")] })
    )
    expect(scopes.map(({ scope, changes }) => [scope, changes.map((c) => c.path)])).toEqual([
      ["staged", ["a"]],
      ["all", ["a", "b"]],
    ])
  })

  it("offers the named lists, and what is in none of them before everything", () => {
    const scopes = commitScopes(status({ changes: [change("a"), change("b")] }), [
      { id: "l", name: "Login", paths: ["a"] },
      { id: "e", name: "Empty", paths: ["gone"] },
    ])
    expect(scopes.map(({ scope }) => scope)).toEqual(["unlisted", "all", "list:l"])
  })

  it("has nothing for a repository in conflict and only the whole for a merge", () => {
    expect(commitScopes(status({ merge: [change("x")], changes: [change("a")] }))).toEqual([])
    expect(
      commitScopes(status({ isMerging: true, staged: [change("a")], changes: [change("b")] })).map(
        ({ scope }) => scope
      )
    ).toEqual(["staged"])
  })
})

describe("runRepositoryCommit", () => {
  const all = () => {
    const now = status({ changes: [change("new", { origPath: "old", status: "renamed" })] })
    return planCommit("/r", now, commitScopes(now)[0], options)
  }

  beforeEach(() => {
    jest.resetAllMocks()
    useGitStore.setState({ running: [] })
    gitCommit.mockResolvedValue("sha")
    pushCommit.mockResolvedValue({ target: { remote: "origin", targetRef: "refs/heads/main" } })
  })

  it("commits what was shown and publishes that commit", async () => {
    const seen: RepositoryCommitProgress[] = []
    const result = await runRepositoryCommit(all(), (progress) => seen.push(progress))
    expect(gitCommit).toHaveBeenCalledWith(
      "/r",
      "m",
      false,
      true,
      { branch: "main", head: "head" },
      ["old", "new"]
    )
    expect(pushCommit).toHaveBeenCalledWith(
      "/r",
      expect.objectContaining({ branch: "main", source: "sha", setUpstream: true })
    )
    expect(seen.map(({ step, state }) => `${step} ${state}`)).toEqual([
      "commit running",
      "push running",
      "push done",
    ])
    expect(result).toMatchObject({ sha: "sha", pushed: { remote: "origin" } })
    expect(useGitStore.getState().running).toEqual([])
  })

  it("takes the index when that was chosen", async () => {
    const now = status({ upstream: "origin/main", staged: [change("a", { staged: true })] })
    const plan = planCommit("/r", now, commitScopes(now)[0], { ...options, push: false })
    const result = await runRepositoryCommit(plan, () => undefined)
    expect(gitCommit.mock.calls[0][5]).toBeUndefined()
    expect(pushCommit).not.toHaveBeenCalled()
    expect(result).toEqual({ step: "commit", state: "done", sha: "sha" })
  })

  it("only pushes when it runs again after a push that failed", async () => {
    pushCommit.mockRejectedValueOnce({ kind: "networkFailed", detail: "offline" })
    const first = await runRepositoryCommit(all(), () => undefined)
    expect(first).toMatchObject({
      step: "push",
      state: "failed",
      sha: "sha",
      error: { kind: "networkFailed" },
    })
    const second = await runRepositoryCommit(all(), () => undefined, first)
    expect(gitCommit).toHaveBeenCalledTimes(1)
    expect(second).toMatchObject({ step: "push", state: "done", sha: "sha" })
  })

  it("reports a refused commit and pushes nothing", async () => {
    gitCommit.mockRejectedValue(new Error("hook failed"))
    expect(await runRepositoryCommit(all(), () => undefined)).toEqual({
      step: "commit",
      state: "failed",
      error: { kind: "commandFailed", detail: "hook failed" },
    })
    expect(pushCommit).not.toHaveBeenCalled()
    expect(useGitStore.getState().running).toEqual([])
  })

  it("does not commit beside another commit in the same repository", async () => {
    useGitStore.getState().beginOp("commit", "/r")
    expect(await runRepositoryCommit(all(), () => undefined)).toMatchObject({
      state: "failed",
      error: { kind: "lockHeld" },
    })
    expect(gitCommit).not.toHaveBeenCalled()
  })

  it("commits without a branch and has nowhere to push to", async () => {
    const now = status({ branch: null, changes: [change("a")] })
    const plan = planCommit("/r", now, commitScopes(now)[0], options)
    expect(await runRepositoryCommit(plan, () => undefined)).toMatchObject({
      step: "commit",
      state: "done",
    })
    expect(pushCommit).not.toHaveBeenCalled()
  })
})
