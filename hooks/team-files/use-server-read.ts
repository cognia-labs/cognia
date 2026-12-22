"use client"

/**
 * One thing read from the collaboration server for a team files dialog, kept
 * apart from how the newest try went: a list that was read stays on screen,
 * marked with when it was true, while a later read fails.
 */

import { useCallback, useEffect, useState } from "react"

import { teamFilesErrorCode } from "@/lib/team-files/files-entries"

/** One thing read from the server: its last answer, and how the newest try went. */
export interface ServerRead<T> {
  /** The last answer. Kept when a later try fails. */
  value: T | undefined
  /** When `value` arrived. */
  loadedAt: number | undefined
  /** A try is on its way. */
  pending: boolean
  /** Some try has finished, well or badly. */
  settled: boolean
  /** The newest finished try failed: its `files.errors.*` code. */
  error: string | undefined
  reload: () => void
}

/**
 * Run `load` when it changes and on `reload`. Another `load` (another file,
 * account or opening) starts from nothing, and late answers are dropped.
 * `null`: nothing to read.
 */
export function useServerRead<T>(load: (() => Promise<T>) | null): ServerRead<T> {
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<{
    load: () => Promise<T>
    attempt: number
    value?: T
    loadedAt?: number
    error?: string
  } | null>(null)
  useEffect(() => {
    if (!load) return
    let cancelled = false
    load().then(
      (value) => {
        if (!cancelled) setState({ load, attempt, value, loadedAt: Date.now() })
      },
      (error: unknown) => {
        if (cancelled) return
        setState((prev) => ({
          ...(prev?.load === load ? prev : {}),
          load,
          attempt,
          error: teamFilesErrorCode(error),
        }))
      }
    )
    return () => {
      cancelled = true
    }
  }, [load, attempt])
  const current = state !== null && state.load === load ? state : null
  const reload = useCallback(() => setAttempt((n) => n + 1), [])
  return {
    value: current?.value,
    loadedAt: current?.loadedAt,
    pending: load !== null && current?.attempt !== attempt,
    settled: current !== null,
    error: current?.error,
    reload,
  }
}
