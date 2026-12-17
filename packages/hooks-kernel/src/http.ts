/**
 * HTTP hook handler runner with PII gating, timeout, and abort support.
 *
 * Posts serialized hook event payloads to configured HTTP endpoints and
 * translates 2xx JSON responses or transport failures into `HookOutcome` values.
 */

import { parseZeroExitOutput } from "./decision"
import { hookTimeoutMs } from "./command"
import { hookFailure } from "./failure"
import { gateHookPayload } from "./outbound"
import { errorMessage, type HookOutcome } from "./types"

/** Execution options passed to {@link runHttpHandler}. */
export interface RunHttpOptions {
  headers?: Record<string, string>
  /** The handler's configured `timeout`, in seconds. */
  timeout?: unknown
  payloadJson: string
  signal?: AbortSignal
  fetch?: typeof fetch
}

/**
 * Run one `http` (or legacy `webhook`) handler: POST the payload, through the
 * outbound gate ({@link gateHookPayload}), as JSON and read a 2xx body through
 * the same decision contract as a command's stdout. Never rejects: a non-2xx
 * answer, an unreachable endpoint, a timeout and a cancellation are each a
 * named failure outcome.
 */
export async function runHttpHandler(url: string, opts: RunHttpOptions): Promise<HookOutcome> {
  const gated = gateHookPayload(opts.payloadJson)
  if ("block" in gated) return { block: gated.block }
  const timeoutMs = hookTimeoutMs(opts.timeout)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const outer = opts.signal
  const onOuterAbort = () => controller.abort()
  outer?.addEventListener?.("abort", onOuterAbort, { once: true })
  try {
    if (outer?.aborted) return hookFailure.aborted()
    const init: RequestInit = {
      method: "POST",
      headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
      body: gated.body,
      signal: controller.signal,
    }
    const res = await (opts.fetch ? opts.fetch(url, init) : fetch(url, init))
    if (!res.ok) {
      // The status is final even when the server stalls or drops its error body.
      void res.body?.cancel().catch(() => {})
      return hookFailure.httpStatus(res.status)
    }
    return parseZeroExitOutput(await res.text())
  } catch (e) {
    if (outer?.aborted) return hookFailure.aborted()
    if (controller.signal.aborted) return hookFailure.timeout(timeoutMs)
    return hookFailure.network(errorMessage(e))
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener?.("abort", onOuterAbort)
  }
}
