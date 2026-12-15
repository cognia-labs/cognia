import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/tauri"
import { redactText, PII_PLACEHOLDER_SOURCE } from "@cognia/redact"
import { isSensitiveLogKey, redactLogText } from "@cognia/logging/redaction"
import { DEFAULT_UNIFIED_CONFIG } from "@cognia/logging"
import {
  DEFAULT_REDACTION_KEYS,
  DEFAULT_REDACTION_REPLACEMENT,
} from "@cognia/logging/redaction-patterns"

/**
 * Frontend → Rust crash-context bridge. The renderer pushes a **redacted**
 * config snapshot and breadcrumbs so a later Rust panic or native crash report
 * includes "what the user was doing" (ADR — crash-report subsystem). The Rust
 * side folds this into both the in-process panic report and the out-of-process
 * native-crash report.
 *
 * Secrets/PII are the red line: every string value is run through
 * `redactText` (`packages/redact/src/index.ts`) before it crosses the boundary,
 * so even an accidental token in a config field is scrubbed.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

const MAX_CONFIG_DEPTH = 16
const FULL_PLACEHOLDER = new RegExp("^" + PII_PLACEHOLDER_SOURCE + "$")

function shouldRedactKey(key: string): boolean {
  return isSensitiveLogKey(key, DEFAULT_REDACTION_KEYS)
}

function redactSharedPatterns(value: string): string {
  return redactLogText(value, DEFAULT_UNIFIED_CONFIG.redaction)
}

function redactConfigInner(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  keyHint?: string
): Json {
  if (typeof value === "string") {
    const redacted = redactSharedPatterns(redactText(value).redacted)
    if (keyHint && shouldRedactKey(keyHint) && !FULL_PLACEHOLDER.test(redacted))
      return DEFAULT_REDACTION_REPLACEMENT
    return redacted
  }
  if (value && typeof value === "object") {
    if (depth >= MAX_CONFIG_DEPTH || seen.has(value)) {
      return DEFAULT_REDACTION_REPLACEMENT
    }
    seen.add(value)
    try {
      if (Array.isArray(value)) {
        return value.map((item) => redactConfigInner(item, seen, depth + 1, keyHint))
      }
      const out: { [key: string]: Json } = {}
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        out[key] = redactConfigInner(val, seen, depth + 1, key)
      }
      return out
    } finally {
      seen.delete(value)
    }
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value
  }
  // Drop anything non-serializable (functions, symbols, undefined).
  return null
}

/** Deep-redact every string value in a JSON-shaped config object. */
export function redactConfig(value: unknown, keyHint?: string): Json {
  return redactConfigInner(value, new WeakSet<object>(), 0, keyHint)
}

/** Push a redacted config snapshot. No-op off the desktop runtime. */
export async function pushCrashContext(config: Record<string, unknown>): Promise<void> {
  if (!isTauri()) return
  try {
    await invoke("crash_set_context", { config: redactConfig(config) })
  } catch {
    // Best-effort — never let diagnostics wiring break the app.
  }
}

/** Append a breadcrumb (recent user action / app event). No-op off desktop. */
export async function pushCrashBreadcrumb(message: string, level = "info"): Promise<void> {
  if (!isTauri()) return
  try {
    await invoke("crash_push_breadcrumb", {
      message: redactSharedPatterns(redactText(message).redacted),
      level,
    })
  } catch {
    // Best-effort.
  }
}
