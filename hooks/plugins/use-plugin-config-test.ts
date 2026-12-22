"use client"

/**
 * "Test connection" for a plugin's settings form: run the plugin's declared
 * `configTest` against the values on screen (`testPluginConfig`). A result
 * belongs to exactly the values it tested: editing them, switching the scope
 * or the plugin, unmounting and starting a new test all cancel a test in
 * flight and hide the last result. UI-agnostic: the result carries the
 * plugin's own message or a `code` for the UI to translate.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { testPluginConfig, type PluginConfigTestResult } from "@/lib/plugin/core/plugin-config-test"

/** What a test checks. */
export interface PluginConfigTestSubject {
  /** The values on screen, saved or not. */
  candidate: Record<string, unknown>
  /** The saved values of the same scope, which the candidate was edited from. */
  saved: Record<string, unknown>
}

export interface UsePluginConfigTest {
  /** The last finished test of these very values. */
  result: PluginConfigTestResult | null
  running: boolean
  /** A test that could not run at all (unknown plugin, no `configTest`). */
  error: unknown
  /** Resolves to the result, or null when this test was cancelled or could not run. */
  run: () => Promise<PluginConfigTestResult | null>
  cancel: () => void
}

interface Outcome {
  subjectKey: string
  result: PluginConfigTestResult | null
  error: unknown
}

export function usePluginConfigTest(
  pluginId: string,
  subject: PluginConfigTestSubject
): UsePluginConfigTest {
  const { candidate, saved } = subject
  const subjectKey = useMemo(
    () => JSON.stringify([pluginId, candidate, saved]),
    [pluginId, candidate, saved]
  )
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [active, setActive] = useState<{
    subjectKey: string
    controller: AbortController
  } | null>(null)
  const current = useRef<AbortController | null>(null)

  const abortCurrent = useCallback((why: string) => {
    current.current?.abort(new DOMException(why, "AbortError"))
    current.current = null
  }, [])

  useEffect(() => () => abortCurrent("Config test cancelled"), [subjectKey, abortCurrent])

  const cancel = useCallback(() => {
    abortCurrent("Config test cancelled")
    setActive(null)
  }, [abortCurrent])

  const run = useCallback(async (): Promise<PluginConfigTestResult | null> => {
    abortCurrent("Config test superseded")
    const controller = new AbortController()
    current.current = controller
    setActive({ subjectKey, controller })
    try {
      const result = await testPluginConfig(pluginId, candidate, {
        saved,
        signal: controller.signal,
      })
      if (current.current !== controller) return null
      setOutcome({ subjectKey, result, error: null })
      return result
    } catch (error) {
      if (!controller.signal.aborted && current.current === controller) {
        setOutcome({ subjectKey, result: null, error })
      }
      return null
    } finally {
      if (current.current === controller) current.current = null
      setActive((previous) => (previous?.controller === controller ? null : previous))
    }
  }, [pluginId, candidate, saved, subjectKey, abortCurrent])

  const shown = outcome?.subjectKey === subjectKey ? outcome : null
  return {
    result: shown?.result ?? null,
    running: active?.subjectKey === subjectKey,
    error: shown?.error ?? null,
    run,
    cancel,
  }
}
