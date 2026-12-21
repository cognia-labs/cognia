"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { loggers } from "@cognia/logging"
import { writeText as capWriteText } from "@/lib/capacitor/clipboard"

/**
 * How long a "copied" confirmation stays up before it puts itself out. Long
 * enough to read the tick after the pointer has left the button, short enough
 * that the control is back to its resting glyph before the next glance.
 */
export const COPY_FEEDBACK_MS = 2500

export interface UseCopyOptions {
  /** Milliseconds to keep `copied` true after a successful write. Defaults to `COPY_FEEDBACK_MS`. */
  resetMs?: number
  /**
   * Logger scope for write failures. Defaults to `loggers.ui`.
   * Pass e.g. `loggers.chat` from chat-side callers so failures land in the chat audit trail.
   */
  logger?: { warn: (message: string, data?: Record<string, unknown>) => void }
  /** Override label appended to the warn message ({scope} clipboard write failed). Defaults to "ui". */
  scope?: string
}

export interface UseCopyResult {
  copied: boolean
  /** Cognia compatibility alias — true while the clipboard write is in flight. */
  isCopying: boolean
  copy: (value: string) => Promise<boolean>
}

export interface CopyTextOptions {
  logger?: { warn: (message: string, data?: Record<string, unknown>) => void }
  scope?: string
}

/**
 * Low-level cross-platform clipboard writer that throws on failure.
 * Routes Capacitor native clipboard → `navigator.clipboard.writeText` → `execCommand("copy")`,
 * never imports `@/lib/tauri` (public-route safe), and cleans up any fallback `<textarea>`.
 */
export async function writeTextToClipboardOrThrow(value: string): Promise<void> {
  const cap = await capWriteText(value)
  if (cap?.kind === "ok") return
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value)
    return
  }
  if (typeof document !== "undefined") {
    const ta = document.createElement("textarea")
    ta.value = value
    ta.style.position = "fixed"
    ta.style.opacity = "0"
    document.body.appendChild(ta)
    try {
      ta.select()
      const copied = typeof document.execCommand === "function" && document.execCommand("copy")
      if (!copied) throw new Error("execCommand('copy') returned false")
      return
    } finally {
      ta.remove()
    }
  }
  throw new Error("clipboard_unavailable")
}

/**
 * Non-React clipboard writer shared by `useCopy` and stateless callbacks/utilities.
 * Returns `false` and logs a warning on failure instead of throwing.
 */
export async function copyTextToClipboard(
  value: string,
  options: CopyTextOptions = {}
): Promise<boolean> {
  const logger = options.logger ?? loggers.ui
  const scope = options.scope ?? "ui"
  try {
    await writeTextToClipboardOrThrow(value)
    return true
  } catch (err) {
    logger.warn(`${scope} clipboard write failed`, {
      err: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

/**
 * Tiny clipboard helper. Returns a `copied` flag that auto-resets after `resetMs`.
 * Failures are logged through the supplied logger (defaults to the `ui` module).
 */
export function useCopy(options: UseCopyOptions | number = {}): UseCopyResult {
  const opts = typeof options === "number" ? { resetMs: options } : options
  const resetMs = opts.resetMs ?? COPY_FEEDBACK_MS
  const logger = opts.logger ?? loggers.ui
  const scope = opts.scope ?? "ui"

  const [copied, setCopied] = useState(false)
  const [isCopying, setIsCopying] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [])

  const copy = useCallback(
    async (value: string) => {
      setIsCopying(true)
      try {
        const ok = await copyTextToClipboard(value, { logger, scope })
        if (!ok) return false
        setCopied(true)
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(() => setCopied(false), resetMs)
        return true
      } finally {
        setIsCopying(false)
      }
    },
    [resetMs, logger, scope]
  )

  return { copied, isCopying, copy }
}
