/** @jest-environment jsdom */

import { renderHook } from "@testing-library/react"

const snapshot = { id: "snapshot" }
jest.mock("@/hooks/use-runtime-snapshot", () => ({ useRuntimeSnapshot: () => snapshot }))
jest.mock("@/lib/git/commands", () => ({ resolveGitOperationAvailability: jest.fn() }))

import { resolveGitOperationAvailability } from "@/lib/git/commands"

import { useGitCan } from "./use-git-can"

const availability = resolveGitOperationAvailability as unknown as jest.Mock

describe("useGitCan", () => {
  it("asks about each command on the Host connected now", () => {
    availability.mockImplementation((_snapshot, command) =>
      command === "git_stack_push"
        ? { state: "unavailable", reason: "unsupported_host" }
        : { state: "available" }
    )
    const { result } = renderHook(() => useGitCan())
    expect(result.current("git_stack_restack")).toBe(true)
    expect(result.current("git_stack_push")).toBe(false)
    expect(availability).toHaveBeenLastCalledWith(snapshot, "git_stack_push")
  })
})
