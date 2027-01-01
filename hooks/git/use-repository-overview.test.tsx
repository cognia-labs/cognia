const gitStatus = jest.fn()
const gitRepoState = jest.fn()
jest.mock("@/lib/git/commands", () => ({
  ...jest.requireActual("@/lib/git/commands"),
  gitStatus: (root: string) => gitStatus(root),
  gitRepoState: (root: string) => gitRepoState(root),
}))

import { act, renderHook } from "@testing-library/react"
import type { GitStatus } from "@cognia/plugin-contract/types/git/index"
import { useGitStore } from "@/stores/git/git-store"
import type { RepositoryOptionGroup } from "./use-repository-options"
import { OVERVIEW_POLL_MS, useRepositoryOverview } from "./use-repository-overview"

const statusOf = (branch: string) =>
  ({ branch, staged: [], changes: [], merge: [] }) as unknown as GitStatus

const groups = (...roots: string[]): RepositoryOptionGroup[] => [
  {
    kind: "originals",
    options: roots.map((root) => ({
      id: root,
      root,
      label: root.slice(1),
      active: root === useGitStore.getState().rootDir,
      select: () => undefined,
    })),
  },
]

const settle = (ms = 0) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)))

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  gitRepoState.mockImplementation(async (root: string) => ({
    isRepo: root !== "/plain",
    rootDir: root === "/b/nested" ? "/b" : root,
  }))
  gitStatus.mockImplementation(async (root: string) => statusOf(`on ${root}`))
  act(() => {
    useGitStore.getState().reset()
    useGitStore.setState({ rootDir: "/a", status: statusOf("active") })
  })
})
afterEach(() => jest.useRealTimers())

describe("useRepositoryOverview", () => {
  it("lists every repository once and leaves out folders that are none", async () => {
    const all = groups("/a", "/b", "/b/nested", "/plain")
    const { result } = renderHook(() => useRepositoryOverview(all))
    await settle()
    expect(result.current.rows.map((row) => [row.root, row.status?.branch, row.active])).toEqual([
      ["/a", "active", true],
      ["/b", "on /b", false],
    ])
    // The store reads and watches the open one.
    expect(gitStatus).not.toHaveBeenCalledWith("/a")
  })

  it("looks again while it is on, and not at all for one folder or when off", async () => {
    const two = groups("/a", "/b")
    const { rerender } = renderHook(({ enabled }) => useRepositoryOverview(two, { enabled }), {
      initialProps: { enabled: true },
    })
    await settle(OVERVIEW_POLL_MS)
    expect(gitStatus).toHaveBeenCalledTimes(2)
    rerender({ enabled: false })
    await settle(3 * OVERVIEW_POLL_MS)
    expect(gitStatus).toHaveBeenCalledTimes(2)
    gitRepoState.mockClear()
    const one = groups("/a")
    renderHook(() => useRepositoryOverview(one))
    await settle()
    expect(gitRepoState).not.toHaveBeenCalled()
  })

  it("keeps the last answer beside the reason the next one is missing", async () => {
    const two = groups("/a", "/b")
    const { result } = renderHook(() => useRepositoryOverview(two))
    await settle()
    gitStatus.mockRejectedValue(new Error("gone"))
    await act(async () => void (await result.current.refresh("/b")))
    expect(result.current.rows[1]).toMatchObject({ error: "gone", status: { branch: "on /b" } })
  })

  it("opens a repository with what its row showed, and remembers the one it leaves", async () => {
    const two = groups("/a", "/b")
    const { result } = renderHook(() => useRepositoryOverview(two))
    await settle()
    act(() => result.current.select("/b"))
    expect(useGitStore.getState()).toMatchObject({
      rootDir: "/b",
      status: { branch: "on /b" },
    })
    expect(result.current.rows).toMatchObject([
      { root: "/a", status: { branch: "active" }, active: false },
      { root: "/b", active: true },
    ])
  })

  it("opens a repository by the folder it is offered as", async () => {
    const nested = groups("/a", "/b/nested")
    const { result } = renderHook(() => useRepositoryOverview(nested))
    await settle()
    act(() => result.current.select("/b"))
    expect(useGitStore.getState()).toMatchObject({ rootDir: "/b", rootFolder: "/b/nested" })
  })

  it("names a repository that was opened from elsewhere", async () => {
    act(() => useGitStore.setState({ rootDir: "/x/linked" }))
    const two = groups("/a", "/b")
    const { result } = renderHook(() => useRepositoryOverview(two))
    await settle()
    expect(result.current.rows[0]).toMatchObject({
      root: "/x/linked",
      label: "linked",
      kind: "unlisted",
      active: true,
    })
  })
})
