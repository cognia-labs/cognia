/**
 * Frame budget for streamed output, so keystrokes are drawn without waiting.
 *
 * Ink throttles frames with es-toolkit's `throttle`, which is a debounce with
 * `maxWait`: a render requested inside the window waits a full window from its
 * own request, not the rest of the window. A streaming reply dispatches a delta
 * per token, so while it streams the window never closes and every keystroke's
 * frame waited the whole window (34 ms at Ink's default 30 fps; the `/doctor`
 * PTY run measured a 38 ms median echo, 0.1 ms of it in the key handler).
 *
 * The fix puts each budget where its updates come from. Streamed deltas are
 * merged here into at most one reducer dispatch per {@link STREAM_FRAME_MS},
 * the frame rate streaming always had, and Ink runs at {@link INK_MAX_FPS}: its
 * window is shorter than the gap between streamed frames, so most keystrokes
 * land outside it and render on the leading edge, while a stream renders no
 * more often than before.
 *
 * Only actions whose reducer concatenates are merged, and only with a pending
 * action of the same kind and target, so a merged dispatch leaves exactly the
 * state the separate ones would. Every other action first delivers what is
 * pending, so the reducer sees actions in their original order.
 */
import type { TuiAction } from "./types"

/** At most this often, a stream's deltas reach the reducer (30 commits/s). */
export const STREAM_FRAME_MS = 33

/** Ink's frame cap: its 8 ms window fits inside the gap between streamed frames. */
export const INK_MAX_FPS = 120

type MergeableAction = Extract<
  TuiAction,
  { type: "INFLIGHT_TEXT" | "INFLIGHT_THINKING" | "COMMENTARY_DELTA" | "BASH_APPEND" }
>

function isMergeable(action: TuiAction): action is MergeableAction {
  return (
    action.type === "INFLIGHT_TEXT" ||
    action.type === "INFLIGHT_THINKING" ||
    action.type === "COMMENTARY_DELTA" ||
    action.type === "BASH_APPEND"
  )
}

/** `next` appended to `pending` as one action, or undefined when they target different things. */
function merge(pending: MergeableAction, next: MergeableAction): MergeableAction | undefined {
  if (pending.type === "INFLIGHT_TEXT" && next.type === "INFLIGHT_TEXT")
    return { type: "INFLIGHT_TEXT", delta: pending.delta + next.delta }
  if (pending.type === "INFLIGHT_THINKING" && next.type === "INFLIGHT_THINKING")
    return { type: "INFLIGHT_THINKING", delta: pending.delta + next.delta }
  if (
    pending.type === "COMMENTARY_DELTA" &&
    next.type === "COMMENTARY_DELTA" &&
    pending.messageId === next.messageId
  )
    return { ...next, delta: pending.delta + next.delta }
  if (pending.type === "BASH_APPEND" && next.type === "BASH_APPEND" && pending.id === next.id)
    return { ...next, chunk: pending.chunk + next.chunk }
  return undefined
}

/** Injectable timers and clock (deterministic under test). */
export interface StreamBatcherClock {
  now: () => number
  set: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>
  clear: (handle: ReturnType<typeof setTimeout>) => void
}

const realClock: StreamBatcherClock = {
  now: () => performance.now(),
  set: (cb, ms) => setTimeout(cb, ms),
  clear: (handle) => clearTimeout(handle),
}

export interface StreamBatcher {
  /** Route one action to the reducer: merged into the pending stream frame, or after it. */
  dispatch: (action: TuiAction) => void
  /** Deliver the pending stream frame now. */
  flush: () => void
  /** Stop the timer and drop what is pending (the reducer is going away). */
  dispose: () => void
}

export function createStreamBatcher(
  target: (action: TuiAction) => void,
  clock: StreamBatcherClock = realClock,
  frameMs: number = STREAM_FRAME_MS
): StreamBatcher {
  let pending: MergeableAction | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  // When the last stream frame was delivered; -Infinity so the first delta of a
  // stream goes out at once (no added time-to-first-token).
  let lastFrameAt = -Infinity
  let disposed = false

  const disarm = () => {
    if (timer === undefined) return
    clock.clear(timer)
    timer = undefined
  }

  const deliver = () => {
    disarm()
    if (pending === undefined) return
    const action = pending
    pending = undefined
    lastFrameAt = clock.now()
    target(action)
  }

  const dispatch = (action: TuiAction) => {
    if (disposed) return
    if (!isMergeable(action)) {
      deliver()
      target(action)
      return
    }
    if (pending !== undefined) {
      const merged = merge(pending, action)
      if (merged) {
        pending = merged
        return
      }
      // A different stream (text after thinking, another shell): its order
      // relative to the pending one matters, so deliver that first.
      deliver()
    }
    pending = action
    const wait = lastFrameAt + frameMs - clock.now()
    if (wait <= 0) {
      deliver()
      return
    }
    timer = clock.set(deliver, wait)
  }

  return {
    dispatch,
    flush: deliver,
    dispose: () => {
      disposed = true
      pending = undefined
      disarm()
    },
  }
}
