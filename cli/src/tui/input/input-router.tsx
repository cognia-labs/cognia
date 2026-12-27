import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { Box, useInput, usePaste, useStdin, type DOMElement, type Key } from "ink"
import {
  measurePhase,
  recordCommit,
  recordInputArrival,
  watchCommits,
} from "../runtime/render-diagnostics"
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

/**
 * Ink can deliver several events between React commits. Handlers advance this
 * snapshot synchronously, then take the controlled value again on commit
 * (including when a different request has replaced the one being edited).
 */
export function useInputSnapshot<T>(value: T) {
  const live = useRef(value)
  useLayoutEffect(() => {
    live.current = value
  })
  return live
}

export type TuiInputHandler = (input: string, key: Key) => boolean
/**
 * Receives one bracketed paste as text. Returns true when the paste stops here
 * (inserted, or dropped by a surface that owns the keyboard); false lets the
 * routes below see it.
 */
export type TuiPasteHandler = (text: string) => boolean
type CapturedInputHandler = (input: string, key: Key) => void
/** A paste a text field took; `false` passes it on from a filtered or global route. */
type CapturedPasteHandler = (text: string) => boolean | void
type CapturedInputOptions = {
  isActive?: boolean
  shouldHandle?: (input: string, key: Key) => boolean
  /**
   * Pasted text for a text field this route owns. Paste never reaches the key
   * handler: a modal without `onPaste` drops pastes, so a pasted `a` can never
   * act as a shortcut key such as "allow always".
   */
  onPaste?: CapturedPasteHandler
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
  paste?: TuiPasteHandler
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
  let inPaste = false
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
      // Reports are ASCII. Keep Buffer reads byte-for-byte reversible even if
      // a read boundary falls inside a UTF-8 character.
      const str = isBuffer ? chunk.toString("latin1") : String(chunk)
      if (!carry && !str.includes("\x1b")) {
        released = false
        if (str.length > 0) sinks.input?.()
        return chunk
      }
      // Only the bytes outside bracketed paste are terminal reports. Keep
      // partial delimiters intact across reads, including a lone leading ESC.
      const source = carry + str
      carry = ""
      let text = ""
      const mouse: string[] = []
      const focus: Array<"in" | "out"> = []
      let pos = 0
      while (pos < source.length) {
        const marker = inPaste ? "\x1b[201~" : "\x1b[200~"
        const boundary = source.indexOf(marker, pos)
        let end = boundary < 0 ? source.length : boundary
        if (boundary < 0 && (inPaste || (canRelease && !released))) {
          const esc = source.lastIndexOf("\x1b")
          if (esc >= pos && marker.startsWith(source.slice(esc))) {
            carry = source.slice(esc)
            end = esc
          }
        }
        const part = source.slice(pos, end)
        if (inPaste) text += part
        else {
          const m = extractSgrMouseSequences(part)
          const f = extractFocusReports(m.text, false)
          mouse.push(...m.mouse)
          focus.push(...f.focus)
          text += f.text
          if (boundary < 0 && !carry) carry = m.carry
          else text += m.carry
        }
        if (boundary < 0) break
        text += marker
        inPaste = !inPaste
        pos = end + marker.length
      }
      if (mouse.length > 0 || text.length > 0) sinks.input?.()
      for (const seq of mouse) sinks.mouse(seq)
      released = false
      for (const event of focus) sinks.focus(event)
      if (!inPaste && carry && canRelease && !carry.startsWith("\x1b[<")) {
        const held = carry
        releaseTimer = setTimeout(() => {
          releaseTimer = null
          if (carry !== held) return
          carry = ""
          released = true
          try {
            candidate.unshift!(held)
          } catch {
            // The stream already ended; there is no reader left for the byte pair.
          }
        }, releaseMs)
        ;(releaseTimer as unknown as { unref?: () => void }).unref?.()
      }
      if (text.length > 0) {
        return isBuffer ? Buffer.from(text, "latin1") : text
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
  const orderedCache = useRef<RouteRegistration[] | null>(null)
  const sequence = useRef(0)
  const register = useCallback((route: RouteRegistration) => {
    const registered = { ...route, sequence: ++sequence.current }
    routes.current.set(route.id, registered)
    orderedCache.current = null
    return () => {
      routes.current.delete(route.id)
      orderedCache.current = null
    }
  }, [])

  const orderedRoutes = useCallback(() => {
    if (!orderedCache.current) {
      orderedCache.current = [...routes.current.values()]
        .filter((route) => route.active)
        .sort((a, b) => b.priority - a.priority || b.sequence - a.sequence)
    }
    return orderedCache.current
  }, [])
  const dispatchRoute = useCallback(
    (input: string, key: Key) => {
      measurePhase("input", () => {
        for (const route of orderedRoutes()) {
          if (route.handler(input, key)) break
        }
      })
    },
    [orderedRoutes]
  )
  // Pasted text is text, never keys. With a paste listener mounted, Ink keeps a
  // bracketed paste off `useInput` entirely (without one it replays the paste
  // as typed input, where every shortcut handler would read it as keys). Only
  // routes that accept text see it; a modal that owns the keyboard drops it.
  const dispatchPaste = useCallback(
    (text: string) => {
      measurePhase("input", () => {
        for (const route of orderedRoutes()) {
          if (route.paste?.(text)) break
        }
      })
    },
    [orderedRoutes]
  )

  useInput(dispatchRoute)
  usePaste(dispatchPaste)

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
      <TerminalFocusContext.Provider value={focused}>
        {children}
        <CommitProbe />
      </TerminalFocusContext.Provider>
    </InputRouterContext.Provider>
  )
}

