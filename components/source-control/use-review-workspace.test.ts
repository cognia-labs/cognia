/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import {
  isUniqueHunk,
  reviewFileKey,
  reviewHunkKey,
  useReviewWorkspace,
} from "./use-review-workspace"
import { useDiffReviewStore } from "@/stores/git/diff-review-store"
import type { PullRequestProvider, PullRequestRef, ReviewFeedbackBundle } from "@/types/review"

const listMock = jest.fn()
const loadMock = jest.fn()
jest.mock("@/lib/review/scope", () => ({
  ...jest.requireActual("@/lib/review/scope"),
  listReviewScopeFiles: (...args: unknown[]) => listMock(...args),
  loadReviewScopeFile: (...args: unknown[]) => loadMock(...args),
}))

const gitStatusMock = jest.fn()
jest.mock("@/lib/git/commands", () => ({
  gitStatus: (...args: unknown[]) => gitStatusMock(...args),
}))

function pr(repository: string, number: number): PullRequestRef {
  return {
    provider: "github",
    repository,
    number,
    url: `https://x/${number}`,
    headRef: "feature",
    baseRef: "main",
    title: "T",
    state: "open",
  }
}

let published: Array<[PullRequestRef, ReviewFeedbackBundle]> = []
function provider(overrides: Partial<PullRequestProvider> = {}): PullRequestProvider {
  return {
    id: "test",
    getAuthenticationState: async () => "authenticated",
    findForBranch: async (root) => pr(root, root === "/a" ? 1 : 2),
    push: async () => undefined,
    create: async () => pr("/a", 1),
    publishFeedback: async (pullRequest, bundle) => {
      published.push([pullRequest, bundle])
    },
    ...overrides,
    resolveCheckout:
      overrides.resolveCheckout ??
      (async (_root, request) => ({
        provider: "test",
        ...request,
        fetchRef: `refs/pull/${request.number}/head`,
        headSha: "0123456789abcdef0123456789abcdef01234567",
      })),
  }
}

function ref(repositoryRoot: string, path: string) {
  return { repositoryRoot, path, source: "uncommitted" as const, reviewKey: path }
}

function hunk(hunkHash = "h1") {
  return { index: 0, hunkHash, header: "@@ -1 +1 @@", side: "after" as const, line: 1 }
}

function setup(options: Partial<Parameters<typeof useReviewWorkspace>[0]> = {}) {
  const selectedProvider = options.provider ?? provider()
  return renderHook(() =>
    useReviewWorkspace({
      rootDir: "/a",
      repositoryRoots: ["/a", "/b"],
      provider: selectedProvider,
      open: true,
      ...options,
    })
  )
}

beforeEach(() => {
  published = []
  listMock.mockReset().mockResolvedValue({ files: [ref("/a", "x.ts")], unavailable: [] })
  loadMock
    .mockReset()
    .mockImplementation(async (_r: unknown, r: { path: string }) => ({ ...r, hunks: [hunk()] }))
  gitStatusMock.mockReset().mockResolvedValue({ branch: "feature" })
  useDiffReviewStore.setState({ decisions: {}, order: [] })
})

describe("keys", () => {
  it("separates the same path in two repositories", () => {
    expect(reviewFileKey(ref("/a", "x.ts"))).not.toBe(reviewFileKey(ref("/b", "x.ts")))
  })

  it("separates the staged and unstaged views of one file", () => {
    expect(reviewFileKey({ ...ref("/a", "x.ts"), staged: true })).not.toBe(
      reviewFileKey({ ...ref("/a", "x.ts"), staged: false })
    )
  })

  it("keys a hunk by content hash and index", () => {
    const file = ref("/a", "x.ts")
    expect(reviewHunkKey(file, hunk("h1"))).not.toBe(reviewHunkKey(file, hunk("h2")))
  })
})

describe("isUniqueHunk", () => {
  /** A duplicated hash cannot be anchored — `remapReviewComment` calls it stale. */
  it("rejects a hash that appears more than once in the file", () => {
    const hunks = [hunk("dup"), { ...hunk("dup"), index: 1 }]
    expect(isUniqueHunk(hunks, hunks[0])).toBe(false)
    expect(isUniqueHunk([hunk("only")], hunk("only"))).toBe(true)
  })
})

