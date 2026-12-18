"use client"

/**
 * "Test connection" for a plugin's settings form: run the plugin's declared
 * `configTest` against the values on screen (`testPluginConfig`). Starting a
 * new test cancels the previous one, and so do switching plugins and
 * unmounting. UI-agnostic: the result carries the plugin's own message or a
 * `code` for the UI to translate.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import { testPluginConfig, type PluginConfigTestResult } from "@/lib/plugin/core/plugin-config-test"

export interface UsePluginConfigTest {
  /** The last finished test of this plugin. */
  result: PluginConfigTestResult | null
  running: boolean
  /** A test that could not run at all (unknown plugin, no `configTest`). */
  error: unknown
  /** Resolves to the result, or null when this test was cancelled or could not run. */
  run: (candidate: Record<string, unknown>) => Promise<PluginConfigTestResult | null>
  cancel: () => void
  /** Forget the last result (e.g. once the person edits the form again). */
  reset: () => void
}

interface Outcome {
  pluginId: string
  result: PluginConfigTestResult | null
  error: unknown
}

export function usePluginConfigTest(pluginId: string | null | undefined): UsePluginConfigTest {
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [active, setActive] = useState<{ pluginId: string; controller: AbortController } | null>(
    null
  )
  const current = useRef<AbortController | null>(null)

  const abortCurrent = useCallback((why: string) => {
    current.current?.abort(new DOMException(why, "AbortError"))
    current.current = null
  }, [])

  // Switching plugins or unmounting cancels the test in flight.
  useEffect(() => () => abortCurrent("Config test cancelled"), [pluginId, abortCurrent])

  const cancel = useCallback(() => {
    abortCurrent("Config test cancelled")
    setActive(null)
  }, [abortCurrent])

  const run = useCallback(
    async (candidate: Record<string, unknown>): Promise<PluginConfigTestResult | null> => {
      if (!pluginId) throw new Error("usePluginConfigTest: no plugin")
      abortCurrent("Config test superseded")
      const controller = new AbortController()
      current.current = controller
      setActive({ pluginId, controller })
      try {
        const result = await testPluginConfig(pluginId, candidate, { signal: controller.signal })
        if (current.current !== controller) return null
        setOutcome({ pluginId, result, error: null })
        return result
      } catch (error) {
        if (!controller.signal.aborted && current.current === controller) {
          setOutcome({ pluginId, result: null, error })
        }
        return null
      } finally {
        if (current.current === controller) current.current = null
        setActive((previous) => (previous?.controller === controller ? null : previous))
      }
    },
    [pluginId, abortCurrent]
  )

  const reset = useCallback(() => setOutcome(null), [])

  const shown = pluginId && outcome?.pluginId === pluginId ? outcome : null
  return {
    result: shown?.result ?? null,
    running: !!pluginId && active?.pluginId === pluginId,
    error: shown?.error ?? null,
    run,
    cancel,
    reset,
  }
}
