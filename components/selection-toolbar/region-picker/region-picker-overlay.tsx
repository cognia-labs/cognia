"use client"

/**
 * The region picker's full-display overlay window (`region-picker`, opened by
 * `src-tauri/src/capture/region_picker.rs`).
 *
 * It paints the display exactly as it was frozen, dims everything but what is
 * highlighted or selected, and turns the pointer into a selection: a click
 * snaps to the control or window under it, a drag draws a free rectangle, and
 * the selection can then be reshaped and confirmed from the strip beside it.
 * The image is cropped by the host from the same frozen frame, never from what
 * this window shows, so nothing drawn here can end up in the screenshot.
 *
 * Every press that starts on the overlay is swallowed until its release: when
 * a session ends mid-press the window stays up (frame still painted) until the
 * pointer lets go, and only then tells the host to hide it.
 */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
import { useTranslations } from "next-intl"

import { Surface } from "@/components/surface/surface"
import { useElementAxisSize } from "@/hooks/use-element-axis-size"
import {
  asRegionPickError,
  cancelRegionPickerFromOverlay,
  confirmRegionPicker,
  regionPickErrorKeepsSession,
  regionPickerHitTest,
  type CssPoint,
  type RegionPickerConfirmAction,
  type RegionPickerConfirmRequest,
  type RegionPickerEndedNotice,
} from "@/lib/tauri/region-picker"
import { cn } from "@/lib/utils"

import { HoverQueue, type HoverAnswer } from "./hover-queue"
import {
  containsPoint,
  HANDLE_CURSORS,
  handlePoint,
  pixelSize,
  RESIZE_HANDLES,
  toolbarPosition,
  windowAt,
  type ResizeHandle,
} from "./region-picker-geometry"
import {
  initialPickerState,
  pickerReducer,
  visibleRect,
  type Grip,
  type Highlight,
  type Selection,
} from "./region-picker-machine"
import { RegionPickerToolbar, type RegionPickerToolbarAction } from "./region-picker-toolbar"
import { useRegionPickerSession, type LoadedFrame } from "./use-region-picker-session"

/** Dim over everything outside the highlight or selection. */
const MASK = "rgb(0 0 0 / 0.42)"
const HANDLE_SIZE = 9
const NUDGE_SMALL = 1
const NUDGE_LARGE = 10

export function RegionPickerOverlay() {
  const { frame, ended, followCursor, release } = useRegionPickerSession()
  if (!frame) return null
  return (
    <RegionPickerStage
      key={`${frame.view.sessionId}#${frame.view.displayGeneration}`}
      frame={frame}
      ended={ended}
      onFollowCursor={followCursor}
      onRelease={release}
    />
  )
}

export interface RegionPickerStageProps {
  frame: LoadedFrame
  ended: RegionPickerEndedNotice | null
  onFollowCursor: () => void
  onRelease: () => void
}

function highlightFromAnswer(answer: HoverAnswer, point: CssPoint): Highlight | null {
  if (answer.kind === "none") return null
  if (answer.kind === "window") {
    return { kind: "window", rect: answer.rect, label: answer.appName, anchor: point }
  }
  const detail = answer.name ?? answer.role
  const label = [answer.appName, detail].filter(Boolean).join(" · ") || null
  return { kind: "element", rect: answer.rect, label, anchor: point }
}

function eventPoint(event: { clientX: number; clientY: number }): CssPoint {
  return { x: event.clientX, y: event.clientY }
}

