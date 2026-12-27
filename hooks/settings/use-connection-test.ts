"use client"

// Shared "test connection" state machine for provider settings dialogs.
// `QuickAddProviderDialog` and `CustomProviderDialog` each used to hand-roll
// their own `testing`/`testResult` state around
// `testCustomProviderConnectionByProtocol`, collapsing the richer
// `ApiTestResult` (latency, message, the "limited" outcome) down to a bare
// `"success" | "error"` string. This hook centralizes that so both surfaces
// show consistent detail and the AI SDK's the "limited" outcome isn't lost.

import { useCallback, useRef, useState } from "react"
import type { ApiProtocol } from "@cognia/provider-types"
import {
  testCustomProviderConnectionByProtocol,
  type ApiTestResult,
} from "@/lib/ai/infrastructure/api-test"

export interface UseConnectionTestResult {
  testing: boolean
  result: ApiTestResult | null
  /**
   * Run the test; also returns the result for callers that need it inline, or
   * null when `reset` was called meanwhile: the answer is about a connection
   * the form no longer describes, and it is not shown.
   * `model` is required by Anthropic-wire hosts, which probe with a real
   * request — omitting it falls back to a Claude model that only Anthropic has.
   */
  test: (
    baseURL: string,
    apiKey: string,
    protocol: ApiProtocol,
    model?: string,
    /** The static headers being edited; the probe must send what the chat sends. */
    customHeaders?: Record<string, string>
  ) => Promise<ApiTestResult | null>
  /**
   * Drop the last result and the pending one. Call it on every edit of a field
   * the test sends, or a badge earned by another configuration stays.
   */
  reset: () => void
}

export function useConnectionTest(providerId?: string): UseConnectionTestResult {
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<ApiTestResult | null>(null)
  /** Counts the configurations the form has described. */
  const configuration = useRef(0)

  const test = useCallback(
    async (
      baseURL: string,
      apiKey: string,
      protocol: ApiProtocol,
      model?: string,
      customHeaders?: Record<string, string>
    ) => {
      const tested = configuration.current
      setTesting(true)
      setResult(null)
      const r = await testCustomProviderConnectionByProtocol(
        baseURL,
        apiKey,
        protocol,
        model,
        customHeaders && Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
        ...(providerId ? [providerId] : [])
      )
      if (configuration.current !== tested) return null
      setResult(r)
      setTesting(false)
      return r
    },
    [providerId]
  )

  const reset = useCallback(() => {
    configuration.current += 1
    setResult(null)
    setTesting(false)
  }, [])

  return { testing, result, test, reset }
}
