const gitSnapshotMock = jest.fn()

jest.mock("@/lib/git/commands", () => ({
  gitSnapshot: (...a: unknown[]) => gitSnapshotMock(...a),
}))

import { gitErrorDetail, loadGitRepo, pollGitRepo, refreshGitStatus } from "./load"
import { useGitStore } from "@/stores/git/git-store"
import type { GitRepoSnapshot, GitStatus } from "@cognia/plugin-contract/types/git/index"

const repoState = { isRepo: true, rootDir: "/r", detachedHead: false, operationInProgress: null }

function status(branch: string): GitStatus {
  return {
    branch,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    changes: [],
    merge: [],
    isRebasing: false,
    isMerging: false,
  }
}

function snapshot(branch: string, rootDir = "/r"): GitRepoSnapshot {
  return {
    repoState: { ...repoState, rootDir },
    status: status(branch),
    branches: [{ name: branch }] as never,
    stashes: [{ index: 0 }] as never,
    conflicts: [{ path: "a.txt" }] as never,
    worktrees: [{ path: "/r/wt/a", branch: "a" }] as never,
    stackParents: [["b", "a"]],
  }
}

const NO_REPO: GitRepoSnapshot = {
  repoState: { ...repoState, isRepo: false, rootDir: null },
  status: null,
  branches: [],
  stashes: [],
  conflicts: [],
  worktrees: [],
  stackParents: [],
}

/** Answers each read only when told to, in the order they were started. */
function deferredReads() {
  const answers: Array<{
    resolve: (value: GitRepoSnapshot) => void
    reject: (error: unknown) => void
  }> = []
  gitSnapshotMock.mockImplementation(
    () =>
      new Promise<GitRepoSnapshot>((resolve, reject) => {
        answers.push({ resolve, reject })
      })
  )
  return answers
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => {
  gitSnapshotMock.mockReset()
  useGitStore.getState().reset()
  useGitStore.setState({ rootDir: "/r" })
})

describe("loadGitRepo", () => {
  it("clears state when rootDir is null", async () => {
    useGitStore.getState().applySnapshot(snapshot("stale"))
    await loadGitRepo(null)
    const state = useGitStore.getState()
    expect(state.status).toBeNull()
    expect(state.branches).toEqual([])
    expect(state.stashes).toEqual([])
    expect(state.conflicts).toEqual([])
    expect(gitSnapshotMock).not.toHaveBeenCalled()
  })

  it("writes every list of one read", async () => {
    gitSnapshotMock.mockResolvedValue(snapshot("main"))
    const load = loadGitRepo("/r")
    expect(useGitStore.getState().loadingStatus).toBe(true)
    await load
    const state = useGitStore.getState()
    expect(gitSnapshotMock).toHaveBeenCalledTimes(1)
    expect(state.repoState).toEqual(repoState)
    expect(state.status?.branch).toBe("main")
    expect(state.branches).toHaveLength(1)
    expect(state.stashes).toHaveLength(1)
    expect(state.conflicts).toHaveLength(1)
    expect(state.worktrees).toHaveLength(1)
    expect(state.stackParents).toEqual([["b", "a"]])
    expect(state.loadingStatus).toBe(false)
  })

  it("clears the lists when the directory is not a repository any more", async () => {
    useGitStore.getState().applySnapshot(snapshot("main"))
    gitSnapshotMock.mockResolvedValue(NO_REPO)
    await loadGitRepo("/r")
    const state = useGitStore.getState()
    expect(state.repoState?.isRepo).toBe(false)
    expect(state.status).toBeNull()
    expect(state.branches).toEqual([])
    expect(state.worktrees).toEqual([])
  })

  it.each([
    [new Error("boom"), "boom"],
    [{ kind: "commandFailed", detail: "typed detail" }, "typed detail"],
    ["offline", "offline"],
  ])("records why a read failed and stops loading (%#)", async (thrown, shown) => {
    gitSnapshotMock.mockRejectedValue(thrown)
    await expect(loadGitRepo("/r")).rejects.toBe(thrown)
    expect(useGitStore.getState().loadingStatus).toBe(false)
    expect(useGitStore.getState().loadError).toBe(shown)
  })

  it("rebinds a nested workspace path to the discovered repository root", async () => {
    useGitStore.getState().setRootDir("/r/packages/app")
    gitSnapshotMock.mockResolvedValue(snapshot("main"))
    await loadGitRepo("/r/packages/app")
    expect(useGitStore.getState().rootDir).toBe("/r")
    expect(useGitStore.getState().status?.branch).toBe("main")
    expect(useGitStore.getState().loadingStatus).toBe(false)
    expect(gitSnapshotMock).toHaveBeenCalledTimes(1)
    // What offers the folder still knows it is the open one, also after the
    // repository itself is read again.
    await loadGitRepo("/r")
    expect(useGitStore.getState().rootFolder).toBe("/r/packages/app")
  })

  it("does not write a repository that is no longer the bound one", async () => {
    const reads = deferredReads()
    const old = loadGitRepo("/r")
    useGitStore.getState().setRootDir("/new")
    const current = loadGitRepo("/new")
    reads[1].resolve(snapshot("new", "/new"))
    await current
    reads[0].resolve(snapshot("old"))
    await old
    expect(useGitStore.getState().repoState?.rootDir).toBe("/new")
    expect(useGitStore.getState().status?.branch).toBe("new")
  })

  it("ignores a request for another repository while one is loading", async () => {
    useGitStore.setState({ rootDir: "/new" })
    const reads = deferredReads()
    const load = loadGitRepo("/new")
    await refreshGitStatus("/old")
    await loadGitRepo("/old")
    expect(reads).toHaveLength(1)
    reads[0].resolve(snapshot("new", "/new"))
    await load
    expect(useGitStore.getState().loadingStatus).toBe(false)
    expect(useGitStore.getState().status?.branch).toBe("new")
  })
})