describe("per-repository refs", () => {
  it("carries each root's own refs into the scope request", async () => {
    const { result } = setup()
    act(() => result.current.setRootRefs("/a", { baseRef: "main", targetRef: "fa" }))
    act(() => result.current.setRootRefs("/b", { baseRef: "develop", targetRef: "fb" }))
    await act(async () => {
      await result.current.loadScope()
    })

    const [request] = listMock.mock.calls[0]
    expect(request.refsByRoot["/a"]).toMatchObject({ baseRef: "main", targetRef: "fa" })
    expect(request.refsByRoot["/b"]).toMatchObject({ baseRef: "develop", targetRef: "fb" })
  })

  /** F32: the sheet used to keep one run, in the primary root, for the whole turn. */
  it("reads a turn in every root it wrote in, each with that root's own run", async () => {
    const origin = { kind: "host" } as never
    const { result } = setup()
    act(() => result.current.toggleRoot("/b", false))
    act(() =>
      result.current.selectScope({
        scope: "lastTurn",
        runId: "run-b",
        runs: [
          { workspaceRoot: "/b", runId: "run-b", origin },
          { workspaceRoot: "/worktrees/a", runId: "run-a", origin },
        ],
      })
    )
    expect(result.current.availableRoots).toEqual(["/b", "/worktrees/a"])
    expect(result.current.selection).toMatchObject({ scope: "lastTurn", runId: "run-b" })
    await act(async () => {
      await result.current.loadScope()
    })
    expect(listMock.mock.calls[0][0]).toEqual({
      scope: "lastTurn",
      repositoryRoots: ["/b", "/worktrees/a"],
      refsByRoot: {
        "/b": { lastTurnRunId: "run-b", origin },
        "/worktrees/a": { lastTurnRunId: "run-a", origin },
      },
    })

    act(() => result.current.selectScope({ scope: "uncommitted" }))
    expect(result.current.availableRoots).toEqual(["/a", "/b"])
    expect(result.current.publishBlock).toBe("stale")
  })

  it("drops the runs of an earlier turn when another one is picked", async () => {
    const { result } = setup()
    act(() =>
      result.current.selectScope({
        scope: "lastTurn",
        runId: "1a",
        runs: [
          { workspaceRoot: "/a", runId: "1a" },
          { workspaceRoot: "/b", runId: "1b" },
        ] as never,
      })
    )
    act(() =>
      result.current.selectScope({
        scope: "lastTurn",
        runId: "2b",
        runs: [{ workspaceRoot: "/b", runId: "2b" }] as never,
      })
    )
    await act(async () => {
      await result.current.loadScope()
    })
    expect(listMock.mock.calls[0][0].refsByRoot).toEqual({ "/b": { lastTurnRunId: "2b" } })
  })

  it("only asks about the roots that are still selected", async () => {
    const { result } = setup()
    act(() => result.current.toggleRoot("/b", false))
    await act(async () => {
      await result.current.loadScope()
    })
    expect(listMock.mock.calls[0][0].repositoryRoots).toEqual(["/a"])
  })
})

