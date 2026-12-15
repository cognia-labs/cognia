import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useInput, useStdin, type Key } from "ink"
import { measurePhase, recordInputArrival } from "../runtime/render-diagnostics"
import { parseFocusEvent } from "../screen"
import { extractSgrMouseSequences } from "./mouse"

const EMPTY_KEY: Key = {
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
  pageDown: false,
  pageUp: false,
  home: false,
  end: false,
  return: false,
  escape: false,
  ctrl: false,
  shift: false,
  tab: false,
  backspace: false,
  delete: false,
  meta: false,
  super: false,
  hyper: false,
  capsLock: false,
  numLock: false,
}

export type TuiInputHandler = (input: string, key: Key) => boolean
type CapturedInputHandler = (input: string, key: Key) => void
type CapturedInputOptions = {
  isActive?: boolean
  shouldHandle?: (input: string, key: Key) => boolean
}

export const TUI_INPUT_PRIORITY = {
  composer: 100,
  composerPopup: 200,
  global: 300,
  modalBody: 350,
  modal: 400,
  critical: 500,
} as const

interface RouteRegistration {
  id: symbol
  sequence: number
  priority: number
  active: boolean
  handler: TuiInputHandler
}

interface InputRouterContextValue {
  register: (route: RouteRegistration) => () => void
}

const InputRouterContext = createContext<InputRouterContextValue | null>(null)

/**
 * Whether the terminal window has focus, from xterm focus reports (`CSI I` /
 * `CSI O`, enabled with `CSI ?1004h` in `mount.tsx`). `undefined` until the first
 * report: terminals send none at startup, and some (or a multiplexer without
 * focus forwarding) never do, so "unknown" must not be read as "focused".
 */
const TerminalFocusContext = createContext<boolean | undefined>(undefined)

