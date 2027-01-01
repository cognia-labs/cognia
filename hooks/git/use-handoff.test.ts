/** @jest-environment jsdom */

const mockOffer = jest.fn()
jest.mock("@/lib/scm/handoff", () => ({
  HANDOFF_COMMAND: "source_control_handoff_offer",
  offerHandoff: (...args: unknown[]) => mockOffer(...args),
}))
const mockAvailability = jest.fn()
jest.mock("@/lib/runtime/operation-availability", () => ({
  ...jest.requireActual("@/lib/runtime/operation-availability"),
  resolveUserActionAvailability: (...args: unknown[]) => mockAvailability(...args),
}))
jest.mock("@/hooks/use-runtime-snapshot", () => ({ useRuntimeSnapshot: () => ({}) }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { act, renderHook } from "@testing-library/react"
import { toast } from "sonner"
import { gitTargetFromRemote } from "@/lib/git/target"
import { useGitStore } from "@/stores/git/git-store"
import { useHandoff } from "./use-handoff"

const ROOT = gitTargetFromRemote("root-1")

beforeEach(() => {
  jest.clearAllMocks()
  mockOffer.mockResolvedValue(undefined)
  mockAvailability.mockReturnValue({ state: "available", reason: "local-host" })
  act(() => useGitStore.getState().setRootDir(ROOT))
})

describe("useHandoff", () => {
  it("is there for a repository of a Host that has a window", () => {
    const { result } = renderHook(() => useHandoff())
    expect(result.current.available).toBe(true)
    expect(mockAvailability).toHaveBeenCalledWith({}, "source_control_handoff_offer")

    act(() => useGitStore.getState().setRootDir("/repo"))
    expect(result.current.available).toBe(false)

    act(() => useGitStore.getState().setRootDir(ROOT))
    mockAvailability.mockReturnValue({ state: "unsupported", reason: "operation-unavailable" })
    expect(renderHook(() => useHandoff()).result.current.available).toBe(false)
  })

  it("hands on the branch and the file that are on screen", async () => {
    act(() => {
      useGitStore.setState({ status: { branch: "main" } as never })
      useGitStore.getState().selectFile("a.ts", true)
    })
    const { result } = renderHook(() => useHandoff())
    await act(() => result.current.offer("blame"))
    expect(mockOffer).toHaveBeenCalledWith(ROOT, {
      branch: "main",
      file: { path: "a.ts", staged: true },
      tool: "blame",
    })
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(result.current.sending).toBe(false)
  })

  it("says why the computer could not be asked", async () => {
    mockOffer.mockRejectedValue(new Error("no such workspace"))
    const { result } = renderHook(() => useHandoff())
    await act(() => result.current.offer())
    expect(toast.error).toHaveBeenCalledWith(expect.any(String), {
      description: "no such workspace",
    })
    expect(toast.success).not.toHaveBeenCalled()
  })
})