describe("loading", () => {
  it("lists without loading any file's hunks", async () => {
    const { result } = setup()
    await act(async () => {
      await result.current.loadScope()
    })
    expect(result.current.files).toHaveLength(1)
    expect(loadMock).not.toHaveBeenCalled()
  })

  /** A stored comment reaches the bundle only through its hunks. */
  it("loads a file up front when it already carries a stored comment", async () => {
    useDiffReviewStore.getState().setComment("/a", "x.ts", 0, "h1", "Earlier")
    const { result } = setup()
    await act(async () => {
      await result.current.loadScope()
    })
    expect(loadMock).toHaveBeenCalledTimes(1)
    expect(Object.values(result.current.comments)).toContain("Earlier")
  })

  it("counts a stored comment whose hunk is gone as stale rather than dropping it silently", async () => {
    useDiffReviewStore.getState().setComment("/a", "x.ts", 0, "vanished", "Old")
    const { result } = setup()
    await act(async () => {
      await result.current.loadScope()
    })
    expect(result.current.staleCommentCount).toBe(1)
  })

  it("surfaces a root that could not be scoped without failing the rest", async () => {
    listMock.mockResolvedValue({
      files: [ref("/a", "x.ts")],
      unavailable: [{ repositoryRoot: "/b", reason: "missing-run" }],
    })
    const { result } = setup()
    await act(async () => {
      await result.current.loadScope()
    })
    expect(result.current.files).toHaveLength(1)
    expect(result.current.unavailableRoots).toEqual([
      { repositoryRoot: "/b", reason: "missing-run" },
    ])
  })

  it("surfaces a listing failure instead of leaving the sheet blank", async () => {
    listMock.mockRejectedValue(new Error("git exploded"))
    const { result } = setup()
    await act(async () => {
      await result.current.loadScope()
    })
    expect(result.current.error).toBe("git exploded")
  })

  it("repeats the step that failed, not another one", async () => {
    const findForBranch = jest.fn(async (root: string) => pr(root, 1))
    listMock.mockRejectedValueOnce(new Error("git exploded"))
    const { result } = setup({ provider: provider({ findForBranch }) })
    await act(async () => {
      await result.current.loadScope()
    })
    await act(async () => {
      await result.current.retryFailedStep()
    })
    expect(listMock).toHaveBeenCalledTimes(2)
    expect(findForBranch).not.toHaveBeenCalled()
    expect(result.current.error).toBeNull()
    expect(result.current.files).toHaveLength(1)
  })

  it("reads commented files a few at a time", async () => {
    const files = Array.from({ length: 30 }, (_, index) => ref("/a", `f${index}.ts`))
    for (const file of files) {
      useDiffReviewStore.getState().setComment("/a", file.path, 0, "h1", "note")
    }
    listMock.mockResolvedValue({ files, unavailable: [] })
    let inFlight = 0
    let peak = 0
    loadMock.mockImplementation(async (_r: unknown, r: { path: string }) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      inFlight -= 1
      return { ...r, hunks: [hunk()] }
    })
    const { result } = setup()
    await act(async () => {
      await result.current.loadScope()
    })
    expect(loadMock).toHaveBeenCalledTimes(30)
    expect(peak).toBeLessThanOrEqual(4)
  })
})

describe("pull requests", () => {
  it("resolves each repository's own branch", async () => {
    gitStatusMock.mockImplementation(async (root: string) => ({
      branch: root === "/a" ? "fa" : "fb",
    }))
    const findForBranch = jest.fn(async (root: string) => pr(root, 1))
    const { result } = setup({ provider: provider({ findForBranch }) })
    await act(async () => {
      await result.current.lookupAll()
    })
    expect(findForBranch).toHaveBeenCalledWith("/a", "fa")
    expect(findForBranch).toHaveBeenCalledWith("/b", "fb")
  })

  it("creates against the root's own base ref", async () => {
    const create = jest.fn(async () => pr("/b", 5))
    const { result } = setup({ provider: provider({ create }) })
    act(() => result.current.setRootRefs("/b", { baseRef: "develop" }))
    await act(async () => {
      await result.current.createFor("/b", { title: "T", body: "B", draft: true })
    })
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ repositoryRoot: "/b", baseRef: "develop" })
    )
  })

  it("refuses to push a repository with no checked-out branch", async () => {
    gitStatusMock.mockResolvedValue({ branch: null })
    const { result } = setup()
    await act(async () => {
      await result.current.pushRoot("/a")
    })
    expect(result.current.error).toMatch(/branch is unavailable for \/a/)
  })
})

