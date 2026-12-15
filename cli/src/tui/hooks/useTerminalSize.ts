/**
 * Reactive terminal dimensions. Reads `columns`/`rows` from the Ink-managed
 * stdout and re-renders the subscriber whenever the terminal is resized, so the
 * layout (full-width composer, windowed lists) reflows to the new size instead
 * of smearing the old one.
 *
 * Only the App subscribes; it threads `columns` (→ width) and a derived row
 * budget (→ list windowing) down as props so the leaf components stay pure.
 */
import { useEffect, useRef, useState } from "react"
import { useStdout } from "ink"
import { recordResizeDuration } from "../runtime/render-diagnostics"

export interface TerminalSize {
  columns: number
  rows: number
}

/** Fallbacks for a non-TTY stdout (pipes, CI) where columns/rows are undefined. */
export const DEFAULT_COLUMNS = 80
export const DEFAULT_ROWS = 24

/** A stdout we can read size from and listen to for resizes. */
export interface ResizableStdout {
  isTTY?: boolean
  columns?: number
  rows?: number
  on?: (event: "resize", listener: () => void) => void
  off?: (event: "resize", listener: () => void) => void
}

/** Read the current size, falling back to a sane 80×24 for a non-TTY stream. */
export function readSize(stdout: ResizableStdout | undefined): TerminalSize {
  const columns = stdout?.columns && stdout.columns > 0 ? stdout.columns : DEFAULT_COLUMNS
  const rows = stdout?.rows && stdout.rows > 0 ? stdout.rows : DEFAULT_ROWS
  return { columns, rows }
}

/** Whether native terminal cursor positioning (for CJK IME anchoring) is active.
 * Defaults on for interactive non-CI TTYs unless opted out via `COGNIA_TUI_CURSOR=block` (P32). */
export function isNativeCursorMode(
  isTTY: boolean | undefined,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (!isTTY) return false
  if (env.COGNIA_TUI_CURSOR === "native") return true
  if (env.COGNIA_TUI_CURSOR === "block") return false
  return !env.CI && !env.JEST_WORKER_ID
}

function readViewportSize(stdout: ResizableStdout | undefined): TerminalSize {
  const size = readSize(stdout)
  // Ink needs a cursor return row below the frame on a native terminal.
  if (isNativeCursorMode(stdout?.isTTY) && size.rows > 1) {
    size.rows -= 1
  }
  return size
}

/**
 * Track the terminal size, updating on every `resize` event. The `override` is a
 * test seam — production reads the real Ink stdout.
 */
export function useTerminalSize(override?: ResizableStdout): TerminalSize {
  const ink = useStdout()
  const stdout = override ?? (ink.stdout as ResizableStdout | undefined)
  const [size, setSize] = useState<TerminalSize>(() => readViewportSize(stdout))
  const resizeStarted = useRef<number | null>(null)

  useEffect(() => {
    if (resizeStarted.current === null) return
    recordResizeDuration(performance.now() - resizeStarted.current)
    resizeStarted.current = null
  }, [size])

  useEffect(() => {
    if (!stdout?.on) return
    const sync = (measure: boolean) => {
      const next = readViewportSize(stdout)
      if (measure) resizeStarted.current = performance.now()
      setSize((previous) =>
        !measure && previous.columns === next.columns && previous.rows === next.rows
          ? previous
          : next
      )
    }
    const onResize = () => sync(true)
    // Re-read on (re)subscribe in case the size changed between the initial
    // render and the effect firing.
    sync(false)
    stdout.on("resize", onResize)
    return () => {
      stdout.off?.("resize", onResize)
    }
  }, [stdout])

  return size
}
