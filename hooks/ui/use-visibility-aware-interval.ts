"use client"

import { useEffect, useRef } from "react"

export interface VisibilityAwareIntervalOptions {
  /** Skip ticks while `document.hidden` is true. Defaults to `true`. */
  pauseWhenHidden?: boolean
  /** Fire one catch-up tick when the document transitions back to visible. Defaults to `false`. */
  fireOnVisible?: boolean
  /** Skip starting a new tick while an async previous tick is still pending. Defaults to `true`. */
  preventOverlap?: boolean
}

/**
 * Interval hook that pauses while the tab/window is hidden (`document.hidden`)
 * and prevents overlapping async ticks. Passing `delayMs === null` (or `<= 0`)
 * disables the timer completely without allocating a listener or interval.
 */
export function useVisibilityAwareInterval(
  callback: () => void | Promise<void>,
  delayMs: number | null,
  options: VisibilityAwareIntervalOptions = {}
): void {
  const { pauseWhenHidden = true, fireOnVisible = false, preventOverlap = true } = options
  const callbackRef = useRef(callback)

  useEffect(() => {
    callbackRef.current = callback
  }, [callback])

  useEffect(() => {
    if (delayMs === null || !Number.isFinite(delayMs) || delayMs <= 0) return

    let disposed = false
    let inFlight = false
    let wasHidden = typeof document !== "undefined" ? document.hidden : false

    const run = () => {
      if (disposed) return
      if (pauseWhenHidden && typeof document !== "undefined" && document.hidden) {
        wasHidden = true
        return
      }
      if (preventOverlap && inFlight) return
      inFlight = true
      try {
        const result = callbackRef.current()
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(result)
            .catch(() => undefined)
            .finally(() => {
              inFlight = false
            })
        } else {
          inFlight = false
        }
      } catch {
        inFlight = false
      }
    }

    const timer = window.setInterval(run, delayMs)

    const onVisibilityChange = () => {
      if (typeof document === "undefined") return
      if (document.hidden) {
        wasHidden = true
        return
      }
      if (wasHidden && fireOnVisible) {
        wasHidden = false
        run()
      } else {
        wasHidden = false
      }
    }

    if (pauseWhenHidden && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange)
    }

    return () => {
      disposed = true
      window.clearInterval(timer)
      if (pauseWhenHidden && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange)
      }
    }
  }, [delayMs, fireOnVisible, pauseWhenHidden, preventOverlap])
}