describe("publishing", () => {
  async function authored() {
    listMock.mockResolvedValue({ files: [ref("/a", "x.ts"), ref("/b", "y.ts")], unavailable: [] })
    const { result } = setup()
    await act(async () => {
      await result.current.loadScope()
    })
    for (const file of result.current.files) {
      await act(async () => {
        await result.current.loadFile(file)
      })
    }
    act(() => {
      for (const file of result.current.files) {
        result.current.setComment(file, hunk(), `note for ${file.repositoryRoot}`)
      }
    })
    await act(async () => {
      await result.current.lookupAll()
    })
    return result
  }

  it("sends one bundle per repository with only that repository's comments", async () => {
    const result = await authored()
    await act(async () => {
      await result.current.publish()
    })

    expect(published).toHaveLength(2)
    for (const [pullRequest, bundle] of published) {
      expect(bundle.repositoryRoots).toHaveLength(1)
      const root = bundle.repositoryRoots[0]
      expect(pullRequest.repository).toBe(root)
      expect(bundle.comments.every((c) => c.anchor.repositoryRoot === root)).toBe(true)
    }
  })

  it("stamps a commit-scope comment with that root's OWN commit SHA", async () => {
    listMock.mockResolvedValue({
      files: [{ ...ref("/a", "x.ts"), source: "commit" as const }],
      unavailable: [],
    })
    const { result } = setup()
    act(() => result.current.selectScope({ scope: "commit", commitSha: "sha-a" }))
    await act(async () => {
      await result.current.loadScope()
    })
    await act(async () => {
      await result.current.loadFile(result.current.files[0])
    })
    act(() => result.current.setComment(result.current.files[0], hunk(), "note"))
    await act(async () => {
      await result.current.lookupAll()
    })
    await act(async () => {
      await result.current.publish()
    })
    expect(published[0][1].comments[0].anchor.commitSha).toBe("sha-a")
  })

  it("records a failed leg without losing the succeeded one", async () => {
    listMock.mockResolvedValue({ files: [ref("/a", "x.ts"), ref("/b", "y.ts")], unavailable: [] })
    let call = 0
    const publishFeedback = jest.fn(async () => {
      call += 1
      if (call === 2) throw new Error("nope")
    })
    const { result } = setup({ provider: provider({ publishFeedback }) })

    await act(async () => {
      await result.current.loadScope()
    })
    for (const file of result.current.files) {
      await act(async () => {
        await result.current.loadFile(file)
      })
    }
    act(() => {
      for (const file of result.current.files) {
        result.current.setComment(file, hunk(), "note")
      }
    })
    await act(async () => {
      await result.current.lookupAll()
    })
    await act(async () => {
      await result.current.publish()
    })

    await waitFor(() => expect(result.current.delivery).not.toBeNull())
    expect(result.current.delivery!.legs.map((l) => l.status)).toEqual(["succeeded", "failed"])
    expect(result.current.failedLegs).toHaveLength(1)

    const firstBundleId = result.current.delivery!.bundleId
    // Retry re-sends the failed repository only; the succeeded leg is carried
    // forward rather than published a second time.
    publishFeedback.mockClear()
    await act(async () => {
      await result.current.publish({ retry: true })
    })
    expect(publishFeedback).toHaveBeenCalledTimes(1)
    expect(result.current.delivery!.bundleId).toBe(firstBundleId)
  })

  it("refuses publishing if scope or commitSha changed after loading without reloading", async () => {
    listMock.mockResolvedValue({
      files: [{ ...ref("/a", "x.ts"), source: "commit" as const }],
      unavailable: [],
    })
    const { result } = setup()
    act(() => result.current.selectScope({ scope: "commit", commitSha: "sha-1" }))
    await act(async () => {
      await result.current.loadScope()
    })
    await act(async () => {
      await result.current.loadFile(result.current.files[0])
    })
    act(() => result.current.setComment(result.current.files[0], hunk(), "note"))
    await act(async () => {
      await result.current.lookupAll()
    })
    // User edits commitSha without reloading hunks -> must block stale mix!
    act(() => result.current.setRootRefs("/a", { commitSha: "sha-2" }))
    expect(result.current.publishBlock).toBe("stale")
    await act(async () => {
      await result.current.publish()
    })
    expect(published).toHaveLength(0)
  })

  /**
   * F31: files and SHA used to change before the commented files were read, so
   * a failed read left sha-1's comments on screen under sha-2 and published them.
   */
  it("never anchors an earlier commit's comments to the one that failed to load", async () => {
    listMock.mockResolvedValue({
      files: [{ ...ref("/a", "x.ts"), source: "commit" as const }],
      unavailable: [],
    })
    useDiffReviewStore.getState().setComment("/a", "x.ts", 0, "h1", "about sha-1")
    const { result } = setup()
    act(() => result.current.selectScope({ scope: "commit", commitSha: "sha-1" }))
    await act(async () => {
      await result.current.loadScope()
    })
    await act(async () => {
      await result.current.lookupAll()
    })
    expect(Object.values(result.current.comments)).toEqual(["about sha-1"])

    loadMock.mockRejectedValueOnce(new Error("object missing"))
    act(() => result.current.selectScope({ scope: "commit", commitSha: "sha-2" }))
    await act(async () => {
      await result.current.loadScope()
    })
    expect(result.current.comments).toEqual({})
    expect(result.current.hunksByFile).toEqual({})
    expect(Object.values(result.current.fileErrors)).toEqual(["object missing"])
    expect(result.current.publishBlock).toBe("unreadFiles")
    await act(async () => {
      await result.current.publish()
    })
    expect(published).toHaveLength(0)

    // Only the file that failed is read again; then the review can go out.
    listMock.mockClear()
    await act(async () => {
      await result.current.loadUnreadFiles()
    })
    expect(listMock).not.toHaveBeenCalled()
    expect(result.current.publishBlock).toBeNull()
    await act(async () => {
      await result.current.publish()
    })
    expect(published[0][1].comments[0].anchor.commitSha).toBe("sha-2")
  })

  it("lets a review go out without an unreadable file once it is deselected", async () => {
    useDiffReviewStore.getState().setComment("/a", "x.ts", 0, "h1", "note")
    loadMock.mockRejectedValue(new Error("gone"))
    const { result } = setup()
    await act(async () => {
      await result.current.loadScope()
    })
    expect(result.current.publishBlock).toBe("unreadFiles")
    act(() => result.current.toggleFile(reviewFileKey(ref("/a", "x.ts")), false))
    expect(result.current.publishBlock).toBeNull()
  })

  it("publishes nothing after a reload of the same scope failed", async () => {
    const result = await authored()
    listMock.mockRejectedValueOnce(new Error("git exploded"))
    await act(async () => {
      await result.current.loadScope()
    })
    expect(result.current.publishBlock).toBe("loadFailed")
    await act(async () => {
      await result.current.publish()
    })
    expect(published).toHaveLength(0)
  })

  it("allocates a fresh bundleId when retrying after comments were edited", async () => {
    listMock.mockResolvedValue({ files: [ref("/a", "x.ts"), ref("/b", "y.ts")], unavailable: [] })
    let call = 0
    const publishFeedback = jest.fn(async () => {
      call += 1
      if (call === 2) throw new Error("nope")
    })
    const { result } = setup({ provider: provider({ publishFeedback }) })
    await act(async () => {
      await result.current.loadScope()
    })
    for (const file of result.current.files) {
      await act(async () => {
        await result.current.loadFile(file)
      })
    }
    act(() => {
      for (const file of result.current.files) {
        result.current.setComment(file, hunk(), "note-v1")
      }
    })
    await act(async () => {
      await result.current.lookupAll()
    })
    await act(async () => {
      await result.current.publish()
    })
    const firstBundleId = result.current.delivery!.bundleId

    // Edit comment on /a after the partial failure -> retry must NOT reuse old bundleId.
    act(() => result.current.setComment(result.current.files[0], hunk(), "note-v2"))
    publishFeedback.mockClear()
    await act(async () => {
      await result.current.publish({ retry: true })
    })
    expect(result.current.delivery!.bundleId).not.toBe(firstBundleId)
    expect(publishFeedback).toHaveBeenCalledTimes(2)
  })
})

it("checks each root's authentication and looks up only authenticated roots", async () => {
  const getAuthenticationState = jest.fn(async (root?: string) =>
    root === "/b" ? ("authenticated" as const) : ("unauthenticated" as const)
  )
  const findForBranch = jest.fn(async (root: string) => pr(root, 1))
  const { result } = setup({ provider: provider({ getAuthenticationState, findForBranch }) })
  await waitFor(() => expect(result.current.auth).toBe("authenticated"))
  expect(getAuthenticationState).toHaveBeenCalledWith("/a")
  expect(getAuthenticationState).toHaveBeenCalledWith("/b")
  expect(result.current.authForRoot("/a")).toBe("unauthenticated")
  expect(result.current.authForRoot("/b")).toBe("authenticated")
  await act(async () => {
    await result.current.lookupAll()
  })
  expect(findForBranch).toHaveBeenCalledTimes(1)
  expect(findForBranch).toHaveBeenCalledWith("/b", "feature")
})
