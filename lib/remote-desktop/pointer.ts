/** How a desktop picture reads pointers and wheels, for every viewer that sends input. */
import type { Point, UiAction } from "@/lib/automation/types"
import type { NativeUiAction } from "./frames"

export type PressedButton = "left" | "middle" | "right"

/** `null` for a button the desktop has no gesture for, so it never turns into a left click. */
export function pressedButton(button: number): PressedButton | null {
  return (["left", "middle", "right"] as const)[button] ?? null
}

/** The desktop pixel under the pointer, or `null` outside the picture. */
export function surfacePoint(
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  clientX: number,
  clientY: number,
  width: number,
  height: number
): Point | null {
  const x = clientX - rect.left
  const y = clientY - rect.top
  if (!rect.width || !rect.height || x < 0 || y < 0 || x > rect.width || y > rect.height)
    return null
  return {
    x: Math.min(width - 1, Math.floor((x / rect.width) * width)),
    y: Math.min(height - 1, Math.floor((y / rect.height) * height)),
  }
}

/** A press and its release in one place is a click, otherwise a drag. */
export function pressAction(
  from: Point,
  to: Point,
  button: PressedButton,
  count = 1
): NativeUiAction {
  return Math.hypot(to.x - from.x, to.y - from.y) > 4
    ? { kind: "drag", to, opts: { button } }
    : { kind: "click", button, count }
}

/** Browser wheel deltas may be pixels, lines or pages. */
export function wheelAction(
  event: Pick<WheelEvent, "deltaMode" | "deltaX" | "deltaY">,
  pageHeight: number
): NativeUiAction {
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pageHeight : 1
  return {
    kind: "scroll",
    opts: { dx: Math.round(event.deltaX * unit), dy: Math.round(event.deltaY * unit) },
  }
}

/** Clicks and drags decide where the following keys go. */
export function placesFocus(action: UiAction): boolean {
  return action.kind === "click" || action.kind === "drag"
}

interface AimedAction {
  action: UiAction
  point?: Point | null
}
/** The second press of a double click aims at what the first one already did. */
export function repeatsClick(input: AimedAction, earlier: AimedAction | undefined): boolean {
  return (
    input.action.kind === "click" &&
    earlier?.action.kind === "click" &&
    input.action.button === earlier.action.button &&
    Math.hypot(
      (input.point?.x ?? 0) - (earlier.point?.x ?? 0),
      (input.point?.y ?? 0) - (earlier.point?.y ?? 0)
    ) <= 4
  )
}