describe("pollGitRepo", () => {
  afterEach(() => jest.useRealTimers())

  it("loads a repository that takes longer to read than the poll interval", async () => {
    jest.useFakeTimers()
    gitSnapshotMock.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(snapshot("slow")), 6_000))
    )
    const load = loadGitRepo("/r")
    const timer = setInterval(() => void pollGitRepo("/r"), 5_000)
    await jest.advanceTimersByTimeAsync(6_500)
    await load
    expect(useGitStore.getState().status?.branch).toBe("slow")
    expect(useGitStore.getState().loadingStatus).toBe(false)
    await jest.advanceTimersByTimeAsync(24_500)
    clearInterval(timer)
    // One after the other: 31 seconds hold at most six reads of 6 seconds.
    expect(gitSnapshotMock.mock.calls.length).toBeLessThanOrEqual(6)
    expect(useGitStore.getState().loadingStatus).toBe(false)
    await jest.runOnlyPendingTimersAsync()
  })

  it("waits for the read already running instead of starting another", async () => {
    const reads = deferredReads()
    const first = pollGitRepo("/r")
    const second = pollGitRepo("/r")
    expect(reads).toHaveLength(1)
    reads[0].resolve(snapshot("main"))
    await Promise.all([first, second])
    expect(useGitStore.getState().status?.branch).toBe("main")
  })

  it("stops waiting for a read that never answers, and does not let it win later", async () => {
    jest.useFakeTimers()
    const reads = deferredReads()
    void pollGitRepo("/r")
    await jest.advanceTimersByTimeAsync(61_000)
    const next = pollGitRepo("/r")
    expect(reads).toHaveLength(2)
    reads[1].resolve(snapshot("new"))
    await next
    reads[0].resolve(snapshot("lost"))
    await settle()
    expect(useGitStore.getState().status?.branch).toBe("new")
  })
})

describe("refreshGitStatus", () => {
  it("reads again after the running read, once for everybody who asked", async () => {
    const reads = deferredReads()
    const poll = pollGitRepo("/r")
    // Two changes land while the first read is out; it may have missed both.
    const refreshes = Promise.all([refreshGitStatus("/r"), refreshGitStatus("/r")])
    reads[0].resolve(snapshot("before"))
    await poll
    expect(useGitStore.getState().status?.branch).toBe("before")
    await settle()
    expect(reads).toHaveLength(2)
    reads[1].resolve(snapshot("after"))
    await refreshes
    expect(useGitStore.getState().status?.branch).toBe("after")
  })

  it("still reads when the one before it failed", async () => {
    const reads = deferredReads()
    const poll = pollGitRepo("/r").catch(() => "failed")
    const refresh = refreshGitStatus("/r")
    reads[0].reject(new Error("offline"))
    expect(await poll).toBe("failed")
    await settle()
    reads[1].resolve(snapshot("main"))
    await refresh
    expect(useGitStore.getState().status?.branch).toBe("main")
    expect(useGitStore.getState().loadError).toBeNull()
  })

  it("keeps the last status when refreshing it fails", async () => {
    useGitStore.getState().applySnapshot(snapshot("main"))
    gitSnapshotMock.mockRejectedValue(new Error("offline"))
    await expect(refreshGitStatus("/r")).rejects.toThrow("offline")
    expect(useGitStore.getState().status?.branch).toBe("main")
    expect(useGitStore.getState().loadError).toBe("offline")
    expect(useGitStore.getState().loadingStatus).toBe(false)
  })

  it("no-ops on null path", async () => {
    await refreshGitStatus(null)
    expect(gitSnapshotMock).not.toHaveBeenCalled()
  })
})

describe("gitErrorDetail", () => {
  it("prefers the typed payload's detail", () => {
    expect(gitErrorDetail({ kind: "networkFailed", detail: "could not resolve host" })).toBe(
      "could not resolve host"
    )
  })

  it("falls back to the thrown message, then to the string form", () => {
    expect(gitErrorDetail(new Error("boom"))).toBe("boom")
    expect(gitErrorDetail("plain")).toBe("plain")
  })
})
