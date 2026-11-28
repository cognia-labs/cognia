/**
 * The region picker overlay's interaction state, as a pure reducer.
 *
 * hover ──press──▶ pressing ──moves past the threshold──▶ dragging
 *   ▲                 │ release (a click)                    │ release
 *   │                 ▼                                      ▼
 *   └──reselect─── adjusting ◀──────────────── reshaping (handle / move)
 *
 * A click snaps to what was highlighted (a control or a window, the whole
 * display over the desktop); a drag draws a free rectangle. In `adjusting`
 * the selection can be reshaped by its handles or moved, and confirmed; a
 * press outside it drops it (a drag there draws a new one). A
 * selection that is reshaped stops being a snap: its image no longer matches
 * the control, so "add as reference" goes away with it.
 *
 * Side effects — hit tests, confirm, cancel, release — belong to the
 * component; this only decides what the pointer and keys mean.
 */

import type { CssPoint, CssRect, RegionPickErrorCode } from "@/lib/tauri/region-picker"

import {
  containsPoint,
  exceedsDragThreshold,
  isSelectableRect,
  moveRect,
  rectFromPoints,
  resizeRect,
  sameRect,
  clampPoint,
  type ResizeHandle,
  type Size,
} from "./region-picker-geometry"

export type TargetKind = "element" | "window"

/** What the pointer is over while nothing is pressed. */
export interface Highlight {
  kind: TargetKind
  rect: CssRect
  /** The application, or the control's name: the label next to the highlight. */
  label: string | null
  /** Where the pointer was when this was highlighted. */
  anchor: CssPoint
}

/** A snapped selection remembers what it snapped to. */
export interface SelectionTarget {
  kind: TargetKind
  anchor: CssPoint
  /** The target's rect when it was highlighted. */
  expected: CssRect
  label: string | null
}

export interface Selection {
  rect: CssRect
  target: SelectionTarget | null
}

export type Grip = ResizeHandle | "move"

export type PickerPhase =
  | { kind: "hover"; highlight: Highlight | null }
  | {
      kind: "pressing"
      origin: CssPoint
      highlight: Highlight | null
      /** Pressed outside an existing selection: a click only drops it. */
      restart: boolean
    }
  | { kind: "dragging"; origin: CssPoint; rect: CssRect }
  | {
      kind: "adjusting"
      selection: Selection
      /** A refusal the user can act on without leaving the overlay. */
      error: RegionPickErrorCode | null
      busy: boolean
    }
  | {
      kind: "reshaping"
      selection: Selection
      grip: Grip
      origin: CssPoint
      /** The selection when the gesture began; the target is judged against it. */
      base: Selection
    }

export interface PickerState {
  bounds: Size
  phase: PickerPhase
}

export type PickerAction =
  | { type: "reset"; bounds: Size }
  | { type: "highlight"; highlight: Highlight | null }
  | { type: "pointerMove"; point: CssPoint }
  /** `grip` is set when the press landed on a handle or inside the selection. */
  | { type: "pointerDown"; point: CssPoint; grip: Grip | null }
  | { type: "pointerUp"; point: CssPoint }
  /** Right click or the toolbar's "Reselect": back to hovering. */
  | { type: "reselect" }
  | { type: "nudge"; dx: number; dy: number }
  | { type: "confirmStarted" }
  | { type: "confirmRefused"; code: RegionPickErrorCode }

export function initialPickerState(bounds: Size): PickerState {
  return { bounds, phase: { kind: "hover", highlight: null } }
}

function fullDisplay(bounds: Size): CssRect {
  return { x: 0, y: 0, width: bounds.width, height: bounds.height }
}

function adjusting(selection: Selection): PickerPhase {
  return { kind: "adjusting", selection, error: null, busy: false }
}

/** What a click (press and release without a drag) selects. */
function clickSelection(highlight: Highlight | null, bounds: Size): Selection {
  if (!highlight) return { rect: fullDisplay(bounds), target: null }
  return {
    rect: highlight.rect,
    target: {
      kind: highlight.kind,
      anchor: highlight.anchor,
      expected: highlight.rect,
      label: highlight.label,
    },
  }
}

