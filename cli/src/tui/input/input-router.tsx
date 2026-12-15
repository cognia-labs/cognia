import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef } from "react"
import { useInput, useStdin, type Key } from "ink"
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

function installSgrMouseTap(stream: unknown, onMouse: (sequence: string) => void): () => void {
  const candidate = stream as { read?: (size?: number) => string | Buffer | null } | undefined
  if (!candidate || typeof candidate.read !== "function") return () => {}
  const origRead = candidate.read.bind(candidate)
  let carry = ""
  const tappedRead = (size?: number): string | Buffer | null => {
    while (true) {
      const chunk = origRead(size)
      if (chunk === null) return null
      const isBuffer = Buffer.isBuffer(chunk)
      const str = isBuffer ? chunk.toString("utf8") : String(chunk)
      if (!carry && !str.includes("\x1b[<")) return chunk
      const parsed = extractSgrMouseSequences(str, carry)
      carry = parsed.carry
      for (const seq of parsed.mouse) {
        onMouse(seq)
      }
      if (parsed.text.length > 0) {
        return isBuffer ? Buffer.from(parsed.text, "utf8") : parsed.text
      }
      // Only mouse bytes arrived in this chunk; keep draining `origRead` so
      // Ink's `while ((chunk = stdin.read()) !== null)` does not stall if
      // another chunk is already buffered.
    }
  }
  candidate.read = tappedRead
  return () => {
    if (candidate.read === tappedRead) {
      candidate.read = origRead
    }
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
    const ordered = [...routes.current.values()]
      .filter((route) => route.active)
      .sort((a, b) => b.priority - a.priority || b.sequence - a.sequence)
    for (const route of ordered) {
      if (route.handler(input, key)) break
    }
  }, [])

  useInput(dispatchRoute)

  // Ink ≥8 drops unrecognized CSI sequences (including SGR mouse reports
  // `ESC[<b;col;row(M|m)`) before `useInput`. Tap `stdin.read()` in paused mode
  // (never attaching a `data` listener) so SGR mouse events still reach routes
  // without interfering with Ink's `readable` loop or keyboard/paste parsing.
  const { stdin } = useStdin()
  useEffect(() => {
    return installSgrMouseTap(stdin, (seq) => dispatchRoute(seq, EMPTY_KEY))
  }, [stdin, dispatchRoute])

  const value = useMemo(() => ({ register }), [register])
  return <InputRouterContext.Provider value={value}>{children}</InputRouterContext.Provider>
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
