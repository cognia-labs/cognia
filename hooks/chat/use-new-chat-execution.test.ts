/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

jest.mock("@/lib/db/projects", () => ({
  getAllProjects: jest.fn(async () => []),
  loadActiveProjectId: jest.fn(async () => null),
  putProject: jest.fn(async () => undefined),
  changeProject: jest.fn(async () => undefined),
  deleteProjectRow: jest.fn(async () => undefined),
  persistActiveProjectId: jest.fn(async () => undefined),
}))
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({ dispatchProjectSwitch: jest.fn() }),
}))
const mockLoadDeclaredWorkspace = jest.fn(async (..._args: unknown[]): Promise<unknown> => null)
jest.mock("@/lib/workspace/repo-declared", () => ({
  ...jest.requireActual("@/lib/workspace/repo-declared"),
  loadDeclaredWorkspace: (...args: unknown[]) => mockLoadDeclaredWorkspace(...args),
}))

import { useNewChatExecution } from "./use-new-chat-execution"
import { useNewChatExecutionStore } from "@/stores/chat/new-chat-execution-store"
import { useProjectStore } from "@/stores/project/project-store"

function seed(projects: unknown[], activeProjectId: string | null) {
  act(() => {
    useProjectStore.setState({ projects: projects as never, activeProjectId, loaded: true })
  })
}

beforeEach(() => {
  seed([], null)
  mockLoadDeclaredWorkspace.mockReset()
  mockLoadDeclaredWorkspace.mockResolvedValue(null)
})

describe("useNewChatExecution", () => {
  it("starts in the checkout when neither the workspace nor its repository says", async () => {
    seed([{ id: "p1", name: "A", roots: [{ id: "r", path: "/repo", isPrimary: true }] }], "p1")
    const { result } = renderHook(() => useNewChatExecution())

    await waitFor(() => expect(mockLoadDeclaredWorkspace).toHaveBeenCalled())
    expect(result.current.value).toEqual({
      location: "local",
      base: { kind: "workingState" },
    })
    expect(result.current.rootDir).toBe("/repo")
    expect(mockLoadDeclaredWorkspace).toHaveBeenCalledWith(
      { roots: [{ id: "r", path: "/repo", isPrimary: true }] },
      { configRoot: "/repo" }
    )
  })

  it("takes the location and base the repository declares", async () => {
    mockLoadDeclaredWorkspace.mockResolvedValue({
      executionLocation: "managedWorktree",
      base: { kind: "remoteDefault" },
    })
    seed([{ id: "p1", name: "A", roots: [{ id: "r", path: "/repo", isPrimary: true }] }], "p1")
    const { result } = renderHook(() => useNewChatExecution())

    await waitFor(() => expect(result.current.value.location).toBe("managedWorktree"))
    expect(result.current.value.base).toEqual({ kind: "remoteDefault" })
  })

  it("lets the workspace's remembered choice outrank the declared location", async () => {
    mockLoadDeclaredWorkspace.mockResolvedValue({
      executionLocation: "managedWorktree",
      base: { kind: "remoteDefault" },
    })
    seed(
      [
        {
          id: "p1",
          name: "A",
          roots: [{ id: "r", path: "/repo", isPrimary: true }],
          defaultExecutionLocation: "local",
        },
      ],
      "p1"
    )
    const { result } = renderHook(() => useNewChatExecution())

    await waitFor(() => expect(result.current.value.base).toEqual({ kind: "remoteDefault" }))
    expect(result.current.value.location).toBe("local")
  })

  it("honours the workspace's own default", () => {
    seed(
      [
        {
          id: "p1",
          name: "A",
          roots: [{ id: "r", path: "/repo", isPrimary: true }],
          defaultExecutionLocation: "local",
        },
      ],
      "p1"
    )
    const { result } = renderHook(() => useNewChatExecution())

    expect(result.current.value.location).toBe("local")
  })

  it("keeps an override scoped to the workspace it was made in", () => {
    // Carrying a choice about one repository into another is how a conversation
    // ends up running somewhere the user never picked.
    seed(
      [
        { id: "p1", name: "A", roots: [{ id: "r1", path: "/a", isPrimary: true }] },
        { id: "p2", name: "B", roots: [{ id: "r2", path: "/b", isPrimary: true }] },
      ],
      "p1"
    )
    const { result, rerender } = renderHook(() => useNewChatExecution())

    act(() => result.current.setValue({ location: "managedWorktree", base: { kind: "localHead" } }))
    rerender()
    expect(result.current.value.location).toBe("managedWorktree")

    seed(
      [
        { id: "p1", name: "A", roots: [{ id: "r1", path: "/a", isPrimary: true }] },
        { id: "p2", name: "B", roots: [{ id: "r2", path: "/b", isPrimary: true }] },
      ],
      "p2"
    )
    rerender()
    expect(result.current.value.location).toBe("local")
    expect(result.current.value.base).toEqual({ kind: "workingState" })
    expect(result.current.rootDir).toBe("/b")
  })

  it("goes back to the primary root when the picked one leaves the workspace", () => {
    const app = { id: "app", path: "/app", isPrimary: true }
    const docs = { id: "docs", path: "/docs", isPrimary: false }
    seed([{ id: "p1", name: "A", roots: [app, docs] }], "p1")
    const { result } = renderHook(() => useNewChatExecution())
    const picked = {
      location: "local" as const,
      base: { kind: "workingState" as const },
      rootId: "docs",
      checkoutBranch: "docs-only",
    }
    act(() => result.current.setValue(picked))
    expect(result.current.value).toEqual(picked)

    seed([{ id: "p1", name: "A", roots: [app] }], "p1")

    expect(result.current.value).toEqual({ location: "local", base: { kind: "workingState" } })
  })

  it("reports no root for a rootless workspace, so callers can skip the choice", () => {
    // "Local" means nothing without a directory: the session falls back to a
    // managed workspace regardless, so offering the choice would be a lie.
    seed([{ id: "p1", name: "Default", roots: [] }], "p1")
    const { result } = renderHook(() => useNewChatExecution())

    expect(result.current.rootDir).toBeUndefined()
  })

  it("ignores a write with no active workspace rather than stranding it", () => {
    const { result, rerender } = renderHook(() => useNewChatExecution())

    act(() => result.current.setValue({ location: "managedWorktree", base: { kind: "localHead" } }))
    rerender()

    expect(result.current.value.location).toBe("local")
    expect(mockLoadDeclaredWorkspace).not.toHaveBeenCalled()
  })

  it("leaves the pick where others can read it, until the shell that shows it is gone", () => {
    seed([{ id: "p1", name: "A", roots: [{ id: "r", path: "/repo", isPrimary: true }] }], "p1")
    const { result, unmount } = renderHook(() => useNewChatExecution())
    const picked = { location: "managedWorktree" as const, base: { kind: "localHead" as const } }
    act(() => result.current.setValue(picked))
    expect(useNewChatExecutionStore.getState().pick).toEqual({ projectId: "p1", value: picked })
    unmount()
    expect(useNewChatExecutionStore.getState().pick).toBeNull()
  })
})
