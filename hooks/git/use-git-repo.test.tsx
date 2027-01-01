const uiAvailableMock = jest.fn()
const loadGitRepoMock = jest.fn()
const openFolderAsWorkspaceMock = jest.fn()
const gitWorkspaceListMock = jest.fn()
const pollGitRepoMock = jest.fn()
const remoteHostMock = jest.fn()

jest.mock("@/lib/git/commands", () => ({
  isSourceControlUiAvailable: () => uiAvailableMock(),
  gitWorkspaceList: () => gitWorkspaceListMock(),
  usesRemoteGitHost: () => remoteHostMock(),
}))
jest.mock("@/lib/git/load", () => ({
  loadGitRepo: (...a: unknown[]) => loadGitRepoMock(...a),
  pollGitRepo: (...a: unknown[]) => pollGitRepoMock(...a),
}))
jest.mock("@/lib/workspace/open-folder", () => ({
  openFolderAsWorkspace: (...a: unknown[]) => openFolderAsWorkspaceMock(...a),
}))

import { act, renderHook, waitFor } from "@testing-library/react"
import { useGitRepo, WORKSPACE_LIST_POLL_MS } from "./use-git-repo"
import { useGitStore } from "@/stores/git/git-store"
import { gitTargetFromRemote } from "@/lib/git/target"

beforeEach(() => {
  uiAvailableMock.mockReset()
  loadGitRepoMock.mockReset().mockResolvedValue(undefined)
  openFolderAsWorkspaceMock.mockReset().mockResolvedValue(null)
  gitWorkspaceListMock.mockReset().mockResolvedValue([])
  pollGitRepoMock.mockReset().mockResolvedValue(undefined)
  remoteHostMock.mockReset().mockReturnValue(false)
  act(() => useGitStore.setState({ rootDir: null }))
})

