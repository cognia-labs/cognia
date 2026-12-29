"use client"

import { useCallback, useEffect, useState, useSyncExternalStore } from "react"

import {
  currentEnvironmentHostScopeKey,
  subscribeEnvironmentHostChange,
} from "@/lib/project-environment/host-route"
import type { EnvironmentForecast } from "@/lib/sandbox/run-forecast"
import { onSandboxInstances, watchPlacements } from "@/lib/sandbox/run-result"
import { parseInvokeError } from "@/lib/tauri/command-error"
import {
  environmentForecast,
  type EnvironmentForecastRequest,
} from "@/lib/workspace/environment-forecast"

/** How long settings have to rest before the Host is asked about them again. */
const SETTLE_MS = 300

export interface EnvironmentForecastState {
  /** The newest answer about `subject`, kept while a newer one is on its way. */
  forecast?: EnvironmentForecast
  loading: boolean
  /** Why the Host did not answer the last question. */
  error?: string
  refresh(): void
}

interface Answer {
  subject: string
  key: string
  forecast?: EnvironmentForecast
  error?: string
}

/**
 * What the next run would do, from the Host that would run it. `subject` names
 * what is asked about: an answer about something else, or from another Host, is
 * never shown. A null request asks nothing and keeps the last answer. A new
 * `version` asks again.
 */
export function useEnvironmentForecast(
  subject: string,
  request: EnvironmentForecastRequest | null,
  version = ""
): EnvironmentForecastState {
  const host = useSyncExternalStore(
    subscribeEnvironmentHostChange,
    currentEnvironmentHostScopeKey,
    () => "local"
  )
  const [attempt, setAttempt] = useState(0)
  const [answer, setAnswer] = useState<Answer>()
  const about = `${host}\0${subject}`
  const asked = request && JSON.stringify(request)
  const key = `${about}\0${asked}\0${attempt}\0${version}`
  const known = answer?.subject === about ? answer : undefined
  const settles = known !== undefined && request?.draft !== undefined

  useEffect(() => {
    if (asked === null) return
    let stopped = false
    const ask = async () => {
      let next: Pick<Answer, "forecast" | "error">
      try {
        next = { forecast: await environmentForecast(JSON.parse(asked)) }
      } catch (cause) {
        next = { error: parseInvokeError(cause).message }
      }
      if (!stopped) setAnswer({ subject: about, key, ...next })
    }
    const timer = settles ? setTimeout(() => void ask(), SETTLE_MS) : void ask()
    return () => {
      stopped = true
      clearTimeout(timer ?? undefined)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` holds `about` and `asked`; `settles` only times the question
  }, [key])

  const refresh = useCallback(() => setAttempt((count) => count + 1), [])
  // A Docker that was started meanwhile changes the answer.
  useEffect(() => {
    window.addEventListener("focus", refresh)
    return () => window.removeEventListener("focus", refresh)
  }, [refresh])
  // Settings being edited also ask what runs now.
  const edited = request?.draft !== undefined
  useEffect(() => {
    if (!edited) return
    // Without the reports the answer is only as new as the last question.
    void watchPlacements().catch(() => undefined)
    return onSandboxInstances(refresh)
  }, [edited, refresh])

  return {
    ...(known?.forecast && { forecast: known.forecast }),
    ...(known?.error !== undefined && { error: known.error }),
    loading: asked !== null && known?.key !== key,
    refresh,
  }
}
