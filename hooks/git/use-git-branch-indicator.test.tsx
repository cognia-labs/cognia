jest.mock("@/lib/git/commands", () => ({
  gitWatchStart: jest.fn(),
  isSourceControlUiAvailable: jest.fn(),
}))
jest.mock("@/lib/git/load", () => ({ loadGitRepo: jest.fn() }))

import { act, renderHook } from "@testing-library/react"
import { gitWatchStart, isSourceControlUiAvailable } from "@/lib/git/commands"
import { loadGitRepo } from "@/lib/git/load"
import { useGitBranchIndicator } from "./use-git-branch-indicator"
import { useGitStore } from "@/stores/git/git-store"
import { useProjectStore } from "@/stores/project/project-store"
import { useChatStore } from "@/stores/chat/chat-store"

const executionContextRef = { value: null as unknown }
jest.mock("@/hooks/workspace/use-session-execution-context", () => ({
  useSessionExecutionContext: () => executionContextRef.value,
}))

const uiAvailableMock = isSourceControlUiAvailable as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  uiAvailableMock.mockReset().mockReturnValue(true)
  act(() => {
    useGitStore.setState({ rootDir: null, rootFolder: null, pinnedRoot: null })
    useProjectStore.setState({ projects: [], activeProjectId: null })
    useChatStore.setState({ activeSessionId: null } as never)
    executionContextRef.value = null
  })
})

describe("useGitBranchIndicator", () => {
  it("exposes branch + busy from the store", () => {
    act(() => {
      useGitStore.setState({ rootDir: "/repo" })
      useGitStore.getState().setStatus({
        branch: "feature",
        upstream: "origin/feature",
        ahead: 3,
        behind: 1,
        staged: [],
        changes: [],
        merge: [],
        isRebasing: false,
        isMerging: false,
      })
      useGitStore.getState().beginOp("sync", "/repo")
    })
    const { result } = renderHook(() => useGitBranchIndicator())
    expect(result.current.branch).toBe("feature")
    expect(result.current.ahead).toBe(3)
    expect(result.current.busy).toBe(true)
  })

  it("matches the panel's gate when Source Control is unavailable", () => {
    // Off the desktop the panel is unavailable; the chip must agree so a live
    // chip can never navigate to a dead panel.
    uiAvailableMock.mockReturnValue(false)
    const { result } = renderHook(() => useGitBranchIndicator())
    expect(result.current.available).toBe(false)
  })

  it("still follows a project folder inside the repository that was found from it", () => {
    act(() => {
      useProjectStore.setState({
        activeProjectId: "p1",
        projects: [
          { id: "p1", roots: [{ id: "r1", path: "/mono/web", isPrimary: true }] } as never,
        ],
      })
      useGitStore.getState().setRootDir("/mono", "/mono/web")
    })
    const { result } = renderHook(() => useGitBranchIndicator())
    expect(result.current.target).toEqual(result.current.followed)
    act(() => useGitStore.getState().setRootDir("/mono/other"))
    expect(result.current.target).toMatchObject({ root: "/mono/other", source: "selected" })
  })

  it("names the folder on an SSH host the conversation works in, and no root for it", () => {
    const binding = { kind: "ssh", profileId: "box", remoteRoot: "/srv/app" }
    act(() => {
      executionContextRef.value = { workspaceBinding: binding }
      useProjectStore.setState({
        activeProjectId: "p1",
        projects: [{ id: "p1", roots: [{ id: "r1", path: "/proj", isPrimary: true }] } as never],
      })
    })
    const { result } = renderHook(() => useGitBranchIndicator())
    expect(result.current.ssh).toEqual(binding)
    expect(result.current.followed.root).toBeNull()
  })

  // The chip can be hidden from the bar, so nothing may hang on it being there.
  it("reads the binding and neither makes it nor watches it", async () => {
    act(() => {
      useGitStore.setState({ rootDir: "/repo" })
      useProjectStore.setState({
        activeProjectId: "p1",
        projects: [{ id: "p1", roots: [{ id: "r1", path: "/proj", isPrimary: true }] } as never],
      })
    })
    const { result } = renderHook(() => useGitBranchIndicator())
    await act(async () => {})
    expect(result.current.followed.root).toBe("/proj")
    expect(result.current.rootDir).toBe("/repo")
    // What is on screen is what is bound, whatever would be followed.
    expect(result.current.target).toEqual({ root: "/repo", source: "selected", managed: false })
    expect(loadGitRepo).not.toHaveBeenCalled()
    expect(gitWatchStart).not.toHaveBeenCalled()
  })
})

