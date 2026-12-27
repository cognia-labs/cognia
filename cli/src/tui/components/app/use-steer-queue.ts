import { useCallback, useMemo, useRef } from "react"
import type { Dispatch, MutableRefObject } from "react"
import type { TuiAction } from "../../state/types"

/** What became of one message typed while a turn ran. */
export type SteerVerdict = "steered" | "queued" | "dropped"

export interface SteerQueue {
  /**
   * The queued `btw` messages, oldest first. This ref is the queue itself;
   * `state.steerQueue` only mirrors it for the footer. The async goal/loop
   * driver and the turn-boundary drain read it here because component state is
   * only the snapshot of the render that created their closure.
   */
  steerRef: MutableRefObject<string[]>
  /** Drain the queue into one prompt (null when empty) and clear the footer. */
  takeSteer: () => string | null
  /**
   * Withdraw queued message `index` (default: the newest) into the composer for
   * editing. `expected` is the text the caller showed for that row: when the
   * queue moved on since (the drain took it), nothing happens. Returns whether
   * a message was recalled.
   */
  recall: (index?: number, expected?: string) => boolean
  /** Delete queued message `index`, guarded by `expected` like {@link recall}. */
  remove: (index: number, expected?: string) => boolean
  /** Discard every queued message without sending it. */
  clear: () => void
  /**
   * Try to steer the running turn live; if it is not accepted, queue the text
   * for the next turn boundary. Verdicts are applied in typing order: a message
   * waits for every earlier one, and never steers live past a queued one.
   */
  steerOrQueue: (text: string, steer: (text: string) => Promise<boolean>) => Promise<SteerVerdict>
  /** Queue the text for the next turn boundary, after every earlier message. */
  enqueue: (text: string) => Promise<SteerVerdict>
  /** Whether a message typed in this conversation still waits for its verdict. */
  pending: () => boolean
  /** Resolves once every message so far has its verdict, or the queue was reset. */
  settled: () => Promise<void>
  /**
   * The conversation was replaced (RESET). Its queue and every verdict still
   * pending are dropped: a late steer answer must not queue its text into the
   * new conversation.
   */
  reset: () => void
}

/**
 * The `btw` queue for messages typed while a turn or a goal/loop run is in
 * flight. A live steer (`session.steer`) answers asynchronously and may fail
 * after the turn already ended, so every message takes its place in one chain
 * when it is typed and its verdict is applied in that order. That keeps a late
 * refusal from landing behind a message typed after it.
 */
export function useSteerQueue(dispatch: Dispatch<TuiAction>): SteerQueue {
  const steerRef = useRef<string[]>([])
  const chainRef = useRef<Promise<void>>(Promise.resolve())
  // Pending verdicts of the current conversation; replaced on reset, so an old
  // steer still waiting for its answer no longer counts.
  const pendingRef = useRef(new Set<symbol>())
  const epochRef = useRef(0)
  const resetSignalRef = useRef(createSignal())

  const push = useCallback(
    (text: string) => {
      const trimmed = text.trim()
      if (!trimmed) return
      steerRef.current = [...steerRef.current, trimmed]
      dispatch({ type: "STEER_ENQUEUE", text: trimmed })
    },
    [dispatch]
  )

  const schedule = useCallback(
    (decide: (live: () => boolean) => Promise<SteerVerdict> | SteerVerdict) => {
      const epoch = epochRef.current
      const live = () => epochRef.current === epoch
      const token = Symbol("steer")
      const pending = pendingRef.current
      pending.add(token)
      const verdict = chainRef.current
        .then(() => (live() ? decide(live) : ("dropped" as const)))
        .finally(() => pending.delete(token))
      chainRef.current = verdict.then(
        () => undefined,
        () => undefined
      )
      return verdict
    },
    []
  )

  const steerOrQueue = useCallback(
    (text: string, steer: (text: string) => Promise<boolean>) =>
      schedule(async (live) => {
        if (steerRef.current.length === 0) {
          const delivered = await steer(text).catch(() => false)
          if (!live()) return "dropped"
          if (delivered) return "steered"
        }
        push(text)
        return "queued"
      }),
    [push, schedule]
  )

  const enqueue = useCallback(
    (text: string) => {
      // No pending live-steer verdict can precede this line. Make it visible
      // synchronously so a disconnect in the same frame can recover it.
      if (pendingRef.current.size === 0) {
        push(text)
        return Promise.resolve("queued" as const)
      }
      return schedule(() => {
        push(text)
        return "queued"
      })
    },
    [push, schedule]
  )

  const clear = useCallback(() => {
    if (steerRef.current.length === 0) return
    steerRef.current = []
    dispatch({ type: "STEER_CLEAR" })
  }, [dispatch])

  const takeSteer = useCallback((): string | null => {
    if (steerRef.current.length === 0) return null
    const joined = steerRef.current.join("\n")
    clear()
    return joined
  }, [clear])

  // The ref is the queue, so an edit is checked and applied here first; the
  // reducer action only mirrors it (and, for a recall, fills the composer).
  const withdraw = useCallback(
    (index: number, expected: string | undefined, action: "STEER_RECALL" | "STEER_REMOVE") => {
      const queue = steerRef.current
      if (!Number.isInteger(index) || index < 0 || index >= queue.length) return false
      if (expected !== undefined && queue[index] !== expected) return false
      steerRef.current = queue.filter((_, i) => i !== index)
      dispatch({ type: action, index })
      return true
    },
    [dispatch]
  )
  const recall = useCallback(
    (index?: number, expected?: string) =>
      withdraw(index ?? steerRef.current.length - 1, expected, "STEER_RECALL"),
    [withdraw]
  )
  const remove = useCallback(
    (index: number, expected?: string) => withdraw(index, expected, "STEER_REMOVE"),
    [withdraw]
  )

  const pending = useCallback(() => pendingRef.current.size > 0, [])
  const settled = useCallback(
    () => Promise.race([chainRef.current, resetSignalRef.current.promise]),
    []
  )
  const reset = useCallback(() => {
    epochRef.current += 1
    steerRef.current = []
    chainRef.current = Promise.resolve()
    pendingRef.current = new Set()
    resetSignalRef.current.resolve()
    resetSignalRef.current = createSignal()
  }, [])

  return useMemo(
    () => ({
      steerRef,
      takeSteer,
      recall,
      remove,
      clear,
      steerOrQueue,
      enqueue,
      pending,
      settled,
      reset,
    }),
    [takeSteer, recall, remove, clear, steerOrQueue, enqueue, pending, settled, reset]
  )
}

function createSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