/** A reshaped selection keeps its target only while its rect still matches it. */
function reshaped(selection: Selection, rect: CssRect): Selection {
  const target = selection.target && sameRect(rect, selection.target.expected) ? selection.target : null
  return { rect, target }
}

export function pickerReducer(state: PickerState, action: PickerAction): PickerState {
  const { bounds, phase } = state
  switch (action.type) {
    case "reset":
      return initialPickerState(action.bounds)

    case "highlight":
      if (phase.kind === "hover" || phase.kind === "pressing") {
        return { bounds, phase: { ...phase, highlight: action.highlight } }
      }
      return state

    case "pointerMove": {
      const point = clampPoint(action.point, bounds)
      if (phase.kind === "pressing" && exceedsDragThreshold(phase.origin, point)) {
        return {
          bounds,
          phase: { kind: "dragging", origin: phase.origin, rect: rectFromPoints(phase.origin, point) },
        }
      }
      if (phase.kind === "dragging") {
        return { bounds, phase: { ...phase, rect: rectFromPoints(phase.origin, point) } }
      }
      if (phase.kind === "reshaping") {
        const dx = point.x - phase.origin.x
        const dy = point.y - phase.origin.y
        const rect =
          phase.grip === "move"
            ? moveRect(phase.base.rect, dx, dy, bounds)
            : resizeRect(phase.base.rect, phase.grip, dx, dy, bounds)
        return { bounds, phase: { ...phase, selection: reshaped(phase.base, rect) } }
      }
      return state
    }

    case "pointerDown": {
      const point = clampPoint(action.point, bounds)
      if (phase.kind === "hover") {
        return {
          bounds,
          phase: { kind: "pressing", origin: point, highlight: phase.highlight, restart: false },
        }
      }
      if (phase.kind === "adjusting") {
        if (phase.busy) return state
        if (action.grip) {
          return {
            bounds,
            phase: {
              kind: "reshaping",
              selection: phase.selection,
              grip: action.grip,
              origin: point,
              base: phase.selection,
            },
          }
        }
        // A press outside the selection drops it: a drag draws a new one, a
        // click goes back to hovering.
        return {
          bounds,
          phase: { kind: "pressing", origin: point, highlight: null, restart: true },
        }
      }
      return state
    }

    case "pointerUp": {
      if (phase.kind === "pressing") {
        if (phase.restart) return { bounds, phase: { kind: "hover", highlight: null } }
        return { bounds, phase: adjusting(clickSelection(phase.highlight, bounds)) }
      }
      if (phase.kind === "dragging") {
        if (!isSelectableRect(phase.rect)) {
          return { bounds, phase: { kind: "hover", highlight: null } }
        }
        return { bounds, phase: adjusting({ rect: phase.rect, target: null }) }
      }
      if (phase.kind === "reshaping") {
        // Collapsing the selection by its handles keeps the last usable one.
        const selection = isSelectableRect(phase.selection.rect) ? phase.selection : phase.base
        return { bounds, phase: adjusting(selection) }
      }
      return state
    }

    case "reselect":
      if (phase.kind === "adjusting" && phase.busy) return state
      return { bounds, phase: { kind: "hover", highlight: null } }

    case "nudge":
      if (phase.kind !== "adjusting" || phase.busy) return state
      return {
        bounds,
        phase: adjusting(
          reshaped(phase.selection, moveRect(phase.selection.rect, action.dx, action.dy, bounds))
        ),
      }

    case "confirmStarted":
      if (phase.kind !== "adjusting") return state
      return { bounds, phase: { ...phase, busy: true, error: null } }

    case "confirmRefused":
      if (phase.kind !== "adjusting") return state
      return { bounds, phase: { ...phase, busy: false, error: action.code } }
  }
}

/** Whether a press at `point` lands inside the current selection. */
export function pressInsideSelection(phase: PickerPhase, point: CssPoint): boolean {
  return phase.kind === "adjusting" && containsPoint(phase.selection.rect, point)
}

/** The rect the mask cuts out, if any. */
export function visibleRect(phase: PickerPhase): CssRect | null {
  switch (phase.kind) {
    case "hover":
    case "pressing":
      return phase.highlight?.rect ?? null
    case "dragging":
      return phase.rect
    case "adjusting":
    case "reshaping":
      return phase.selection.rect
  }
}
