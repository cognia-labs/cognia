"use client"

// A render-stable "now" for pet states with edges in time (care pause windows,
// a focus session's end). Rendering reads this value instead of the clock, and
// the hook moves it forward once, just after the next edge, by arming a single
// timer for that edge (re-armed in steps a timeout can hold). These spans run
// for minutes to weeks, so nothing ticks in between.

import { useEffect, useState } from "react"

/** The longest delay `setTimeout` honours (2^31 - 1 ms, about 24.8 days). */
const MAX_TIMEOUT_MS = 2_147_483_647

/** Settle a little after the edge so the state read at it is past it. */
const EDGE_SLACK_MS = 50

export function usePetNow(edges: readonly number[]): number {
  const [nowMs, setNowMs] = useState(() => Date.now())
  let next = Number.POSITIVE_INFINITY
  for (const edge of edges) {
    if (Number.isFinite(edge) && edge > nowMs && edge < next) next = edge
  }

  useEffect(() => {
    if (!Number.isFinite(next)) return
    // An edge already behind the real clock (but ahead of the rendered
    // `nowMs`, e.g. a pause that just started) settles on the next tick.
    const delay = Math.min(Math.max(next - Date.now(), 0) + EDGE_SLACK_MS, MAX_TIMEOUT_MS)
    const timer = setTimeout(() => setNowMs(Date.now()), delay)
    return () => clearTimeout(timer)
  }, [next, nowMs])

  return nowMs
}
