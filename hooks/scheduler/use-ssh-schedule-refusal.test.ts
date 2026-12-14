/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { SSH_WORKSPACE_SCHEDULE_REFUSAL } from "@/lib/scheduler/ssh-workspace-schedule"
import { useSshScheduleRefusal } from "./use-ssh-schedule-refusal"

const binding = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }

describe("useSshScheduleRefusal", () => {
  it("names the refused sheet and the binding its payload targets", async () => {
    const target = jest.fn(async () => ({ binding, sessionId: "remote" }))
    const { result } = renderHook(() => useSshScheduleRefusal({ target }))
    await act(() =>
      result.current.note(
        "edit",
        { prompt: "hi", sessionId: "remote" },
        SSH_WORKSPACE_SCHEDULE_REFUSAL
      )
    )
    expect(result.current.refusal).toEqual({ sheet: "edit", binding })
    expect(target).toHaveBeenCalledWith({ prompt: "hi", sessionId: "remote" })
    act(() => result.current.clear())
    expect(result.current.refusal).toBeNull()
  })

  it("recognises the refusal inside a longer message, and nothing else", async () => {
    const target = jest.fn(async () => ({ binding }))
    const { result } = renderHook(() => useSshScheduleRefusal({ target }))
    await act(() =>
      result.current.note("create", {}, `Host refused the write: ${SSH_WORKSPACE_SCHEDULE_REFUSAL}`)
    )
    expect(result.current.refusal).toEqual({ sheet: "create", binding })
    await act(() =>
      result.current.note("create", {}, "Agents are not allowed to manage your schedule.")
    )
    expect(result.current.refusal).toBeNull()
    await act(() => result.current.note("create", {}, null))
    expect(result.current.refusal).toBeNull()
    expect(target).toHaveBeenCalledTimes(1)
  })

  it("draws nothing when the binding cannot be read here", async () => {
    const { result } = renderHook(() => useSshScheduleRefusal({ target: async () => null }))
    await act(() => result.current.note("create", {}, SSH_WORKSPACE_SCHEDULE_REFUSAL))
    expect(result.current.refusal).toBeNull()
  })

  it("lets a clear outrank a lookup still in flight", async () => {
    let resolve: (value: { binding: typeof binding }) => void = () => undefined
    const target = jest.fn(
      () =>
        new Promise<{ binding: typeof binding }>((done) => {
          resolve = done
        })
    )
    const { result } = renderHook(() => useSshScheduleRefusal({ target }))
    let pending: Promise<void> = Promise.resolve()
    act(() => {
      pending = result.current.note("create", {}, SSH_WORKSPACE_SCHEDULE_REFUSAL)
    })
    act(() => result.current.clear())
    await act(async () => {
      resolve({ binding })
      await pending
    })
    expect(result.current.refusal).toBeNull()
  })
})
