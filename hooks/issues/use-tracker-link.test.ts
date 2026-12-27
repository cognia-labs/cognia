/** @jest-environment jsdom */

jest.mock("next-intl", () => {
  const t = (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key
  return { useTranslations: () => t }
})
const mockError = jest.fn()
const mockMessage = jest.fn()
jest.mock("sonner", () => ({
  toast: { error: (m: string) => mockError(m), message: (m: string) => mockMessage(m) },
}))
const mockResolve = jest.fn()
jest.mock("@/lib/issues/link-target", () => ({
  resolveTrackerLink: async (link: unknown) => mockResolve(link),
}))

import { act, renderHook, waitFor } from "@testing-library/react"
import type { TrackerLink } from "@/lib/issues/link-target"
import { useProjectStore } from "@/stores/project/project-store"
import { useTrackerLink } from "./use-tracker-link"

const setActive = jest.fn((id: string | null) => {
  useProjectStore.setState({ activeProjectId: id })
  return true
})

beforeEach(() => {
  jest.clearAllMocks()
  useProjectStore.setState({
    loaded: true,
    activeProjectId: "w1",
    projects: [
      { id: "w1", name: "One" },
      { id: "w2", name: "Two" },
    ] as never,
    setActiveProject: setActive,
  })
})

const follow = (initial: TrackerLink | undefined) =>
  renderHook(({ link }: { link: TrackerLink | undefined }) => useTrackerLink(link), {
    initialProps: { link: initial },
  })

describe("useTrackerLink", () => {
  it("opens the workspace that holds the row, once", async () => {
    mockResolve.mockReturnValue({ status: "found", id: "i1", workspaceId: "w2" })
    const { result, rerender } = follow({ kind: "issue", id: "i1" })
    expect(result.current).toEqual({ status: "loading" })
    await waitFor(() => expect(result.current).toEqual({ status: "found", id: "i1" }))
    expect(setActive).toHaveBeenCalledWith("w2")
    expect(mockMessage).toHaveBeenCalledWith("switched:Two")

    act(() => useProjectStore.setState({ activeProjectId: "w1" }))
    rerender({ link: { kind: "issue", id: "i1" } })
    expect(setActive).toHaveBeenCalledTimes(1)
    expect(mockResolve).toHaveBeenCalledTimes(1)
  })

  it("stays put for a row of the open workspace", async () => {
    mockResolve.mockReturnValue({ status: "found", id: "i1", workspaceId: "w1" })
    const { result } = follow({ kind: "issue", id: "i1" })
    await waitFor(() => expect(result.current.status).toBe("found"))
    expect(setActive).not.toHaveBeenCalled()
    expect(mockMessage).not.toHaveBeenCalled()
  })

  it("says why a link cannot be opened", async () => {
    mockResolve.mockReturnValueOnce({ status: "missing" })
    const { result, rerender } = follow({ kind: "project", id: "p1" })
    await waitFor(() => expect(result.current).toEqual({ status: "missing" }))
    expect(mockError).toHaveBeenLastCalledWith("missing.project")

    mockResolve.mockReturnValueOnce({ status: "found", id: "i9", workspaceId: "gone" })
    rerender({ link: { kind: "issue", id: "i9" } })
    await waitFor(() => expect(result.current).toEqual({ status: "no-access" }))
    expect(mockError).toHaveBeenLastCalledWith("noAccess")
    expect(setActive).not.toHaveBeenCalled()
  })

  it("waits for the workspaces to be read, and reads nothing without a link", async () => {
    act(() => useProjectStore.setState({ loaded: false }))
    mockResolve.mockReturnValue({ status: "found", id: "i1", workspaceId: "w2" })
    const { result, rerender } = follow(undefined)
    expect(result.current).toEqual({ status: "none" })
    rerender({ link: { kind: "issue", id: "i1" } })
    expect(mockResolve).not.toHaveBeenCalled()
    act(() => useProjectStore.setState({ loaded: true }))
    await waitFor(() => expect(result.current.status).toBe("found"))
  })
})
