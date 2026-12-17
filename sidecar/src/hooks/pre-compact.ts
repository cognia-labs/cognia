/**
 * Renderer RPC query and validation for PreCompact lifecycle hook decisions.
 */

import { errorMessage } from "./kernel/types.ts"
/** Session and token context forwarded to renderer PreCompact hooks. */
export interface PreCompactContext {
  sessionId: string
  messageCount: number
  tokenCount: number
}
/** Validated allow/block decision and optional summary guidance returned by PreCompact hooks. */
export interface PreCompactDecision {
  skip: boolean
  contextToInject: string | undefined
  source: "plugin" | "fallback"
}
export interface PreCompactRequest {
  hookId: string
  payload: PreCompactContext
  timeoutMs?: number
}
export interface PreCompactOptions {
  log?: (level: string, message: string) => void
  pluginHookBridge?: (request: PreCompactRequest) => Promise<unknown>
}

/**
 * Dynamic compaction seam — wires the renderer's `dispatchPreCompact` plugin
 * hook result into the sidecar's compaction path. The sidecar (where
 * compaction runs) cannot import `lib/`, so the decision crosses the wire.
 *
 * ## Protocol
 *
 * It rides the same renderer round-trip the `{ type: "plugin" }` hook handler
 * uses (`./plugin-hook-exec.ts`); `host_rpc` cannot carry it, because Rust
 * answers that frame itself and never forwards it to the renderer:
 *   1. sidecar emits { type: "plugin_hook_exec", sessionId, execId,
 *      pluginId: "*", hookId: "onPreCompact", payload }
 *   2. Rust's default branch forwards it on SIDECAR_EVENT (no special case)
 *   3. the renderer dispatches to every plugin and answers
 *   4. Rust writes { type: "plugin_hook_response", … } to the sidecar stdin
 *   5. sidecar reads the result: skip the compaction, or carry the injected
 *      context into the summary
 *
 * Wire params match the existing `PreCompactContext`:
 *   { sessionId, messageCount, tokenCount }
 *
 * Wire result matches the existing `PreCompactResult`:
 *   { skipCompaction?, contextToInject? }
 *
 * Fallback: when the bridge times out, errors, or is absent (headless), the
 * compaction proceeds as configured: the plugin decision is NEVER required
 * for compaction to proceed.
 */

// The timeout for the pre-compact host callback. Plugins that take too long
// lose their vote rather than blocking the model turn indefinitely.
export const PRE_COMPACT_TIMEOUT_MS = 5_000

/** Max length for injected context (prevents plugin abuse / unbounded growth). */
const MAX_INJECT_LENGTH = 4096

/**
 * Validate and clamp a PreCompactResult from the host_rpc callback.
 * Returns a safe decision object regardless of what the plugin returned.
 *
 * @param {unknown} raw
 * @returns {PreCompactDecision}
 */
export function validatePreCompactResult(raw: unknown): PreCompactDecision {
  const fallback: PreCompactDecision = {
    skip: false,
    contextToInject: undefined,
    source: "fallback",
  }
  if (!raw || typeof raw !== "object") return fallback

  const result = raw as Record<string, unknown>
  const skip = result.skipCompaction === true
  let contextToInject: string | undefined
  if (typeof result.contextToInject === "string" && result.contextToInject.length > 0) {
    contextToInject = result.contextToInject.slice(0, MAX_INJECT_LENGTH)
  }
  return { skip, contextToInject, source: "plugin" }
}

/**
 * Call the host's preCompact hook and return the decision.
 * Falls back gracefully on timeout, error, or unavailability.
 *
 * @param {PreCompactContext} context
 * @param {{ log?: (level: string, msg: string) => void, pluginHookBridge?: (req: {hookId: string, payload: unknown, timeoutMs?: number}) => Promise<unknown> }} [opts]
 * @returns {Promise<PreCompactDecision>}
 */
export async function queryPreCompactDecision(
  context: PreCompactContext,
  opts: PreCompactOptions = {}
): Promise<PreCompactDecision> {
  const log = opts.log ?? (() => {})
  const fallback: PreCompactDecision = {
    skip: false,
    contextToInject: undefined,
    source: "fallback",
  }

  // The renderer bridge is supplied through `opts`; without it (headless, or a
  // rail with no renderer) compaction proceeds as configured.
  const bridge = opts.pluginHookBridge
  if (typeof bridge !== "function") {
    return fallback
  }

  try {
    const raw = await bridge({
      hookId: "onPreCompact",
      payload: context,
      timeoutMs: PRE_COMPACT_TIMEOUT_MS,
    })
    const decision = validatePreCompactResult(raw)
    if (decision.skip) {
      log("info", `preCompact plugin requested skip (session ${context.sessionId})`)
    }
    if (decision.contextToInject) {
      log("info", `preCompact plugin injecting ${decision.contextToInject.length} chars`)
    }
    return decision
  } catch (err) {
    // Timeout / unavailable / renderer not connected — all fall back silently.
    log("warn", `preCompact host callback failed: ${errorMessage(err)}; compacting as configured`)
    return fallback
  }
}
