/**
 * The app's `AgentLogger` (ADR-0217): integration packages log through this,
 * never through `@cognia/logging` directly.
 *
 * The contract says the host bounds each entry. Integrations hand over raw
 * values (a subprocess stderr burst, a whole notification payload); this
 * adapter caps every top-level string with `truncateForLog` before it reaches
 * the logging core, so no integration can forget to and wedge the dev logger.
 */

import type { AgentLogger } from "@cognia/agent-contracts/host"
import type { Logger } from "@cognia/logging"
import { truncateForLog } from "@cognia/logging/truncate"

const MAX_BOUND_DEPTH = 6

function boundValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (typeof value === "string") {
    return truncateForLog(value)
  }
  if (value instanceof Error) {
    const cappedMessage = truncateForLog(value.message)
    if (cappedMessage === value.message) return value
    const copy = new Error(cappedMessage)
    copy.name = value.name
    copy.stack = value.stack
    return copy
  }
  if (!value || typeof value !== "object" || value instanceof Date) {
    return value
  }
  if (depth >= MAX_BOUND_DEPTH) {
    return "[MaxDepthReached]"
  }
  if (seen.has(value)) {
    return "[Circular]"
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      let changed = false
      const next = value.map((item) => {
        const boundedItem = boundValue(item, seen, depth + 1)
        if (boundedItem !== item) changed = true
        return boundedItem
      })
      return changed ? next : value
    }
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const boundedNested = boundValue(nested, seen, depth + 1)
      if (boundedNested !== nested) changed = true
      out[key] = boundedNested
    }
    return changed ? out : value
  } finally {
    seen.delete(value)
  }
}

function bounded(data?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!data) return data
  return boundValue(data, new WeakSet<object>(), 0) as Record<string, unknown>
}

export function createAgentLogger(target: Logger): AgentLogger {
  return {
    debug: (message, data) => target.debug(message, bounded(data)),
    info: (message, data) => target.info(message, bounded(data)),
    warn: (message, data) => target.warn(message, bounded(data)),
    error: (message, data) => {
      const safe = bounded(data)
      if (!safe) {
        target.error(message)
        return
      }
      // `AgentLogger.error` is 2-arg `(message, data)`, whereas `Logger.error`
      // is 3-arg `(message, error, data)`. Extract an embedded `Error` so
      // stack traces and structured metadata promotion stay intact.
      if (safe.error instanceof Error) {
        const { error, ...rest } = safe
        target.error(message, error, Object.keys(rest).length > 0 ? rest : undefined)
        return
      }
      if (safe.err instanceof Error) {
        const { err, ...rest } = safe
        target.error(message, err, Object.keys(rest).length > 0 ? rest : undefined)
        return
      }
      target.error(message, undefined, safe)
    },
  }
}
