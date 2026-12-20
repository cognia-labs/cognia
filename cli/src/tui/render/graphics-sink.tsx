/**
 * Out-of-band terminal graphics delivery for Ink ≥7/8.
 *
 * Ink's `<Text>` pipeline strips Kitty/Ghostty APC (`\x1b_G...`), tmux/screen
 * DCS (`\x1bP...`), and iTerm2/WezTerm OSC-1337 (`\x1b]1337;...`) escape
 * sequences inside `sanitizeAnsi` and `@alcalzone/ansi-tokenize`. This module
 * bridges both TUI layouts without leaking raw escapes into Ink's cell grid:
 *
 *  1. **Scrollback (`<Static>` / `CellView`)**: registers the escape in a
 *     {@link GraphicsTokenRegistry} and emits a 1-cell OSC-8 sentinel that Ink
 *     preserves verbatim; {@link createFrameBuffer} rewrites the sentinel to
 *     the real graphics escape right before `base.write()` while keeping the
 *     captured frame clean.
 *  2. **Fullscreen alt-screen (`VirtualizedTranscript`)**: reserves exact
 *     `(cols, rows)` canvas lines in `TerminalBlock` and paints positioned
 *     images via {@link GraphicsOverlayController} on `frames.raw(...)` after
 *     frame commits — deleting Kitty placements on scroll, partial clip,
 *     overlay open, or unmount, and repainting iTerm2 cells only when Ink's
 *     dirty rows overlap the image.
 */
import React, {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react"
import { useStdout } from "ink"

import {
  buildPositionedImageEscape,
  detectGraphics,
  kittyDeleteImage,
  type GraphicsProtocol,
} from "../format/terminal-graphics"
import type { FrameBuffer, FrameDirtyRows } from "../selection/frame-buffer"

const SENTINEL_PREFIX = "cognia-gfx:"
const SENTINEL_RE = /\x1b\]8;;cognia-gfx:(\d+)(?:\x07|\x1b\\) \x1b\]8;;(?:\x07|\x1b\\)/g
const MAX_REGISTRY_ENTRIES = 256

export interface GraphicsTokenRegistry {
  /** Register an inline graphics escape sequence and return an Ink-safe sentinel. */
  register(escapeSeq: string): string
  /** Substitute registered sentinels with their real graphics escape sequences. */
  rewrite(data: string): string
  /** Replace sentinels with plain spaces for frame capture / text selection. */
  stripSentinels(data: string): string
  /** Drop all stored entries (e.g. on session reset / unmount). */
  clear(): void
}

export function createGraphicsTokenRegistry(): GraphicsTokenRegistry {
  let seq = 0
  const entries = new Map<string, string>()

  return {
    register(escapeSeq: string): string {
      const id = String(++seq)
      entries.set(id, escapeSeq)
      if (entries.size > MAX_REGISTRY_ENTRIES) {
        const oldest = entries.keys().next().value
        if (oldest !== undefined) entries.delete(oldest)
      }
      return `\x1b]8;;${SENTINEL_PREFIX}${id}\x07 \x1b]8;;\x07`
    },

    rewrite(data: string): string {
      if (!data.includes(SENTINEL_PREFIX)) return data
      SENTINEL_RE.lastIndex = 0
      return data.replace(SENTINEL_RE, (full, id: string) => entries.get(id) ?? full)
    },

    stripSentinels(data: string): string {
      if (!data.includes(SENTINEL_PREFIX)) return data
      SENTINEL_RE.lastIndex = 0
      return data.replace(SENTINEL_RE, " ")
    },

    clear(): void {
      entries.clear()
    },
  }
}

/** One fully-visible inline image placement in 1-based terminal screen coordinates. */
export interface ScreenImagePlacement {
  /** Deterministic positive 31-bit integer id (Kitty `i=<id>`). */
  id: number
  /** 1-based top terminal row of the image canvas. */
  row: number
  /** 1-based left terminal column of the image canvas. */
  col: number
  /** Reserved width in terminal columns. */
  cols: number
  /** Reserved height in terminal rows. */
  rows: number
  /** Base64 image payload (no data-URI prefix). */
  data: string
  /** Image MIME type (e.g. `image/png`). */
  mediaType: string
  /** Display name embedded in iTerm2 escapes. */
  name: string
}