export function RegionPickerStage({
  frame,
  ended,
  onFollowCursor,
  onRelease,
}: RegionPickerStageProps) {
  const t = useTranslations("regionPicker")
  const { view, url } = frame
  const { sessionId, displayGeneration, display } = view
  const primary = view.source === "windowArea" ? "area" : "image"
  const bounds = useMemo(
    () => ({ width: display.cssWidth, height: display.cssHeight }),
    [display.cssWidth, display.cssHeight]
  )
  const [state, dispatch] = useReducer(pickerReducer, bounds, initialPickerState)
  const { phase } = state
  const over = ended !== null
  const [busy, setBusy] = useState<RegionPickerToolbarAction | null>(null)
  const [toolbarEl, setToolbarEl] = useState<HTMLDivElement | null>(null)
  const toolbarWidth = useElementAxisSize(toolbarEl, "width")
  const toolbarHeight = useElementAxisSize(toolbarEl, "height")
  // Pointers pressed on this window and not yet released. Counted in the
  // capture phase so a press on the strip counts too.
  const heldRef = useRef(0)

  const queueRef = useRef<HoverQueue | null>(null)
  useEffect(() => {
    if (!view.elementSnap) return
    const queue = new HoverQueue({
      send: (seq, point) => regionPickerHitTest(sessionId, displayGeneration, seq, point),
      onAnswer: (answer, point) => {
        if (answer.displayGeneration !== displayGeneration) return
        dispatch({ type: "highlight", highlight: highlightFromAnswer(answer, point) })
      },
    })
    queueRef.current = queue
    return () => {
      queue.dispose()
      queueRef.current = null
    }
  }, [view.elementSnap, sessionId, displayGeneration])

  // The session is over: no more questions, and the host may hide the window
  // as soon as nothing is held.
  useEffect(() => {
    if (!over) return
    queueRef.current?.dispose()
    if (heldRef.current === 0) onRelease()
  }, [over, onRelease])

  const cancel = useCallback(() => {
    cancelRegionPickerFromOverlay(sessionId).catch(() => {})
  }, [sessionId])

  const confirm = useCallback(
    async (selection: Selection, action: RegionPickerConfirmAction) => {
      const request: RegionPickerConfirmRequest = {
        sessionId,
        displayGeneration,
        action,
        rect: selection.rect,
      }
      if (action === "elementRef") {
        if (!selection.target || !view.elementSnap) return
        request.anchor = selection.target.anchor
        request.target = selection.target.kind
        request.expected = selection.target.expected
      }
      dispatch({ type: "confirmStarted" })
      setBusy(action)
      try {
        // On success the host ends the session; its end notice releases us.
        await confirmRegionPicker(request)
      } catch (error) {
        const refusal = asRegionPickError(error)
        if (!refusal) {
          dispatch({ type: "confirmRefused", code: "captureFailed" })
        } else if (regionPickErrorKeepsSession(refusal.code)) {
          dispatch({ type: "confirmRefused", code: refusal.code })
        }
        // Any other refusal has already ended the session on the host.
      } finally {
        setBusy(null)
      }
    },
    [sessionId, displayGeneration, view.elementSnap]
  )

  const adjustable = phase.kind === "adjusting" && !phase.busy && !over ? phase.selection : null

  const onToolbarAction = (action: RegionPickerToolbarAction) => {
    if (action === "cancel") cancel()
    else if (action === "reselect") dispatch({ type: "reselect" })
    else if (adjustable) void confirm(adjustable, action)
  }

  useEffect(() => {
    if (over) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        cancel()
        return
      }
      if (!adjustable) return
      if (event.key === "Enter") {
        // A focused strip button handles its own Enter.
        if ((event.target as HTMLElement | null)?.closest?.("button")) return
        event.preventDefault()
        void confirm(adjustable, primary)
        return
      }
      const step = event.shiftKey ? NUDGE_LARGE : NUDGE_SMALL
      const delta: Record<string, [number, number]> = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, -step],
        ArrowDown: [0, step],
      }
      const move = delta[event.key]
      if (move) {
        event.preventDefault()
        dispatch({ type: "nudge", dx: move[0], dy: move[1] })
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [over, adjustable, cancel, confirm, primary])

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (over) return
    const point = eventPoint(event)
    dispatch({ type: "pointerMove", point })
    if (phase.kind !== "hover") return
    const under = windowAt(view.windows, point)
    if (!under) {
      queueRef.current?.reset()
      if (phase.highlight) dispatch({ type: "highlight", highlight: null })
      return
    }
    // Keep a control highlight while the pointer stays on it; otherwise show
    // the window at once and let the host refine it to a control.
    const current = phase.highlight
    const onSameControl =
      current?.kind === "element" &&
      containsPoint(current.rect, point) &&
      containsPoint(under.rect, current.anchor)
    if (!onSameControl) {
      dispatch({
        type: "highlight",
        highlight: { kind: "window", rect: under.rect, label: under.appName, anchor: point },
      })
    }
    queueRef.current?.push(point)
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    if (over || event.button !== 0) return
    const target = event.target as HTMLElement
    const grip = (target.closest("[data-grip]") as HTMLElement | null)?.dataset.grip as
      Grip | undefined
    event.currentTarget.setPointerCapture?.(event.pointerId)
    dispatch({ type: "pointerDown", point: eventPoint(event), grip: grip ?? null })
  }

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (over || event.button !== 0) return
    dispatch({ type: "pointerUp", point: eventPoint(event) })
  }

  const onPointerLeave = () => {
    // Only before a press: a drag is captured and never leaves.
    if (over || heldRef.current > 0 || phase.kind !== "hover") return
    queueRef.current?.reset()
    onFollowCursor()
  }

  const onContextMenu = (event: React.MouseEvent) => {
    event.preventDefault()
    if (over) return
    if (phase.kind === "adjusting") dispatch({ type: "reselect" })
    else if (phase.kind === "hover") cancel()
  }

  const letGo = () => {
    heldRef.current = Math.max(0, heldRef.current - 1)
    if (over && heldRef.current === 0) onRelease()
  }

  const rect = visibleRect(phase)
  const selecting = phase.kind === "adjusting" || phase.kind === "reshaping"
  const highlight = phase.kind === "hover" || phase.kind === "pressing" ? phase.highlight : null
  const size = rect ? pixelSize(rect, display) : null
  const selection = selecting ? phase.selection : null
  const toolbarAt =
    phase.kind === "adjusting" && toolbarWidth > 0
      ? toolbarPosition(phase.selection.rect, bounds, {
          width: toolbarWidth,
          height: toolbarHeight,
        })
      : null

  return (
    <div
      role="application"
      aria-label={t("overlayLabel")}
      data-testid="region-picker-stage"
      data-phase={phase.kind}
      className="fixed top-0 left-0 touch-none overflow-hidden select-none"
      style={{
        width: bounds.width,
        height: bounds.height,
        cursor: selecting ? "default" : "crosshair",
        backgroundImage: `url("${url}")`,
        backgroundSize: "100% 100%",
        backgroundRepeat: "no-repeat",
      }}
      onPointerDownCapture={() => {
        heldRef.current += 1
      }}
      onPointerUpCapture={letGo}
      onPointerCancelCapture={letGo}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onPointerLeave={onPointerLeave}
      onContextMenu={onContextMenu}
    >
      {over ? null : (
        <>
          {rect ? (
            <div
              aria-hidden
              data-testid="region-picker-cutout"
              className={cn(
                "pointer-events-none absolute",
                selecting
                  ? "outline-2 outline-primary"
                  : "outline-2 outline-primary/80 outline-dashed"
              )}
              style={{
                left: rect.x,
                top: rect.y,
                width: rect.width,
                height: rect.height,
                boxShadow: `0 0 0 100vmax ${MASK}`,
              }}
            />
          ) : (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0"
              style={{ background: MASK }}
            />
          )}

          {selection ? (
            <div
              data-grip="move"
              data-testid="region-picker-selection"
              className="absolute"
              style={{
                left: selection.rect.x,
                top: selection.rect.y,
                width: selection.rect.width,
                height: selection.rect.height,
                cursor: phase.kind === "adjusting" && phase.busy ? "progress" : "move",
              }}
              onDoubleClick={() => {
                if (adjustable) void confirm(adjustable, primary)
              }}
            />
          ) : null}

          {selection
            ? RESIZE_HANDLES.map((handle: ResizeHandle) => {
                const at = handlePoint(selection.rect, handle)
                return (
                  <Surface
                    layer="overlay"
                    key={handle}
                    aria-hidden
                    data-grip={handle}
                    data-testid={`region-picker-handle-${handle}`}
                    className="absolute rounded-xs border border-primary bg-background"
                    style={{
                      left: at.x - HANDLE_SIZE / 2,
                      top: at.y - HANDLE_SIZE / 2,
                      width: HANDLE_SIZE,
                      height: HANDLE_SIZE,
                      cursor: HANDLE_CURSORS[handle],
                    }}
                  />
                )
              })
            : null}

          {rect && size ? (
            <div
              aria-hidden
              className="pointer-events-none absolute flex max-w-[60%] items-center gap-1.5 rounded-md bg-black/70 px-1.5 py-0.5 text-[11px] font-medium text-white tabular-nums"
              style={{ left: rect.x, top: Math.max(rect.y - 22, 2) }}
            >
              <span>{t("size", { width: size.width, height: size.height })}</span>
              {highlight?.label || selection?.target?.label ? (
                <span className="truncate opacity-80">
                  {highlight?.label ?? selection?.target?.label}
                </span>
              ) : null}
            </div>
          ) : null}

          {phase.kind === "hover" ? (
            <div
              role="status"
              className="pointer-events-none absolute top-6 left-1/2 flex -translate-x-1/2 flex-col items-center gap-1 rounded-xl bg-black/70 px-3 py-2 text-center text-xs text-white"
            >
              <span>
                {primary === "area"
                  ? t("hint.windowArea")
                  : highlight
                    ? view.elementSnap
                      ? t("hint.select")
                      : t("hint.selectWindows")
                    : t("hint.wholeDisplay")}
              </span>
              <span className="opacity-70">{t("hint.escape")}</span>
              {view.elementSnap ? null : (
                <span className="opacity-70">{t("hint.elementSnapOff")}</span>
              )}
            </div>
          ) : null}

          {phase.kind === "adjusting" ? (
            <RegionPickerToolbar
              ref={setToolbarEl}
              style={
                toolbarAt
                  ? { left: toolbarAt.x, top: toolbarAt.y }
                  : // Measured off screen first, then placed.
                    { left: -10_000, top: -10_000 }
              }
              primary={primary}
              referenceTarget={
                primary === "image" && view.elementSnap && phase.selection.target
                  ? phase.selection.target.kind
                  : null
              }
              busy={busy}
              error={phase.error}
              onAction={onToolbarAction}
            />
          ) : null}
        </>
      )}
    </div>
  )
}