/** A complete focus report anywhere in a chunk. */
const FOCUS_REPORT = /\x1b\[[IO]/g
/** How long a chunk-final `ESC [` waits for its final byte before it is handed
 * on untouched — Ink's own pending-escape window, so a lone Alt+[ still reaches
 * it as a key. */
const PARTIAL_REPORT_RELEASE_MS = 20

/**
 * Pull complete focus reports out of `text`, in order. A trailing `ESC [` may be
 * the start of a report split across reads; when `holdPartial` is set it is
 * returned as `carry` for the next read instead of being passed on.
 */
export function extractFocusReports(
  text: string,
  holdPartial = true
): { text: string; focus: Array<"in" | "out">; carry: string } {
  const focus: Array<"in" | "out"> = []
  let rest = text
  if (text.includes("\x1b[")) {
    rest = text.replace(FOCUS_REPORT, (report) => {
      const event = parseFocusEvent(report)
      if (event) focus.push(event)
      return ""
    })
  }
  if (holdPartial && rest.endsWith("\x1b[")) {
    return { text: rest.slice(0, -2), focus, carry: "\x1b[" }
  }
  return { text: rest, focus, carry: "" }
}

interface TerminalReportSinks {
  mouse: (sequence: string) => void
  focus: (event: "in" | "out") => void
  /** A read carried keys or mouse reports (not only focus reports): input is
   * now waiting for a frame. Called before any mouse report is routed. */
  input?: () => void
}

/**
 * Ink ≥8 drops every CSI sequence it has no key for before `useInput` — SGR
 * mouse reports (`ESC[<b;col;row(M|m)`) and focus reports (`ESC[I` / `ESC[O`)
 * alike. Tap `stdin.read()` in paused mode (never attaching a `data` listener,
 * which would starve Ink's `readable` loop) and route both report kinds before
 * Ink parses the rest, including reports split across reads.
 */
export function installTerminalReportTap(
  stream: unknown,
  sinks: TerminalReportSinks,
  opts: { releaseMs?: number } = {}
): () => void {
  const candidate = stream as
    | {
        read?: (size?: number) => string | Buffer | null
        unshift?: (chunk: string) => void
      }
    | undefined
  if (!candidate || typeof candidate.read !== "function") return () => {}
  const ownRead = Object.prototype.hasOwnProperty.call(candidate, "read")
  const originalRead = candidate.read
  const origRead = originalRead.bind(candidate)
  const canRelease = typeof candidate.unshift === "function"
  const releaseMs = opts.releaseMs ?? PARTIAL_REPORT_RELEASE_MS
  let carry = ""
  // Set while a held `ESC [` was handed back to the stream: the next read passes
  // it on instead of holding it again.
  let released = false
  let releaseTimer: ReturnType<typeof setTimeout> | null = null
  const cancelRelease = () => {
    if (releaseTimer) clearTimeout(releaseTimer)
    releaseTimer = null
  }
  const tappedRead = (size?: number): string | Buffer | null => {
    while (true) {
      const chunk = origRead(size)
      if (chunk === null) return null
      cancelRelease()
      const isBuffer = Buffer.isBuffer(chunk)
      const str = isBuffer ? chunk.toString("utf8") : String(chunk)
      if (!carry && !str.includes("\x1b[")) {
        released = false
        if (str.length > 0) sinks.input?.()
        return chunk
      }
      const mouse = extractSgrMouseSequences(carry + str)
      // A partial mouse report already follows, so text before it is complete.
      const focus = extractFocusReports(mouse.text, canRelease && !released && !mouse.carry)
      if (mouse.mouse.length > 0 || focus.text.length > 0) sinks.input?.()
      for (const seq of mouse.mouse) sinks.mouse(seq)
      released = false
      for (const event of focus.focus) sinks.focus(event)
      carry = mouse.carry || focus.carry
      if (focus.carry) {
        releaseTimer = setTimeout(() => {
          releaseTimer = null
          if (carry !== focus.carry) return
          carry = ""
          released = true
          try {
            candidate.unshift!(focus.carry)
          } catch {
            // The stream already ended; there is no reader left for the byte pair.
          }
        }, releaseMs)
        ;(releaseTimer as unknown as { unref?: () => void }).unref?.()
      }
      if (focus.text.length > 0) {
        return isBuffer ? Buffer.from(focus.text, "utf8") : focus.text
      }
      // Only report bytes arrived in this chunk; keep draining `origRead` so
      // Ink's `while ((chunk = stdin.read()) !== null)` does not stall if
      // another chunk is already buffered.
    }
  }
  candidate.read = tappedRead
  return () => {
    cancelRelease()
    if (candidate.read !== tappedRead) return
    if (ownRead) candidate.read = originalRead
    else delete candidate.read
  }
}

export function TuiInputProvider({ children }: { children: React.ReactNode }): React.ReactElement {
  const routes = useRef(new Map<symbol, RouteRegistration>())
  const sequence = useRef(0)
  const register = useCallback((route: RouteRegistration) => {
    const registered = { ...route, sequence: ++sequence.current }
    routes.current.set(route.id, registered)
    return () => {
      routes.current.delete(route.id)
    }
  }, [])

  const dispatchRoute = useCallback((input: string, key: Key) => {
    measurePhase("input", () => {
      const ordered = [...routes.current.values()]
        .filter((route) => route.active)
        .sort((a, b) => b.priority - a.priority || b.sequence - a.sequence)
      for (const route of ordered) {
        if (route.handler(input, key)) break
      }
    })
  }, [])

  useInput(dispatchRoute)

  // Mouse reports go through the routes like keys; focus reports are terminal
  // state, published to every pane through `useTerminalFocus`.
  const [focused, setFocused] = useState<boolean | undefined>(undefined)
  const { stdin } = useStdin()
  useEffect(() => {
    return installTerminalReportTap(stdin, {
      mouse: (seq) => dispatchRoute(seq, EMPTY_KEY),
      focus: (event) => setFocused(event === "in"),
      input: () => recordInputArrival(),
    })
  }, [stdin, dispatchRoute])

  const value = useMemo(() => ({ register }), [register])
  return (
    <InputRouterContext.Provider value={value}>
      <TerminalFocusContext.Provider value={focused}>{children}</TerminalFocusContext.Provider>
    </InputRouterContext.Provider>
  )
}

/**
 * The terminal's focus state from xterm focus reports: `true` focused, `false`
 * blurred, `undefined` while unknown (no report yet, or no provider mounted).
 * Callers that gate on focus treat unknown as "may be away": notify, keep polling.
 */
export function useTerminalFocus(): boolean | undefined {
  return useContext(TerminalFocusContext)
}

export function useTuiInput(
  handler: TuiInputHandler,
  options: { priority: number; isActive?: boolean }
): void {
  const router = useContext(InputRouterContext)
  const handlerRef = useRef(handler)
  useEffect(() => {
    handlerRef.current = handler
  }, [handler])
  const currentHandler = useCallback(
    (input: string, key: Key) => handlerRef.current(input, key),
    []
  )
  const id = useRef(Symbol("tui-input-route"))
  const active = options.isActive !== false

  // Isolated component tests intentionally omit the application provider. Keep
  // that public test seam working while production mounts exactly one active
  // Ink listener in TuiInputProvider.
  useInput((input, key) => void currentHandler(input, key), {
    isActive: router === null && active,
  })

  useEffect(() => {
    if (!router) return
    return router.register({
      id: id.current,
      sequence: 0,
      priority: options.priority,
      active,
      handler: currentHandler,
    })
  }, [router, options.priority, active, currentHandler])
}

function useCapturedInput(
  handler: CapturedInputHandler | TuiInputHandler,
  priority: number,
  options: CapturedInputOptions = {}
): void {
  useTuiInput(
    (input, key) => {
      if (options.shouldHandle && !options.shouldHandle(input, key)) return false
      const handled = handler(input, key)
      return priority !== TUI_INPUT_PRIORITY.global || handled !== false
    },
    { priority, ...(options.isActive === undefined ? {} : { isActive: options.isActive }) }
  )
}

/** A mounted modal owns all keyboard input, including currently-unused keys. */
export function useModalInput(
  handler: CapturedInputHandler,
  options: CapturedInputOptions = {}
): void {
  useCapturedInput(handler, TUI_INPUT_PRIORITY.modal, options)
}

/** Document/body navigation yields to controls nested inside the same modal. */
export function useModalBodyInput(
  handler: CapturedInputHandler,
  options: CapturedInputOptions = {}
): void {
  useCapturedInput(handler, TUI_INPUT_PRIORITY.modalBody, options)
}

export function useComposerInput(
  handler: CapturedInputHandler,
  options: { isActive?: boolean; popupOpen?: boolean } = {}
): void {
  useCapturedInput(
    handler,
    options.popupOpen ? TUI_INPUT_PRIORITY.composerPopup : TUI_INPUT_PRIORITY.composer,
    options
  )
}

/** A global hit test can decline a key or click after inspecting its target. */
export function useGlobalInput(
  handler: CapturedInputHandler | TuiInputHandler,
  options: CapturedInputOptions = {}
): void {
  useCapturedInput(handler, TUI_INPUT_PRIORITY.global, options)
}

export function useCriticalInput(
  handler: CapturedInputHandler,
  options: CapturedInputOptions = {}
): void {
  useCapturedInput(handler, TUI_INPUT_PRIORITY.critical, options)
}