interface ActiveSlot {
  row: number
  col: number
  cols: number
  rows: number
  dataLen: number
  dataHead: string
}

function slotKey(p: ScreenImagePlacement): ActiveSlot {
  return {
    row: p.row,
    col: p.col,
    cols: p.cols,
    rows: p.rows,
    dataLen: p.data.length,
    dataHead: p.data.slice(0, 32),
  }
}

function sameSlot(a: ActiveSlot | undefined, b: ActiveSlot): boolean {
  return (
    a !== undefined &&
    a.row === b.row &&
    a.col === b.col &&
    a.cols === b.cols &&
    a.rows === b.rows &&
    a.dataLen === b.dataLen &&
    a.dataHead === b.dataHead
  )
}

function overlapsDirty(p: ScreenImagePlacement, dirtyRows: FrameDirtyRows | undefined): boolean {
  if (dirtyRows === undefined || dirtyRows === "all") return true
  const start = p.row - 1
  const end = start + p.rows
  for (let r = start; r < end; r++) {
    if (dirtyRows.has(r)) return true
  }
  return false
}

export interface GraphicsOverlayController {
  /** Reconcile desired visible placements against the terminal screen. */
  sync(
    placements: readonly ScreenImagePlacement[],
    opts?: { dirtyRows?: FrameDirtyRows; force?: boolean }
  ): void
  /** Clear all active graphics placements (e.g. overlay opened or unmount). */
  clear(): void
}

/**
 * Pure controller managing out-of-band positioned image placements on a
 * fullscreen alternate-screen terminal.
 */
export function createGraphicsOverlayController(deps: {
  protocol: GraphicsProtocol
  write: (data: string) => void
  env?: Record<string, string | undefined>
}): GraphicsOverlayController {
  const { protocol, write, env = process.env } = deps
  const activeKitty = new Map<number, ActiveSlot>()
  const activeIterm = new Map<number, ActiveSlot>()

  const clear = () => {
    if (protocol === "kitty" && activeKitty.size > 0) {
      let buf = ""
      for (const id of activeKitty.keys()) {
        buf += kittyDeleteImage(id, env)
      }
      activeKitty.clear()
      if (buf) write(buf)
      return
    }
    activeIterm.clear()
  }

  const sync = (
    placements: readonly ScreenImagePlacement[],
    opts: { dirtyRows?: FrameDirtyRows; force?: boolean } = {}
  ) => {
    if (protocol === "none") return

    if (protocol === "kitty") {
      const nextIds = new Set<number>()
      let deletes = ""
      let draws = ""
      const nextActive = new Map<number, ActiveSlot>()

      for (const p of placements) {
        nextIds.add(p.id)
        const slot = slotKey(p)
        const prev = activeKitty.get(p.id)
        if (!opts.force && sameSlot(prev, slot)) {
          nextActive.set(p.id, slot)
          continue
        }
        if (prev) deletes += kittyDeleteImage(p.id, env)
        const seq = buildPositionedImageEscape("kitty", Buffer.from(p.data, "base64"), p.name, {
          row: p.row,
          col: p.col,
          maxCols: p.cols,
          maxRows: p.rows,
          imageId: p.id,
          mediaType: p.mediaType,
          noCursorMove: true,
          env,
        })
        if (seq) {
          draws += seq
          nextActive.set(p.id, slot)
        }
      }

      for (const prevId of activeKitty.keys()) {
        if (!nextIds.has(prevId)) {
          deletes += kittyDeleteImage(prevId, env)
        }
      }

      activeKitty.clear()
      for (const [id, slot] of nextActive) activeKitty.set(id, slot)
      const combined = deletes + draws
      if (combined) write(combined)
      return
    }

    if (protocol === "iterm2") {
      let draws = ""
      const nextActive = new Map<number, ActiveSlot>()

      for (const p of placements) {
        const slot = slotKey(p)
        const prev = activeIterm.get(p.id)
        const changed = !sameSlot(prev, slot)
        const needsPaint = Boolean(opts.force) || changed || overlapsDirty(p, opts.dirtyRows)
        if (needsPaint) {
          const seq = buildPositionedImageEscape("iterm2", Buffer.from(p.data, "base64"), p.name, {
            row: p.row,
            col: p.col,
            maxCols: p.cols,
            maxRows: p.rows,
            mediaType: p.mediaType,
            env,
          })
          if (seq) {
            draws += seq
            nextActive.set(p.id, slot)
          }
        } else if (prev) {
          nextActive.set(p.id, prev)
        }
      }

      activeIterm.clear()
      for (const [id, slot] of nextActive) activeIterm.set(id, slot)
      if (draws) write(draws)
    }
  }

  return { sync, clear }
}

