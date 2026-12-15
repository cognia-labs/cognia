/**
 * @jest-environment node
 */
import {
  createStreamBatcher,
  INK_MAX_FPS,
  STREAM_FRAME_MS,
  type StreamBatcherClock,
} from "./stream-batcher"
import { createInitialState } from "./initial"
import { tuiReducer } from "./reducer"
import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"
import type { TuiAction, TuiState } from "./types"

/** A manual clock: `advance` moves time and fires the timers that came due. */
function manualClock() {
  let now = 0
  let next = 1
  const timers = new Map<number, { at: number; cb: () => void }>()
  const clock: StreamBatcherClock = {
    now: () => now,
    set: (cb, ms) => {
      const id = next++
      timers.set(id, { at: now + ms, cb })
      return id as unknown as ReturnType<typeof setTimeout>
    },
    clear: (handle) => {
      timers.delete(handle as unknown as number)
    },
  }
  const advance = (ms: number) => {
    now += ms
    for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at > now) continue
      timers.delete(id)
      timer.cb()
    }
  }
  return { clock, advance, pending: () => timers.size }
}

const text = (delta: string): TuiAction => ({ type: "INFLIGHT_TEXT", delta })
const thinking = (delta: string): TuiAction => ({ type: "INFLIGHT_THINKING", delta })

describe("createStreamBatcher", () => {
  it("keeps Ink's frame window shorter than the gap between streamed frames", () => {
    expect(1000 / INK_MAX_FPS).toBeLessThan(STREAM_FRAME_MS / 2)
  })

  it("sends a stream's first delta at once, then one merged delta per frame", () => {
    const { clock, advance } = manualClock()
    const sent: TuiAction[] = []
    const batcher = createStreamBatcher((a) => sent.push(a), clock)
    batcher.dispatch(text("a"))
    expect(sent).toEqual([text("a")])
    advance(5)
    batcher.dispatch(text("b"))
    advance(5)
    batcher.dispatch(text("c"))
    expect(sent).toHaveLength(1)
    advance(STREAM_FRAME_MS - 10)
    expect(sent).toEqual([text("a"), text("bc")])
    // A delta after a quiet frame goes out at once again.
    advance(STREAM_FRAME_MS)
    batcher.dispatch(text("d"))
    expect(sent.at(-1)).toEqual(text("d"))
  })

  it("delivers what is pending before any other action, keeping the order", () => {
    const { clock, advance, pending } = manualClock()
    const sent: TuiAction[] = []
    const batcher = createStreamBatcher((a) => sent.push(a), clock)
    batcher.dispatch(text("a"))
    advance(1)
    batcher.dispatch(text("b"))
    batcher.dispatch({ type: "TURN_COMMIT", result: { text: "ab" } } as TuiAction)
    expect(sent.map((a) => a.type)).toEqual(["INFLIGHT_TEXT", "INFLIGHT_TEXT", "TURN_COMMIT"])
    expect(sent[1]).toEqual(text("b"))
    expect(pending()).toBe(0)
  })

  it("never merges across kinds or targets", () => {
    const { clock, advance } = manualClock()
    const sent: TuiAction[] = []
    const batcher = createStreamBatcher((a) => sent.push(a), clock)
    batcher.dispatch(thinking("t0"))
    advance(1)
    batcher.dispatch(thinking("t1"))
    batcher.dispatch(text("x"))
    batcher.dispatch({ type: "BASH_APPEND", chunk: "1", id: "a" })
    batcher.dispatch({ type: "BASH_APPEND", chunk: "2", id: "b" })
    batcher.dispatch({
      type: "COMMENTARY_DELTA",
      eventId: "e1",
      messageId: "m1",
      delta: "c1",
      done: false,
    })
    batcher.dispatch({
      type: "COMMENTARY_DELTA",
      eventId: "e2",
      messageId: "m1",
      delta: "c2",
      done: true,
    })
    batcher.flush()
    expect(sent).toEqual([
      thinking("t0"),
      thinking("t1"),
      text("x"),
      { type: "BASH_APPEND", chunk: "1", id: "a" },
      { type: "BASH_APPEND", chunk: "2", id: "b" },
      { type: "COMMENTARY_DELTA", eventId: "e2", messageId: "m1", delta: "c1c2", done: true },
    ])
  })

  it("leaves the reducer in exactly the state the separate deltas would", () => {
    const { clock, advance } = manualClock()
    const actions: TuiAction[] = [
      { type: "TURN_START", prompt: "q" } as TuiAction,
      thinking("let me "),
      thinking("think"),
      text("Hello"),
      text(", "),
      text("world"),
      { type: "BASH_APPEND", chunk: "out" },
      text("!"),
    ]
    const initial = createInitialState({ ...DEFAULT_RESOLVED_CONFIG, cwd: "/work" }, "s", true, [])
    const direct = actions.reduce<TuiState>(tuiReducer, initial)
    let batched = initial
    const batcher = createStreamBatcher((a) => {
      batched = tuiReducer(batched, a)
    }, clock)
    for (const action of actions) {
      batcher.dispatch(action)
      advance(2)
    }
    batcher.flush()
    expect(batched.inflight).toEqual(direct.inflight)
    expect(batched.cells.map(({ id: _id, ...cell }) => cell)).toEqual(
      direct.cells.map(({ id: _id, ...cell }) => cell)
    )
  })

  it("drops what is pending once disposed and ignores later dispatches", () => {
    const { clock, advance, pending } = manualClock()
    const sent: TuiAction[] = []
    const batcher = createStreamBatcher((a) => sent.push(a), clock)
    batcher.dispatch(text("a"))
    advance(1)
    batcher.dispatch(text("b"))
    batcher.dispose()
    expect(pending()).toBe(0)
    batcher.dispatch(text("c"))
    advance(STREAM_FRAME_MS)
    expect(sent).toEqual([text("a")])
  })
})