describe("useGitRepo", () => {
  it("loads on mount when a repo is bound (desktop)", async () => {
    uiAvailableMock.mockReturnValue(true)
    act(() => useGitStore.setState({ rootDir: "/repo" }))
    renderHook(() => useGitRepo())
    await waitFor(() => expect(loadGitRepoMock).toHaveBeenCalledWith("/repo"))
  })

  it("safely consumes an initial load rejection", async () => {
    uiAvailableMock.mockReturnValue(true)
    loadGitRepoMock.mockRejectedValueOnce(new Error("repository unavailable"))
    act(() => useGitStore.setState({ rootDir: "/repo" }))

    renderHook(() => useGitRepo())

    await waitFor(() => expect(loadGitRepoMock).toHaveBeenCalledWith("/repo"))
    await act(async () => {
      await Promise.resolve()
    })
  })

  it("does not load on web", async () => {
    uiAvailableMock.mockReturnValue(false)
    act(() => useGitStore.setState({ rootDir: "/repo" }))
    renderHook(() => useGitRepo())
    await Promise.resolve()
    expect(loadGitRepoMock).not.toHaveBeenCalled()
  })

  it("openFolder opens a folder as a workspace (indicator binds rootDir)", async () => {
    uiAvailableMock.mockReturnValue(true)
    openFolderAsWorkspaceMock.mockResolvedValue({ id: "p1" })
    const { result } = renderHook(() => useGitRepo())
    await act(async () => {
      await result.current.openFolder()
    })
    expect(openFolderAsWorkspaceMock).toHaveBeenCalledTimes(1)
    // The panel hook no longer sets rootDir directly — that is the git
    // indicator's job once the new workspace becomes active.
    expect(useGitStore.getState().rootDir).toBeNull()
  })

  it("refresh proxies to loadGitRepo for the bound path", async () => {
    uiAvailableMock.mockReturnValue(true)
    act(() => useGitStore.setState({ rootDir: "/repo" }))
    const { result } = renderHook(() => useGitRepo())
    loadGitRepoMock.mockClear()
    await act(async () => {
      await result.current.refresh()
    })
    expect(loadGitRepoMock).toHaveBeenCalledWith("/repo")
  })

  describe("on another host", () => {
    const workspace = (workspaceId: string, isRepo = true) => ({
      workspaceId,
      displayName: workspaceId,
      repositoryState: {
        isRepo,
        rootDir: isRepo ? "packages/app" : null,
        detachedHead: false,
        operationInProgress: null,
      },
    })
    const tick = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms))

    beforeEach(() => {
      jest.useFakeTimers()
      uiAvailableMock.mockReturnValue(true)
      remoteHostMock.mockReturnValue(true)
    })
    afterEach(() => jest.useRealTimers())

    it("binds an offered workspace, then polls it and, less often, the list", async () => {
      gitWorkspaceListMock.mockResolvedValue([workspace("workspace-a")])
      const { result, unmount } = renderHook(() => useGitRepo())
      await tick(0)
      const bound = gitTargetFromRemote("workspace-a", "packages/app")
      expect(result.current.remote).toBe(true)
      expect(result.current.remoteWorkspaces).toHaveLength(1)
      expect(useGitStore.getState().rootDir).toBe(bound)

      await tick(5_000)
      expect(pollGitRepoMock).toHaveBeenLastCalledWith(bound)
      expect(gitWorkspaceListMock).toHaveBeenCalledTimes(1)
      await tick(WORKSPACE_LIST_POLL_MS)
      expect(gitWorkspaceListMock).toHaveBeenCalledTimes(2)
      // The quiet read: a poll must not put the panel back into loading.
      expect(loadGitRepoMock).toHaveBeenCalledTimes(1)

      unmount()
      const polls = pollGitRepoMock.mock.calls.length
      await tick(60_000)
      expect(pollGitRepoMock).toHaveBeenCalledTimes(polls)
      expect(gitWorkspaceListMock).toHaveBeenCalledTimes(2)
    })

    it("prefers a workspace that is a repository over the first one", async () => {
      gitWorkspaceListMock.mockResolvedValue([workspace("plain", false), workspace("code")])
      renderHook(() => useGitRepo())
      await tick(0)
      expect(useGitStore.getState().rootDir).toBe(gitTargetFromRemote("code", "packages/app"))
    })

    it("leaves a workspace alone that somebody chose, repository or not", async () => {
      const list = [workspace("plain", false), workspace("code")]
      gitWorkspaceListMock.mockResolvedValue(list)
      const { result } = renderHook(() => useGitRepo())
      await tick(0)
      act(() => result.current.selectRemoteWorkspace(list[0] as never))
      const chosen = useGitStore.getState().rootDir
      expect(chosen).toBe(gitTargetFromRemote("plain", ""))
      await tick(WORKSPACE_LIST_POLL_MS + 5_000)
      expect(useGitStore.getState().rootDir).toBe(chosen)
    })

    it("keeps asking every few seconds while nothing is offered", async () => {
      renderHook(() => useGitRepo())
      await tick(0)
      await tick(5_000)
      expect(gitWorkspaceListMock).toHaveBeenCalledTimes(2)
      expect(pollGitRepoMock).not.toHaveBeenCalled()
    })

    it("replaces a folder of this machine, which the other host does not know", async () => {
      act(() => useGitStore.setState({ rootDir: "/local/project" }))
      gitWorkspaceListMock.mockResolvedValue([workspace("code")])
      renderHook(() => useGitRepo())
      await tick(0)
      expect(useGitStore.getState().rootDir).toBe(gitTargetFromRemote("code", "packages/app"))
    })

    it("drops a remote target that is no longer authorized", async () => {
      act(() => useGitStore.setState({ rootDir: gitTargetFromRemote("revoked", "repo") }))
      renderHook(() => useGitRepo())
      await tick(0)
      expect(useGitStore.getState().rootDir).toBeNull()
    })
  })
})
