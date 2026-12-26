/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { TURN_START_GRACE_MS, useHeldFollowUps, type HeldFollowUp } from "./use-held-follow-ups"

type Props = {
  streaming: boolean
  offline: boolean
  afterTurnOnHost?: boolean
  shown?: ReadonlySet<string>
}

function setup(initial: Props, send = jest.fn((_entry: HeldFollowUp<string>) => Promise.resolve())) {
  const onReturn = jest.fn()
  const hook = renderHook(
    ({ streaming, offline, afterTurnOnHost, shown }: Props) =>
      useHeldFollowUps<string>({
        streaming,
        offline,
        ...(afterTurnOnHost ? { afterTurnOnHost } : {}),
        ...(shown ? { isShown: (messageId: string) => shown.has(messageId) } : {}),
        send,
        onReturn,
      }),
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
  act(() => void result.current.returnAll("stopped"))
  expect(onReturn).toHaveBeenLastCalledWith([expect.objectContaining({ text: "first" })], "stopped")
  expect(result.current.held).toEqual([])

  act(() => {
    result.current.hold({ text: "kept", files: [] }, "last")
  })
  unmount()
  expect(onReturn).toHaveBeenLastCalledWith([expect.objectContaining({ text: "kept" })], "closed")
})

it("tells the caller of Stop what it gave back, in order, and nothing when it held nothing", () => {
  const { result } = setup({ streaming: true, offline: false })
  const returned: string[][] = []
  const stop = () =>
    act(() => {
      returned.push(result.current.returnAll("stopped").map((entry) => entry.text))
    })
  stop()
  act(() => {
    result.current.hold({ text: "first", files: [] }, "last")
    result.current.hold({ text: "second", files: [] }, "last")
  })
  stop()
  expect(returned).toEqual([[], ["first", "second"]])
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

describe("on a Host that holds a message until the running turn ends", () => {
  it("sends each queued message at once, one after another, and lists it until its row arrives", async () => {
    const { result, rerender, send } = setup({
      streaming: true,
      offline: false,
      afterTurnOnHost: true,
    })
    act(() => {
      result.current.hold({ text: "first", files: [] }, "last")
      result.current.hold({ text: "second", files: [] }, "last")
    })
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    expect(send.mock.calls.map(([entry]) => entry.text)).toEqual(["first", "second"])
    const [firstSent, secondSent] = send.mock.calls.map(([entry]) => entry)
    // Both wait on the Host; neither can be dropped from here.
    await waitFor(() => expect(result.current.held.every((entry) => entry.sent)).toBe(true))
    expect(result.current.held.map((entry) => entry.text)).toEqual(["first", "second"])

    rerender({
      streaming: true,
      offline: false,
      afterTurnOnHost: true,
      shown: new Set([firstSent!.messageId]),
    })
    expect(result.current.held.map((entry) => entry.text)).toEqual(["second"])
    rerender({
      streaming: false,
      offline: false,
      afterTurnOnHost: true,
      shown: new Set([firstSent!.messageId, secondSent!.messageId]),
    })
    expect(result.current.held).toEqual([])
  })

  it("keeps a message already on the Host through Stop and remove; only what it still holds comes back", async () => {
    const send = jest.fn((_entry: HeldFollowUp<string>) => Promise.resolve())
    const { result, rerender, onReturn } = setup(
      { streaming: true, offline: false, afterTurnOnHost: true },
      send
    )
    act(() => {
      result.current.hold({ text: "on the host", files: [] }, "last")
    })
    await waitFor(() => expect(result.current.held[0]?.sent).toBe(true))
    act(() => result.current.remove(result.current.held[0]!.id))
    expect(result.current.held).toHaveLength(1)

    // Offline: the next one stays on the device.
    rerender({ streaming: true, offline: true, afterTurnOnHost: true })
    act(() => {
      result.current.hold({ text: "still here", files: [] }, "last")
    })
    act(() => void result.current.returnAll("stopped"))
    expect(onReturn).toHaveBeenLastCalledWith(
      [expect.objectContaining({ text: "still here" })],
      "stopped"
    )
    expect(result.current.held.map((entry) => entry.text)).toEqual(["on the host"])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it("gives back what the device holds when a send fails, keeping what the Host has", async () => {
    let fail = false
    const send = jest.fn((_entry: HeldFollowUp<string>) =>
      fail ? Promise.reject<void>(new Error("control lost")) : Promise.resolve()
    )
    const { result, onReturn } = setup({ streaming: true, offline: false, afterTurnOnHost: true }, send)
    act(() => {
      result.current.hold({ text: "delivered", files: [] }, "last")
    })
    await waitFor(() => expect(result.current.held[0]?.sent).toBe(true))
    fail = true
    act(() => {
      result.current.hold({ text: "refused", files: [] }, "last")
    })
    await waitFor(() => expect(onReturn).toHaveBeenCalledTimes(1))
    expect(onReturn).toHaveBeenCalledWith([expect.objectContaining({ text: "refused" })], "failed")
    expect(result.current.held.map((entry) => entry.text)).toEqual(["delivered"])
  })

  describe("while a send is in flight", () => {
    function deferredSend() {
      const pending: Array<{ resolve: () => void; reject: (error: Error) => void }> = []
      const send = jest.fn(
        (_entry: HeldFollowUp<string>) =>
          new Promise<void>((resolve, reject) => pending.push({ resolve, reject }))
      )
      return { send, pending }
    }

    it("keeps it through Stop, and lists it as on the Host once the Host takes it", async () => {
      const { send, pending } = deferredSend()
      const { result, onReturn } = setup(
        { streaming: true, offline: false, afterTurnOnHost: true },
        send
      )
      act(() => {
        result.current.hold({ text: "queued", files: [] }, "last")
      })
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))

      act(() => void result.current.returnAll("stopped"))
      expect(onReturn).not.toHaveBeenCalled()
      expect(result.current.held.map((entry) => entry.text)).toEqual(["queued"])

      await act(async () => pending[0]!.resolve())
      expect(result.current.held).toEqual([expect.objectContaining({ text: "queued", sent: true })])
      expect(onReturn).not.toHaveBeenCalled()
    })

    it("gives it back once when the send fails after a Stop", async () => {
      const { send, pending } = deferredSend()
      const { result, onReturn } = setup(
        { streaming: true, offline: false, afterTurnOnHost: true },
        send
      )
      act(() => {
        result.current.hold({ text: "queued", files: [] }, "last")
      })
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      act(() => void result.current.returnAll("stopped"))

      await act(async () => pending[0]!.reject(new Error("control lost")))
      expect(onReturn).toHaveBeenCalledTimes(1)
      expect(onReturn).toHaveBeenCalledWith([expect.objectContaining({ text: "queued" })], "failed")
      expect(result.current.held).toEqual([])
    })

    it("does not drop it on remove", async () => {
      const { send, pending } = deferredSend()
      const { result } = setup({ streaming: true, offline: false, afterTurnOnHost: true }, send)
      act(() => {
        result.current.hold({ text: "queued", files: [] }, "last")
      })
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      act(() => result.current.remove(result.current.held[0]!.id))
      expect(result.current.held.map((entry) => entry.text)).toEqual(["queued"])
      // The list is told which one that is, for as long as it holds.
      expect(result.current.inFlightId).toBe(result.current.held[0]!.id)
      await act(async () => pending[0]!.resolve())
      expect(result.current.inFlightId).toBeNull()
    })

    it("leaves it to the Host on leaving the conversation, returning only a failed send", async () => {
      const { send, pending } = deferredSend()
      const { result, onReturn, unmount } = setup(
        { streaming: true, offline: false, afterTurnOnHost: true },
        send
      )
      act(() => {
        result.current.hold({ text: "queued", files: [] }, "last")
      })
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      unmount()
      expect(onReturn).not.toHaveBeenCalled()

      await act(async () => pending[0]!.reject(new Error("control lost")))
      expect(onReturn).toHaveBeenCalledTimes(1)
      expect(onReturn).toHaveBeenCalledWith([expect.objectContaining({ text: "queued" })], "failed")
    })
  })
})
