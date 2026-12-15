/** @jest-environment jsdom */
import { useReducer } from "react"
import { act, renderHook } from "@testing-library/react"

import { DEFAULT_RESOLVED_CONFIG } from "../../../config/schema"
import { bufferText } from "../../input/buffer"
import { createInitialState } from "../../state/initial"
import { tuiReducer } from "../../state/reducer"
import { useSteerQueue } from "./use-steer-queue"

/** The hook over the real reducer, so the footer mirror is checked against the queue. */
function renderWithReducer() {
  return renderHook(() => {
    const [state, dispatch] = useReducer(
      tuiReducer,
      createInitialState({ ...DEFAULT_RESOLVED_CONFIG, cwd: "/work" }, "ses")
    )
    return { state, queue: useSteerQueue(dispatch) }
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe("useSteerQueue", () => {
  it("returns null and dispatches nothing when the queue is empty", () => {
    const dispatch = jest.fn()
    const { result } = renderHook(() => useSteerQueue(dispatch))
    expect(result.current.takeSteer()).toBeNull()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("queues in order, mirrors each message to the footer, and drains them as one prompt", async () => {
    const dispatch = jest.fn()
    const { result } = renderHook(() => useSteerQueue(dispatch))
    await act(async () => {
      await Promise.all([result.current.enqueue("a"), result.current.enqueue("  b  ")])
    })
    expect(dispatch).toHaveBeenCalledWith({ type: "STEER_ENQUEUE", text: "a" })
    expect(dispatch).toHaveBeenCalledWith({ type: "STEER_ENQUEUE", text: "b" })
    expect(result.current.takeSteer()).toBe("a\nb")
    expect(dispatch).toHaveBeenLastCalledWith({ type: "STEER_CLEAR" })
    expect(result.current.takeSteer()).toBeNull()
  })

  it("ignores a blank message", async () => {
    const dispatch = jest.fn()
    const { result } = renderHook(() => useSteerQueue(dispatch))
    await act(async () => {
      await result.current.enqueue("   ")
    })
    expect(dispatch).not.toHaveBeenCalled()
    expect(result.current.takeSteer()).toBeNull()
  })

  it("reports a live steer that was accepted without queueing it", async () => {
    const dispatch = jest.fn()
    const { result } = renderHook(() => useSteerQueue(dispatch))
    let verdict: string | undefined
    await act(async () => {
      verdict = await result.current.steerOrQueue("go left", async () => true)
    })
    expect(verdict).toBe("steered")
    expect(result.current.takeSteer()).toBeNull()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("queues a refused or failing live steer", async () => {
    const dispatch = jest.fn()
    const { result } = renderHook(() => useSteerQueue(dispatch))
    const verdicts: string[] = []
    await act(async () => {
      verdicts.push(await result.current.steerOrQueue("one", async () => false))
      verdicts.push(
        await result.current.steerOrQueue("two", async () => {
          throw new Error("turn ended")
        })
      )
    })
    expect(verdicts).toEqual(["queued", "queued"])
    expect(result.current.takeSteer()).toBe("one\ntwo")
  })

  it("keeps typing order when a live steer is refused after a later message was typed (T11)", async () => {
    const dispatch = jest.fn()
    const { result } = renderHook(() => useSteerQueue(dispatch))
    const late = deferred<boolean>()
    const steer = jest.fn((text: string) =>
      text === "first" ? late.promise : Promise.resolve(true)
    )
    let first!: Promise<string>
    let second!: Promise<string>
    act(() => {
      first = result.current.steerOrQueue("first", steer)
      second = result.current.steerOrQueue("second", steer)
    })
    expect(result.current.pending()).toBe(true)
    await act(async () => {
      late.resolve(false)
      await Promise.all([first, second])
    })
    // "second" waited for "first", then did not steer live past the queued one.
    expect(await first).toBe("queued")
    expect(await second).toBe("queued")
    expect(steer).toHaveBeenCalledTimes(1)
    expect(result.current.takeSteer()).toBe("first\nsecond")
    expect(result.current.pending()).toBe(false)
  })

  it("queues a plain message behind a live steer still waiting for its answer", async () => {
    const dispatch = jest.fn()
    const { result } = renderHook(() => useSteerQueue(dispatch))
    const late = deferred<boolean>()
    let done!: Promise<unknown>
    act(() => {
      done = Promise.all([
        result.current.steerOrQueue("steer", () => late.promise),
        result.current.enqueue("queued"),
      ])
    })
    expect(result.current.takeSteer()).toBeNull()
    await act(async () => {
      late.resolve(false)
      await done
    })
    expect(result.current.takeSteer()).toBe("steer\nqueued")
  })

  it("settles once every verdict is in", async () => {
    const dispatch = jest.fn()
    const { result } = renderHook(() => useSteerQueue(dispatch))
    const late = deferred<boolean>()
    let settled = false
    act(() => {
      void result.current.steerOrQueue("x", () => late.promise)
      void result.current.settled().then(() => {
        settled = true
      })
    })
    await act(async () => {})
    expect(settled).toBe(false)
    await act(async () => {
      late.resolve(false)
      await result.current.settled()
    })
    expect(settled).toBe(true)
    expect(result.current.takeSteer()).toBe("x")
  })

  it("drops the queue and every pending verdict on reset, so a late refusal cannot reach the new conversation", async () => {
    const dispatch = jest.fn()
    const { result } = renderHook(() => useSteerQueue(dispatch))
    const late = deferred<boolean>()
    let verdict!: Promise<string>
    let waiting!: Promise<void>
    await act(async () => {
      await result.current.enqueue("old")
    })
    act(() => {
      verdict = result.current.steerOrQueue("followup", () => late.promise)
      waiting = result.current.settled()
    })
    act(() => result.current.reset())
    // The wait for the old verdicts ends with the reset, not with their answer.
    await act(async () => {
      await waiting
    })
    expect(result.current.pending()).toBe(false)
    expect(result.current.takeSteer()).toBeNull()
    dispatch.mockClear()
    await act(async () => {
      late.resolve(false)
      await verdict
    })
    expect(await verdict).toBe("dropped")
    expect(dispatch).not.toHaveBeenCalled()
    expect(result.current.takeSteer()).toBeNull()
  })

  it("drops a message still waiting behind the chain when the conversation is reset", async () => {
    const dispatch = jest.fn()
    const { result } = renderHook(() => useSteerQueue(dispatch))
    const late = deferred<boolean>()
    let queued!: Promise<string>
    act(() => {
      void result.current.steerOrQueue("first", () => late.promise)
      queued = result.current.enqueue("second")
    })
    act(() => result.current.reset())
    await act(async () => {
      late.resolve(false)
      await queued
    })
    expect(await queued).toBe("dropped")
    expect(result.current.takeSteer()).toBeNull()
  })

  describe("editing the queue (G01)", () => {
    async function queued(...texts: string[]) {
      const view = renderWithReducer()
      await act(async () => {
        await Promise.all(texts.map((text) => view.result.current.queue.enqueue(text)))
      })
      return view
    }

    it("recalls the newest message into the composer and keeps the mirror in step", async () => {
      const { result } = await queued("first", "second")
      let recalled = false
      act(() => {
        recalled = result.current.queue.recall()
      })
      expect(recalled).toBe(true)
      expect(result.current.queue.steerRef.current).toEqual(["first"])
      expect(result.current.state.steerQueue).toEqual(["first"])
      expect(bufferText(result.current.state.input.buffer)).toBe("second")
      // The drain now sends only what is still queued.
      act(() => {
        expect(result.current.queue.takeSteer()).toBe("first")
      })
      expect(result.current.state.steerQueue).toEqual([])
    })

    it("recalls and deletes a chosen row only while it still holds the text shown", async () => {
      const { result } = await queued("a", "b", "c")
      act(() => {
        expect(result.current.queue.remove(1, "b")).toBe(true)
      })
      expect(result.current.queue.steerRef.current).toEqual(["a", "c"])
      expect(result.current.state.steerQueue).toEqual(["a", "c"])
      // Row 1 is "c" now: an edit aimed at the old row must not hit it.
      act(() => {
        expect(result.current.queue.remove(1, "b")).toBe(false)
        expect(result.current.queue.recall(1, "b")).toBe(false)
      })
      expect(result.current.state.steerQueue).toEqual(["a", "c"])
      act(() => {
        expect(result.current.queue.recall(0, "a")).toBe(true)
      })
      expect(result.current.state.steerQueue).toEqual(["c"])
      expect(bufferText(result.current.state.input.buffer)).toBe("a")
    })

    it("does nothing once the drain took the queue", async () => {
      const dispatch = jest.fn()
      const { result } = renderHook(() => useSteerQueue(dispatch))
      await act(async () => {
        await result.current.enqueue("late")
      })
      expect(result.current.takeSteer()).toBe("late")
      dispatch.mockClear()
      expect(result.current.recall()).toBe(false)
      expect(result.current.remove(0)).toBe(false)
      result.current.clear()
      expect(dispatch).not.toHaveBeenCalled()
    })

    it("clears every queued message without sending it", async () => {
      const { result } = await queued("x", "y")
      act(() => result.current.queue.clear())
      expect(result.current.state.steerQueue).toEqual([])
      expect(result.current.queue.takeSteer()).toBeNull()
      expect(bufferText(result.current.state.input.buffer)).toBe("")
    })
  })
})
