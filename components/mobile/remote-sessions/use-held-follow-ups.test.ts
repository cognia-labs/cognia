/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { TURN_START_GRACE_MS, useHeldFollowUps, type HeldFollowUp } from "./use-held-follow-ups"

type Props = { streaming: boolean; offline: boolean }

function setup(initial: Props, send = jest.fn((_entry: HeldFollowUp<string>) => Promise.resolve())) {
  const onReturn = jest.fn()
  const hook = renderHook(
    ({ streaming, offline }: Props) =>
      useHeldFollowUps<string>({ streaming, offline, send, onReturn }),
    { initialProps: initial }
  )
  return { ...hook, send, onReturn }
}

it("holds messages while the turn runs and sends one per idle turn, oldest first", async () => {
  const { result, rerender, send } = setup({ streaming: true, offline: false })
  act(() => {
    result.current.hold({ text: "first", files: [] }, "last")
    result.current.hold({ text: "second", files: ["a.png"] }, "last")
  })
  expect(send).not.toHaveBeenCalled()
  expect(result.current.held.map((entry) => entry.text)).toEqual(["first", "second"])

  rerender({ streaming: false, offline: false })
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  expect(send.mock.calls[0]![0]).toMatchObject({ text: "first", files: [] })
  // Its send started the next turn: the second waits for that one to end.
  rerender({ streaming: true, offline: false })
  expect(send).toHaveBeenCalledTimes(1)
  rerender({ streaming: false, offline: false })
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  expect(send.mock.calls[1]![0]).toMatchObject({ text: "second", files: ["a.png"] })
  expect(result.current.held).toEqual([])
})

it("lets the next one go when the sent message's turn was never seen running", async () => {
  jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick"] })
  try {
    const { result, rerender, send } = setup({ streaming: true, offline: false })
    act(() => {
      result.current.hold({ text: "first", files: [] }, "last")
      result.current.hold({ text: "second", files: [] }, "last")
    })
    rerender({ streaming: false, offline: false })
    await act(async () => {})
    expect(send).toHaveBeenCalledTimes(1)
    // Still idle and the turn never showed: the second waits out the grace period.
    await act(async () => {
      jest.advanceTimersByTime(TURN_START_GRACE_MS - 1)
    })
    expect(send).toHaveBeenCalledTimes(1)
    await act(async () => {
      jest.advanceTimersByTime(1)
    })
    await act(async () => {})
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]![0]).toMatchObject({ text: "second" })
  } finally {
    jest.useRealTimers()
  }
})

it("puts a stop-and-send message ahead of the ones already held", () => {
  const { result } = setup({ streaming: true, offline: false })
  act(() => {
    result.current.hold({ text: "queued", files: [] }, "last")
    result.current.hold({ text: "now", files: [] }, "first")
  })
  expect(result.current.held.map((entry) => entry.text)).toEqual(["now", "queued"])
})

it("waits while offline", () => {
  const { result, send } = setup({ streaming: false, offline: true })
  act(() => {
    result.current.hold({ text: "later", files: [] }, "last")
  })
  expect(send).not.toHaveBeenCalled()
})

it("gives everything back to the composer when a send fails", async () => {
  const send = jest.fn((_entry: HeldFollowUp<string>) =>
    Promise.reject<void>(new Error("control lost"))
  )
  const { result, rerender, onReturn } = setup({ streaming: true, offline: false }, send)
  act(() => {
    result.current.hold({ text: "first", files: [] }, "last")
    result.current.hold({ text: "second", files: [] }, "last")
  })
  rerender({ streaming: false, offline: false })
  await waitFor(() => expect(onReturn).toHaveBeenCalledTimes(1))
  const [entries, reason] = onReturn.mock.calls[0]!
  expect(reason).toBe("failed")
  expect(entries.map((entry: HeldFollowUp<string>) => entry.text)).toEqual(["first", "second"])
  expect(result.current.held).toEqual([])
})

it("returns everything on Stop and on leaving the conversation", () => {
  const { result, onReturn, unmount } = setup({ streaming: true, offline: false })
  act(() => {
    result.current.hold({ text: "first", files: [] }, "last")
  })
  act(() => result.current.returnAll("stopped"))
  expect(onReturn).toHaveBeenLastCalledWith([expect.objectContaining({ text: "first" })], "stopped")
  expect(result.current.held).toEqual([])

  act(() => {
    result.current.hold({ text: "kept", files: [] }, "last")
  })
  unmount()
  expect(onReturn).toHaveBeenLastCalledWith([expect.objectContaining({ text: "kept" })], "closed")
})

it("drops one held message on remove", () => {
  const { result, send } = setup({ streaming: true, offline: false })
  let id = ""
  act(() => {
    id = result.current.hold({ text: "drop me", files: [] }, "last")
  })
  act(() => result.current.remove(id))
  expect(result.current.held).toEqual([])
  expect(send).not.toHaveBeenCalled()
})
