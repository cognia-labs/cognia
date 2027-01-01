/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import { addList, removeList } from "@/lib/git/change-lists"
import {
  GIT_BOUNDS,
  diffEditKey,
  useGitBranchInfo,
  useGitBusy,
  useGitConflicts,
  useGitOp,
  useGitRootDir,
  useGitStatus,
  useGitStore,
} from "./git-store"
import type {
  GitConflict,
  GitDiff,
  GitStatus,
  GitWorktree,
} from "@cognia/plugin-contract/types/git/index"

function mkDiff(path: string): GitDiff {
  return { path, oldContent: "", newContent: "", hunks: [], isBinary: false }
}

const sampleStatus: GitStatus = {
  branch: "main",
  upstream: "origin/main",
  ahead: 1,
  behind: 2,
  staged: [],
  changes: [],
  merge: [],
  isRebasing: false,
  isMerging: false,
}

beforeEach(() => {
  act(() => {
    useGitStore.setState({ rootDir: "__sentinel__" })
    useGitStore.getState().setRootDir(null) // forces a transient-state clear
    useGitStore.getState().reset()
    useGitStore.setState({ diffCache: {}, diffCacheOrder: [], commitDraft: {} })
  })
})

function worktree(path: string, branch: string | null, locked = false): GitWorktree {
  return {
    path,
    branch,
    head: "a1b2c3d",
    locked,
    lockReason: locked ? "cognia:workspace-a" : null,
    prunable: false,
    pruneReason: null,
    isMain: false,
  }
}