/**
 * Tells the input-to-frame timing when the UI commits (B06). Ink notifies its
 * root's layout listeners on every commit, before that commit's frame is
 * written; this hidden box is how the provider reaches the root.
 */
function CommitProbe() {
  const ref = useRef<DOMElement>(null)
  useLayoutEffect(() => {
    let root = ref.current
    if (!root) return
    while (root.parentNode) root = root.parentNode
    const listeners = (root.internal_layoutListeners ??= new Set())
    const stop = watchCommits()
    listeners.add(recordCommit)
    return () => {
      listeners.delete(recordCommit)
      stop()
    }
  }, [])
  return <Box ref={ref} display="none" />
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
  options: { priority: number; isActive?: boolean; onPaste?: TuiPasteHandler }
): void {
  const router = useContext(InputRouterContext)
  const handlerRef = useRef(handler)
  const pasteRef = useRef(options.onPaste)
  useLayoutEffect(() => {
    handlerRef.current = handler
    pasteRef.current = options.onPaste
  })
  const currentHandler = useCallback(
    (input: string, key: Key) => handlerRef.current(input, key),
    []
  )
  const currentPaste = useCallback((text: string) => pasteRef.current?.(text) ?? false, [])
  const id = useRef(Symbol("tui-input-route"))
  const active = options.isActive !== false

  // Isolated component tests intentionally omit the application provider. Keep
  // that public test seam working while production mounts exactly one active
  // Ink listener in TuiInputProvider. The paste listener is mounted with it, so
  // an isolated component sees pastes exactly as it would behind the router.
  useInput((input, key) => void currentHandler(input, key), {
    isActive: router === null && active,
  })
  usePaste((text) => void currentPaste(text), { isActive: router === null && active })

  useLayoutEffect(() => {
    if (!router) return
    return router.register({
      id: id.current,
      sequence: 0,
      priority: options.priority,
      active,
      handler: currentHandler,
      paste: currentPaste,
    })
  }, [router, options.priority, active, currentHandler, currentPaste])
}

function useCapturedInput(
  handler: CapturedInputHandler | TuiInputHandler,
  priority: number,
  options: CapturedInputOptions = {}
): void {
  // A route that owns every key (no `shouldHandle` filter, not the global
  // pass-through tier) owns pastes too: without a text field it drops them.
  const ownsKeyboard = !options.shouldHandle && priority !== TUI_INPUT_PRIORITY.global
  useTuiInput(
    (input, key) => {
      if (options.shouldHandle && !options.shouldHandle(input, key)) return false
      const handled = handler(input, key)
      return priority !== TUI_INPUT_PRIORITY.global || handled !== false
    },
    {
      priority,
      ...(options.isActive === undefined ? {} : { isActive: options.isActive }),
      onPaste: (text) => {
        if (!options.onPaste) return ownsKeyboard
        const handled = options.onPaste(text)
        // Only a filtered or global route may hand a paste on (`false`); a
        // route that owns the keyboard never lets it reach the composer below.
        return ownsKeyboard || handled !== false
      },
    }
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
  options: { isActive?: boolean; popupOpen?: boolean; onPaste?: CapturedPasteHandler } = {}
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

/** A nested modal can consume Escape ahead of the global interrupt route.
 * Without a router the modal's own key handler is the sole listener. */
export function useModalEscape(closeNested: () => boolean): void {
  const router = useContext(InputRouterContext)
  useTuiInput((_input, key) => key.escape && closeNested(), {
    priority: TUI_INPUT_PRIORITY.critical + 1,
    isActive: router !== null,
  })
}

export function useCriticalInput(
  handler: CapturedInputHandler,
  options: CapturedInputOptions = {}
): void {
  useCapturedInput(handler, TUI_INPUT_PRIORITY.critical, options)
}
