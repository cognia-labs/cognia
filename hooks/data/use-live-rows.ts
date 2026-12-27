"use client"

import { useLiveQuery } from "dexie-react-hooks"

/** What a guarded read answered: its rows, or why it could not be read. */
export interface LiveRows<T> {
  rows: readonly T[]
  /** What the read threw, or `null`. */
  error: unknown
}

type Answer<T> = LiveRows<T> & { active: boolean }

const NO_ROWS: readonly never[] = []
const IDLE: Answer<never> = { active: false, rows: NO_ROWS, error: null }

/** Dexie re-runs a query that ended like this, so it is still a pending read. */
const RETRIED_BY_DEXIE = new Set(["DatabaseClosedError", "AbortError"])

/**
 * A Dexie list for a surface that shows several of them side by side.
 *
 * `useLiveQuery` throws a failed read into the render, which takes down every
 * other list with it. Here the failure is part of the answer, so the caller can
 * name what failed and keep the rest.
 *
 * `undefined` until the current request has answered. `useLiveQuery` keeps
 * returning the previous result when its deps change, and the idle one is an
 * empty list: returned as is, a read that just started would say "nothing here".
 */
export function useLiveRows<T>(
  active: boolean,
  read: () => Promise<readonly T[]>
): LiveRows<T> | undefined {
  const answer = useLiveQuery<Answer<T>>(async () => {
    if (!active) return IDLE
    try {
      return { active, rows: await read(), error: null }
    } catch (error) {
      if (RETRIED_BY_DEXIE.has((error as { name?: string } | null)?.name ?? "")) throw error
      return { active, rows: NO_ROWS, error }
    }
  }, [active])
  return answer?.active === active ? answer : undefined
}