describe("useGitBranchIndicator — following the conversation", () => {
  const managed = {
    projectRoot: "/repos/app",
    workspaceBinding: { kind: "managed" },
    execution: { roots: [{ role: "primary", aliasPath: "/repos/app/.cognia/wt/1" }] },
  }

  function seedWorkspace() {
    useProjectStore.setState({
      projects: [
        { id: "p1", name: "p", roots: [{ id: "r", path: "/repos/app", isPrimary: true }] },
      ] as never,
      activeProjectId: "p1",
    })
  }

  it("points at the worktree the conversation is working in", () => {
    seedWorkspace()
    executionContextRef.value = managed
    const { result } = renderHook(() => useGitBranchIndicator())
    expect(result.current.target.root).toBe("/repos/app/.cognia/wt/1")
    expect(result.current.target.managed).toBe(true)
  })

  it("offers the conversation's task copies to the root switcher", () => {
    seedWorkspace()
    executionContextRef.value = {
      ...managed,
      execution: {
        roots: [{ logicalRootId: "r", role: "primary", aliasPath: "/repos/app/.cognia/wt/1" }],
      },
    }
    const { result } = renderHook(() => useGitBranchIndicator())
    expect(result.current.taskCopies).toEqual([
      { id: "copy:r", path: "/repos/app/.cognia/wt/1", label: "app", isPrimary: true },
    ])
  })

  it("falls back to the workspace root with no conversation binding", () => {
    seedWorkspace()
    const { result } = renderHook(() => useGitBranchIndicator())
    expect(result.current.target.root).toBe("/repos/app")
    expect(result.current.target.source).toBe("workspace")
  })

  it("holds a pinned repository against the conversation", () => {
    // Comparing is part of this panel's job — "what does this look like on
    // main" — which is why pinning is offered here and not to the terminal.
    seedWorkspace()
    executionContextRef.value = managed
    const { result } = renderHook(() => useGitBranchIndicator())

    act(() => result.current.togglePin())
    expect(result.current.target.source).toBe("pinned")
    expect(result.current.target.root).toBe("/repos/app/.cognia/wt/1")
  })

  it("names the repository switched to, and pins that one", () => {
    seedWorkspace()
    executionContextRef.value = {
      ...managed,
      execution: {
        roots: [{ logicalRootId: "r", role: "primary", aliasPath: "/repos/app/.cognia/wt/1" }],
      },
    }
    act(() => useGitStore.setState({ rootDir: "/repos/other", pinnedRoot: "/repos/app" }))
    const { result } = renderHook(() => useGitBranchIndicator())
    expect(result.current.target).toMatchObject({ root: "/repos/other", source: "selected" })
    act(() => result.current.togglePin())
    expect(useGitStore.getState().pinnedRoot).toBe("/repos/other")
    expect(result.current.target).toMatchObject({ root: "/repos/other", source: "pinned" })

    act(() => useGitStore.setState({ rootDir: "/repos/app/.cognia/wt/1" }))
    expect(result.current.target).toMatchObject({ source: "selected", managed: true })
  })

  it("resumes following when the pin is cleared", () => {
    seedWorkspace()
    executionContextRef.value = managed
    const { result } = renderHook(() => useGitBranchIndicator())
    act(() => result.current.togglePin())
    expect(result.current.target.source).toBe("pinned")
    act(() => result.current.togglePin())
    expect(result.current.target.source).toBe("execution")
  })
})