describe("git-store", () => {
  it("keeps unsaved diff edits per repository and file, in memory only", () => {
    const key = diffEditKey("/r", "a.ts")
    expect(key).toBe("/r\u0000a.ts")
    useGitStore.getState().setDiffEdit(key, { content: "mine", base: "disk" })
    useGitStore.getState().setDiffEdit(diffEditKey("/other", "a.ts"), { content: "x", base: "y" })
    expect(useGitStore.getState().diffEdits[key]).toEqual({ content: "mine", base: "disk" })
    const before = useGitStore.getState()
    useGitStore.getState().setDiffEdit(diffEditKey("/r", "missing.ts"), null)
    // Clearing what is not there changes nothing.
    expect(useGitStore.getState()).toBe(before)
    useGitStore.getState().setDiffEdit(key, null)
    expect(useGitStore.getState().diffEdits[key]).toBeUndefined()
    expect(Object.keys(useGitStore.getState().diffEdits)).toHaveLength(1)
    useGitStore.setState({ diffEdits: {} })
  })

  it("setRootDir clears transient state when path changes", () => {
    act(() => {
      useGitStore.getState().setStatus(sampleStatus)
      useGitStore.getState().setRootDir("/repo")
    })
    expect(useGitStore.getState().rootDir).toBe("/repo")
    expect(useGitStore.getState().status).toBeNull()
  })

  /**
   * A worktree list held across a repo switch would place the NEXT
   * repository's branches in the PREVIOUS one's directories, so the panel
   * would offer "open worktree" against a path that has nothing to do with
   * the branch on the row.
   */
  it("setRootDir clears the worktree and stack slices with the branches", () => {
    act(() => {
      useGitStore.getState().setWorktrees([worktree("/repo/wt/a", "a")])
      useGitStore.getState().setStackParents([["b", "a"]])
      useGitStore.getState().setRootDir("/other")
    })
    expect(useGitStore.getState().worktrees).toEqual([])
    expect(useGitStore.getState().stackParents).toEqual([])
  })

  it("reset clears the worktree and stack slices", () => {
    act(() => {
      useGitStore.getState().setWorktrees([worktree("/repo/wt/a", "a")])
      useGitStore.getState().setStackParents([["b", "a"]])
      useGitStore.getState().reset()
    })
    expect(useGitStore.getState().worktrees).toEqual([])
    expect(useGitStore.getState().stackParents).toEqual([])
  })

  /**
   * The fs watcher republishes on every relevant write, and worktrees change
   * orders of magnitude less often than status. Without the guard each tick
   * would hand consumers a fresh array identity and re-run every `useMemo`
   * keyed on it.
   */
  it("setWorktrees keeps array identity when nothing the UI reads moved", () => {
    act(() => useGitStore.getState().setWorktrees([worktree("/repo/wt/a", "a")]))
    const first = useGitStore.getState().worktrees
    act(() => useGitStore.getState().setWorktrees([worktree("/repo/wt/a", "a")]))
    expect(useGitStore.getState().worktrees).toBe(first)
  })

  it("setWorktrees publishes when a lock or branch actually changes", () => {
    act(() => useGitStore.getState().setWorktrees([worktree("/repo/wt/a", "a")]))
    const first = useGitStore.getState().worktrees
    act(() => useGitStore.getState().setWorktrees([worktree("/repo/wt/a", "a", true)]))
    expect(useGitStore.getState().worktrees).not.toBe(first)
    expect(useGitStore.getState().worktrees[0]?.locked).toBe(true)
  })

  it("setRootDir keeps the folder a repository was found from", () => {
    const { setRootDir } = useGitStore.getState()
    act(() => setRootDir("/mono/apps/web"))
    expect(useGitStore.getState().rootFolder).toBe("/mono/apps/web")
    act(() => setRootDir("/mono", "/mono/apps/web"))
    act(() => useGitStore.getState().setLoadError("kept"))
    // Another folder of the same repository: nothing was switched.
    act(() => setRootDir("/mono", "/mono/apps/api"))
    expect(useGitStore.getState()).toMatchObject({
      rootDir: "/mono",
      rootFolder: "/mono/apps/api",
      loadError: "kept",
    })
    act(() => setRootDir(null))
    expect(useGitStore.getState().rootFolder).toBeNull()
  })

  it("setRootDir is a no-op when unchanged", () => {
    act(() => useGitStore.getState().setRootDir("/repo"))
    act(() => {
      useGitStore.getState().setStatus(sampleStatus)
      useGitStore.getState().setRootDir("/repo") // same → must NOT clear status
    })
    expect(useGitStore.getState().status).toEqual(sampleStatus)
  })

  it("LRU-evicts the oldest diff past the cap", () => {
    act(() => {
      for (let i = 0; i < GIT_BOUNDS.diffCacheMax + 5; i++) {
        useGitStore.getState().cacheDiff(`k${i}`, mkDiff(`f${i}`))
      }
    })
    const { diffCache, diffCacheOrder } = useGitStore.getState()
    expect(diffCacheOrder.length).toBe(GIT_BOUNDS.diffCacheMax)
    expect(diffCache.k0).toBeUndefined()
    expect(diffCache[`k${GIT_BOUNDS.diffCacheMax + 4}`]).toBeDefined()
  })

  it("re-caching a key moves it to most-recent (no eviction)", () => {
    act(() => {
      useGitStore.getState().cacheDiff("a", mkDiff("a"))
      useGitStore.getState().cacheDiff("b", mkDiff("b"))
      useGitStore.getState().cacheDiff("a", mkDiff("a2"))
    })
    expect(useGitStore.getState().diffCacheOrder).toEqual(["b", "a"])
    expect(useGitStore.getState().getCachedDiff("a")?.newContent).toBe("")
  })

  it("invalidateDiff removes a cached entry", () => {
    act(() => {
      useGitStore.getState().cacheDiff("a", mkDiff("a"))
      useGitStore.getState().invalidateDiff("a")
    })
    expect(useGitStore.getState().getCachedDiff("a")).toBeUndefined()
  })

  it("setStatus drops working and staged diffs but keeps commit diffs", () => {
    act(() => {
      useGitStore.getState().cacheDiff("w:a.ts", mkDiff("a.ts"))
      useGitStore.getState().cacheDiff("s:a.ts", mkDiff("a.ts"))
      useGitStore.getState().cacheDiff("c:abc:a.ts", mkDiff("a.ts"))
      useGitStore.getState().setStatus(sampleStatus)
    })
    const { diffCache, diffCacheOrder } = useGitStore.getState()
    expect(Object.keys(diffCache)).toEqual(["c:abc:a.ts"])
    expect(diffCacheOrder).toEqual(["c:abc:a.ts"])
  })

  it("setStatus keeps the cache identity when there is nothing to drop", () => {
    act(() => useGitStore.getState().cacheDiff("c:abc:a.ts", mkDiff("a.ts")))
    const before = useGitStore.getState().diffCache
    act(() => useGitStore.getState().setStatus(sampleStatus))
    expect(useGitStore.getState().diffCache).toBe(before)
  })

  it("invalidateDiff on a missing key is a no-op", () => {
    act(() => useGitStore.getState().cacheDiff("a", mkDiff("a")))
    act(() => useGitStore.getState().invalidateDiff("missing"))
    expect(useGitStore.getState().getCachedDiff("a")).toBeDefined()
  })

  it("branch-info selector falls back to nulls/zeros without status", () => {
    act(() => useGitStore.getState().setStatus(null))
    expect(renderHook(() => useGitBranchInfo()).result.current).toEqual({
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
    })
  })

  it("toggleGroup flips expansion", () => {
    const before = useGitStore.getState().expandedGroups.staged
    act(() => useGitStore.getState().toggleGroup("staged"))
    expect(useGitStore.getState().expandedGroups.staged).toBe(!before)
  })

  it("commit drafts are isolated per repo", () => {
    act(() => {
      useGitStore.getState().setCommitDraft("/a", "msg-a")
      useGitStore.getState().setCommitDraft("/b", "msg-b")
    })
    expect(useGitStore.getState().commitDraft["/a"]).toBe("msg-a")
    expect(useGitStore.getState().commitDraft["/b"]).toBe("msg-b")
  })

  it("op flags toggle and errors set/clear", () => {
    act(() => useGitStore.setState({ rootDir: "/r" }))
    let finish!: () => void
    act(() => {
      finish = useGitStore.getState().beginOp("push", "/r")
    })
    expect(useGitStore.getState().ops.push).toBe(true)
    act(() => useGitStore.getState().setError("push", "boom"))
    expect(useGitStore.getState().lastError).toEqual({ op: "push", message: "boom" })
    act(() => useGitStore.getState().clearError())
    expect(useGitStore.getState().lastError).toBeNull()
    act(finish)
    expect(useGitStore.getState().ops.push).toBe(false)
  })

  it("keeps an operation busy until every one of its kind has ended", () => {
    act(() => useGitStore.setState({ rootDir: "/r" }))
    const ends: (() => void)[] = []
    act(() => {
      ends.push(useGitStore.getState().beginOp("commit", "/r"))
      ends.push(useGitStore.getState().beginOp("commit", "/r"))
    })
    act(ends[1])
    expect(useGitStore.getState().ops.commit).toBe(true)
    act(ends[0])
    expect(useGitStore.getState().ops.commit).toBe(false)
  })

  it("shows what runs in a repository only there, and still there on return", () => {
    act(() => useGitStore.getState().setRootDir("/a"))
    act(() => void useGitStore.getState().beginOp("push", "/a"))
    act(() => useGitStore.getState().setRootDir("/b"))
    expect(useGitStore.getState().ops.push).toBe(false)
    act(() => useGitStore.getState().setRootDir("/a"))
    expect(useGitStore.getState().ops.push).toBe(true)
  })

  describe("amending", () => {
    const onMain = { ...sampleStatus, headOid: "aaa" }
    beforeEach(() => {
      act(() => {
        useGitStore.setState({ rootDir: "/r" })
        useGitStore.getState().setStatus(onMain)
        useGitStore.getState().setAmend(true)
      })
    })

    it("is about the commit that was on screen", () => {
      expect(useGitStore.getState().amendTarget).toEqual({
        rootDir: "/r",
        branch: "main",
        head: "aaa",
      })
      act(() => useGitStore.getState().setStatus({ ...onMain, ahead: 9 }))
      expect(useGitStore.getState().amendTarget).not.toBeNull()
    })

    it.each([
      ["another branch", { branch: "topic" }],
      ["another commit", { headOid: "bbb" }],
    ])("ends on %s", (_, moved) => {
      act(() => useGitStore.getState().setStatus({ ...onMain, ...moved }))
      expect(useGitStore.getState().amendTarget).toBeNull()
    })

    it("has nothing to replace before the first commit", () => {
      act(() => {
        useGitStore.getState().setStatus({ ...onMain, headOid: null })
        useGitStore.getState().setAmend(true)
      })
      expect(useGitStore.getState().amendTarget).toBeNull()
    })
  })

  describe("a status that says what the last one said", () => {
    const change = (path: string, stamp: string | undefined, staged = false) => ({
      path,
      origPath: null,
      status: "modified" as const,
      staged,
      group: staged ? ("staged" as const) : ("changes" as const),
      ...(stamp ? { stamp } : {}),
    })
    const at = (...changes: ReturnType<typeof change>[]) => ({
      ...sampleStatus,
      staged: changes.filter((entry) => entry.staged),
      changes: changes.filter((entry) => !entry.staged),
    })
    const first = () => at(change("a.ts", "1"), change("b.ts", "1"), change("a.ts", "1", true))
    const seed = () => {
      act(() => {
        useGitStore.getState().setStatus(first())
        for (const key of ["w:a.ts", "w:b.ts", "s:a.ts"]) {
          useGitStore.getState().cacheDiff(key, mkDiff(key))
        }
      })
    }

    it("is not news, so nothing re-reads on a poll", () => {
      seed()
      const before = useGitStore.getState()
      act(() => useGitStore.getState().setStatus(first()))
      expect(useGitStore.getState().status).toBe(before.status)
      expect(useGitStore.getState().diffCache).toBe(before.diffCache)
    })

    it("drops only the diffs whose file moved on", () => {
      seed()
      act(() =>
        useGitStore
          .getState()
          .setStatus(at(change("a.ts", "2"), change("b.ts", "1"), change("a.ts", "1", true)))
      )
      expect(Object.keys(useGitStore.getState().diffCache).sort()).toEqual(["s:a.ts", "w:b.ts"])
    })

    it("trusts no row without a stamp", () => {
      act(() => {
        useGitStore.getState().setStatus(at(change("a.ts", undefined)))
        useGitStore.getState().cacheDiff("w:a.ts", mkDiff("a.ts"))
      })
      act(() => useGitStore.getState().setStatus(at(change("a.ts", undefined))))
      expect(useGitStore.getState().diffCache).toEqual({})
    })
  })

  it("tracks repository load errors independently from mutation errors", () => {
    act(() => {
      useGitStore.getState().setError("push", "push failed")
      useGitStore.getState().setLoadError("repository unavailable")
    })
    expect(useGitStore.getState().lastError).toEqual({ op: "push", message: "push failed" })
    expect(useGitStore.getState().loadError).toBe("repository unavailable")
    act(() => useGitStore.getState().setLoadError(null))
    expect(useGitStore.getState().loadError).toBeNull()
  })

  it("selectFile and selectCommit are mutually exclusive", () => {
    act(() => useGitStore.getState().selectFile("a.ts", true))
    expect(useGitStore.getState().selectedPath).toBe("a.ts")
    expect(useGitStore.getState().selectedCommit).toBeNull()
    act(() => useGitStore.getState().selectCommit("sha1"))
    expect(useGitStore.getState().selectedCommit).toBe("sha1")
    expect(useGitStore.getState().selectedPath).toBeNull()
  })

  it("setTimeline writes the scoped list", () => {
    act(() => useGitStore.getState().setTimeline("repo", [{ hash: "h" } as never]))
    expect(useGitStore.getState().timelineRepo).toHaveLength(1)
    act(() => useGitStore.getState().setTimeline("file", [{ hash: "f" } as never]))
    expect(useGitStore.getState().timelineFile).toHaveLength(1)
  })

  it("plain setters update their slices", () => {
    const conflicts: GitConflict[] = [{ path: "c", ours: "o", theirs: "t", base: null }]
    act(() => {
      const s = useGitStore.getState()
      s.setRepoState({
        isRepo: true,
        rootDir: "/r",
        detachedHead: true,
        operationInProgress: "merge",
      })
      s.setLoadingStatus(true)
      s.setBranches([
        {
          name: "main",
          isCurrent: true,
          isRemote: false,
          upstream: null,
          ahead: 0,
          behind: 0,
          checkedOutIn: "/r",
          checkoutLocked: false,
        },
      ])
      s.setStashes([{ index: 0, oid: "5".repeat(40), message: "m", branch: "main" }])
      s.setConflicts(conflicts)
      s.setTimelineScope("file")
    })
    const s = useGitStore.getState()
    expect(s.repoState?.detachedHead).toBe(true)
    expect(s.loadingStatus).toBe(true)
    expect(s.branches).toHaveLength(1)
    expect(s.stashes).toHaveLength(1)
    expect(s.conflicts).toHaveLength(1)
    expect(s.timelineScope).toBe("file")
  })

  it("selector hooks read the store", () => {
    act(() => {
      useGitStore.setState({ rootDir: "/r" })
      useGitStore.getState().setStatus(sampleStatus)
      useGitStore.getState().setConflicts([{ path: "c", ours: "", theirs: "", base: null }])
      useGitStore.getState().beginOp("push", "/r")
    })
    expect(renderHook(() => useGitRootDir()).result.current).toBe("/r")
    expect(renderHook(() => useGitStatus()).result.current).toEqual(sampleStatus)
    expect(renderHook(() => useGitConflicts()).result.current).toHaveLength(1)
    expect(renderHook(() => useGitOp("push")).result.current).toBe(true)
    expect(renderHook(() => useGitBranchInfo()).result.current).toEqual({
      branch: "main",
      upstream: "origin/main",
      ahead: 1,
      behind: 2,
    })
    expect(renderHook(() => useGitBusy()).result.current).toBe(true)
  })

  it("deletes empty commit drafts instead of accumulating empty strings", () => {
    act(() => {
      useGitStore.getState().setCommitDraft("/repo-a", "wip")
    })
    expect(useGitStore.getState().commitDraft["/repo-a"]).toBe("wip")
    act(() => {
      useGitStore.getState().setCommitDraft("/repo-a", "")
    })
    expect("/repo-a" in useGitStore.getState().commitDraft).toBe(false)
  })

  describe("named change lists", () => {
    const row = (path: string) =>
      ({ path, origPath: path, status: "modified", staged: false, group: "changes" }) as const
    const read = (headOid: string, paths: string[]) =>
      useGitStore.getState().setStatus({
        branch: "main",
        headOid,
        upstream: null,
        ahead: 0,
        behind: 0,
        merge: [],
        staged: [],
        changes: paths.map(row),
        isRebasing: false,
        isMerging: false,
      })

    beforeEach(() => {
      useGitStore.getState().reset()
      useGitStore.setState({ rootDir: "/lists", changeLists: {} })
      read("one", ["a", "b"])
      useGitStore
        .getState()
        .updateChangeLists("/lists", (now) => addList(now, { id: "l", name: "L" }, ["a", "b"]))
    })

    const paths = () => useGitStore.getState().changeLists["/lists"].lists[0].paths

    it("keeps a file that stopped being changed until a commit took it", () => {
      read("one", ["b"])
      expect(paths()).toEqual(["a", "b"])
      read("two", ["b"])
      expect(paths()).toEqual(["b"])
    })

    it("changes nothing for a failed read or an update that says the same", () => {
      const before = useGitStore.getState().changeLists
      useGitStore.getState().setStatus(null)
      useGitStore.getState().updateChangeLists("/lists", (now) => now)
      expect(useGitStore.getState().changeLists).toBe(before)
    })

    it("forgets a repository with its last list", () => {
      useGitStore.getState().updateChangeLists("/lists", (now) => removeList(now, "l"))
      expect(useGitStore.getState().changeLists).toEqual({})
    })
  })
})