export interface GraphicsSinkContextValue {
  frames?: FrameBuffer
  tokenRegistry?: GraphicsTokenRegistry
  /** Override detected graphics protocol (primarily for deterministic tests). */
  protocol?: GraphicsProtocol
  env?: Record<string, string | undefined>
}

const GraphicsSinkContext = createContext<GraphicsSinkContextValue>({})

export function GraphicsSinkProvider({
  frames,
  tokenRegistry,
  protocol,
  env,
  children,
}: GraphicsSinkContextValue & { children: React.ReactNode }): React.ReactElement {
  const value = useMemo<GraphicsSinkContextValue>(
    () => ({ frames, tokenRegistry, protocol, env }),
    [frames, tokenRegistry, protocol, env]
  )
  return <GraphicsSinkContext.Provider value={value}>{children}</GraphicsSinkContext.Provider>
}

export function useGraphicsSink(): GraphicsSinkContextValue {
  return useContext(GraphicsSinkContext)
}

/**
 * Resolve the effective graphics protocol for the current render context.
 */
export function useGraphicsProtocol(screenReader: boolean): GraphicsProtocol {
  const sink = useGraphicsSink()
  const env = sink.env ?? process.env
  return useMemo(() => {
    if (screenReader) return "none"
    return sink.protocol ?? detectGraphics(env)
  }, [screenReader, sink.protocol, env])
}

/**
 * Synchronize positioned fullscreen inline images with Ink's frame lifecycle.
 * Uses `frames.raw` + `frames.onFrame` when mounted under a {@link FrameBuffer},
 * falling back to direct `stdout.write` on TTY streams without one.
 */
export function useGraphicsOverlay(opts: {
  protocol: GraphicsProtocol
  isActive: () => boolean
  resolvePlacements: () => readonly ScreenImagePlacement[]
}): void {
  const { protocol, isActive, resolvePlacements } = opts
  const sink = useGraphicsSink()
  const { stdout } = useStdout()
  const resolveRef = useRef(resolvePlacements)
  const activeRef = useRef(isActive)
  useLayoutEffect(() => {
    resolveRef.current = resolvePlacements
    activeRef.current = isActive
  })

  const env = sink.env ?? process.env
  const controller = useMemo(() => {
    const write = sink.frames
      ? (data: string) => sink.frames!.raw(data)
      : (data: string) => {
          const stream = stdout as NodeJS.WritableStream & { isTTY?: boolean }
          if (stream?.isTTY) stream.write(data)
        }
    return createGraphicsOverlayController({ protocol, write, env })
  }, [protocol, sink.frames, stdout, env])

  // Subscribe to Ink frame commits when a FrameBuffer is present so iTerm2
  // cells self-heal whenever Ink overwrites image rows and Kitty placements
  // track geometry immediately after every layout commit.
  useEffect(() => {
    if (protocol === "none") return
    if (!sink.frames) return
    return sink.frames.onFrame((dirtyRows) => {
      if (!activeRef.current()) {
        controller.clear()
        return
      }
      controller.sync(resolveRef.current(), { dirtyRows })
    })
  }, [protocol, sink.frames, controller])

  // Sync after every React commit. When `sink.frames` is present, pass an empty
  // dirty-row set so initial mount, geometry changes, and `isActive` flips still
  // reconcile immediately while unchanged iTerm2 images skip redundant repaints
  // (actual dirty-row repaints remain owned by `sink.frames.onFrame` above).
  useEffect(() => {
    if (protocol === "none") return
    if (!activeRef.current()) {
      controller.clear()
      return
    }
    controller.sync(resolveRef.current(), sink.frames ? { dirtyRows: new Set() } : undefined)
  })

  // Clean up Kitty placements on unmount or protocol change.
  useEffect(() => () => controller.clear(), [controller])
}
