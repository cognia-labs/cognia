"use client"

import {
  useRef,
  type ClipboardEvent,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  type WheelEvent,
} from "react"

import type { LocalBrowserInput } from "@/lib/browser/local-input-queue"
import { canvasPointToFrame } from "@/lib/browser/remote-stream"

/** The picture on the canvas: its size in page pixels, and the frame it came from. */
export interface CanvasPicture {
  width: number
  height: number
  sequence?: number
}

/** Nothing is painted, so there is nothing to point at. */
export const NO_PICTURE: CanvasPicture = { width: 0, height: 0 }

export interface CanvasInputOptions {
  picture: RefObject<CanvasPicture>
  /** The page the canvas is showing, when its host knows it. */
  pageId?: string
  /** False while the page is not taking input: nothing is sent or swallowed. */
  enabled: boolean
  /** Answers false when the input was not taken. */
  send: (input: LocalBrowserInput) => boolean
  /** Takes the next press instead of the page, e.g. to pick an element. */
  pick?: (event: PointerEvent<HTMLCanvasElement>) => void
  /** A press went to the page. */
  onPress?: (event: MouseEvent<HTMLCanvasElement>) => void
  /** Answers true for a key the host handles itself. */
  takeKey?: (event: KeyboardEvent<HTMLCanvasElement>) => boolean
}

export interface CanvasInput {
  /** Spread onto the canvas. */
  handlers: {
    onContextMenu: (event: MouseEvent<HTMLCanvasElement>) => void
    onPointerDown: (event: PointerEvent<HTMLCanvasElement>) => void
    onMouseDown: (event: MouseEvent<HTMLCanvasElement>) => void
    onPointerMove: (event: PointerEvent<HTMLCanvasElement>) => void
    onPointerUp: (event: PointerEvent<HTMLCanvasElement>) => void
    onMouseUp: (event: MouseEvent<HTMLCanvasElement>) => void
    onPointerCancel: (event: PointerEvent<HTMLCanvasElement>) => void
    onLostPointerCapture: (event: PointerEvent<HTMLCanvasElement>) => void
    onWheel: (event: WheelEvent<HTMLCanvasElement>) => void
    onKeyDown: (event: KeyboardEvent<HTMLCanvasElement>) => void
    onKeyUp: (event: KeyboardEvent<HTMLCanvasElement>) => void
    onBlur: () => void
    onPaste: (event: ClipboardEvent<HTMLCanvasElement>) => void
    onBeforeInput: (event: FormEvent<HTMLCanvasElement>) => void
    onCompositionStart: () => void
    onCompositionEnd: (event: CompositionEvent<HTMLCanvasElement>) => void
  }
  /** The page pixel under an event, or null when it is not on the page. */
  pointAt: (event: MouseEvent<HTMLCanvasElement>) => { x: number; y: number } | null
  typeText: (text: string) => void
}

/** Whose picture an input was aimed at. */
type Aim = Pick<LocalBrowserInput, "pageId" | "frameSequence">

/** How far a finger may wander and still be tapping. */
const TAP_SLOP = 8

const BUTTONS = ["left", "middle", "right", "back", "forward"]

function modifiersOf(event: {
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
}): number {
  return (
    (event.altKey ? 1 : 0) |
    (event.ctrlKey ? 2 : 0) |
    (event.metaKey ? 4 : 0) |
    (event.shiftKey ? 8 : 0)
  )
}

/**
 * A person's mouse, touch and keyboard on a canvas that shows a page, as the
 * input the page would have seen itself.
 *
 * Every input names the picture it was aimed at, and one that belongs to an
 * earlier one (a release, a drag, a repeated key) names that one's: pictures
 * change while input is on its way, and the page behind them can too.
 */
export function useCanvasInput({
  picture,
  pageId,
  enabled,
  send,
  pick,
  onPress,
  takeKey,
}: CanvasInputOptions): CanvasInput {
  /** Mouse buttons the page was told are down, in the order they went down. */
  const buttons = useRef(new Map<number, { aim: Aim; clickCount: number }>())
  /** Keys the page was told are down. */
  const keys = useRef(new Map<string, { aim: Aim; key: string; code: string }>())
  const lastPoint = useRef({ x: 0, y: 0 })
  const pointerType = useRef("")
  const composition = useRef<Aim | null>(null)
  const touch = useRef<{
    pointerId: number
    aim: Aim
    start: { x: number; y: number }
    last: { x: number; y: number }
    scrolled: boolean
  } | null>(null)

  const aimNow = (): Aim => {
    const { sequence } = picture.current
    return {
      ...(pageId ? { pageId } : {}),
      ...(sequence === undefined ? {} : { frameSequence: sequence }),
    }
  }
  const dispatch = (
    kind: LocalBrowserInput["kind"],
    payload: Record<string, unknown>,
    aim: Aim = aimNow()
  ) => enabled && send({ kind, payload, ...aim })

  const pointAt = (
    event: { clientX: number; clientY: number; currentTarget: HTMLCanvasElement },
    clamp = false
  ) =>
    canvasPointToFrame(
      { x: event.clientX, y: event.clientY },
      event.currentTarget.getBoundingClientRect(),
      picture.current,
      clamp
    )

  const press = (event: MouseEvent<HTMLCanvasElement>, clickCount: number) => {
    const point = pointAt(event, buttons.current.size > 0)
    const button = BUTTONS[event.button]
    if (!point || !button) return
    const [drag] = buttons.current.values()
    const aim = drag?.aim ?? aimNow()
    const payload = {
      type: "mousePressed",
      ...point,
      button,
      buttons: event.buttons,
      clickCount,
      modifiers: modifiersOf(event),
    }
    if (!dispatch("mouse", payload, aim)) return
    lastPoint.current = point
    buttons.current.set(event.button, { aim, clickCount })
    onPress?.(event)
  }

  const release = (button: number, event?: MouseEvent<HTMLCanvasElement>) => {
    const pressed = buttons.current.get(button)
    if (!pressed) return
    buttons.current.delete(button)
    const payload = {
      type: "mouseReleased",
      ...((event && pointAt(event, true)) ?? lastPoint.current),
      button: BUTTONS[button],
      buttons: event?.buttons ?? 0,
      clickCount: pressed.clickCount,
      modifiers: event ? modifiersOf(event) : 0,
    }
    dispatch("mouse", payload, pressed.aim)
  }

  const letGo = (event: PointerEvent<HTMLCanvasElement>) => {
    if (touch.current?.pointerId === event.pointerId) touch.current = null
    if (event.pointerType !== "touch") releaseAll()
  }

  const releaseAll = () => {
    for (const button of [...buttons.current.keys()]) release(button)
  }

  const scroll = (
    event: MouseEvent<HTMLCanvasElement>,
    deltaX: number,
    deltaY: number,
    gesture?: Aim
  ) => {
    const point = pointAt(event, gesture !== undefined)
    if (!point) return
    const payload = { type: "mouseWheel", ...point, deltaX, deltaY, modifiers: modifiersOf(event) }
    dispatch("mouse", payload, gesture)
  }

  const key = (event: KeyboardEvent<HTMLCanvasElement>, type: "keyDown" | "keyUp") => {
    const composing =
      composition.current ||
      event.nativeEvent.isComposing ||
      event.key === "Process" ||
      event.keyCode === 229
    if (!enabled || composing) return
    event.preventDefault()
    const id = event.code || event.key
    const held = keys.current.get(id)
    const payload = { type, key: event.key, code: event.code, modifiers: modifiersOf(event) }
    if (type === "keyUp") {
      keys.current.delete(id)
      if (held) dispatch("key", payload, held.aim)
      return
    }
    const aim = event.repeat && held ? held.aim : aimNow()
    const typed = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey
    if (dispatch("key", typed ? { ...payload, text: event.key } : payload, aim))
      keys.current.set(id, { aim, key: event.key, code: event.code })
  }

  const typeText = (text: string, aim?: Aim) => {
    if (text) dispatch("key", { type: "char", text }, aim)
  }

  return {
    pointAt: (event) => pointAt(event),
    typeText: (text) => typeText(text),
    handlers: {
      onContextMenu: (event) => event.preventDefault(),
      onPointerDown(event) {
        event.currentTarget.focus()
        pointerType.current = event.pointerType
        if (pick) return pick(event)
        if (!enabled) return
        if (event.pointerType === "touch") {
          if (!pointAt(event)) return
          const at = { x: event.clientX, y: event.clientY }
          touch.current = {
            pointerId: event.pointerId,
            aim: aimNow(),
            start: at,
            last: at,
            scrolled: false,
          }
          return
        }
        event.currentTarget.setPointerCapture?.(event.pointerId)
        // A mouse is pressed by its mousedown, which alone counts the clicks.
        if (event.pointerType === "pen") press(event, 1)
      },
      onMouseDown(event) {
        // A touch or a pen is followed by an emulated one.
        if (pick || pointerType.current === "touch" || pointerType.current === "pen") return
        press(event, Math.max(1, event.detail))
      },
      onPointerMove(event) {
        if (event.pointerType === "touch") {
          const finger = touch.current
          if (!finger || finger.pointerId !== event.pointerId) return
          const { start, last } = finger
          finger.scrolled ||=
            Math.hypot(event.clientX - start.x, event.clientY - start.y) >= TAP_SLOP
          if (!finger.scrolled) return
          finger.last = { x: event.clientX, y: event.clientY }
          const deltaX = last.x - event.clientX
          const deltaY = last.y - event.clientY
          if (deltaX || deltaY) scroll(event, deltaX, deltaY, finger.aim)
          return
        }
        const [drag] = buttons.current.entries()
        const point = pointAt(event, !!drag)
        if (!point) return
        lastPoint.current = point
        // Chromium drags and selects only while the move names the held button.
        const payload = {
          type: "mouseMoved",
          ...point,
          button: drag ? BUTTONS[drag[0]] : "none",
          buttons: drag ? event.buttons : 0,
          modifiers: modifiersOf(event),
        }
        dispatch("mouse", payload, drag?.[1].aim)
      },
      onPointerUp(event) {
        if (event.pointerType !== "touch") return release(event.button, event)
        const finger = touch.current
        if (!finger || finger.pointerId !== event.pointerId) return
        touch.current = null
        const point = finger.scrolled ? null : pointAt(event, true)
        if (!point) return
        const tap = { ...point, button: "left", clickCount: 1, modifiers: 0 }
        if (!dispatch("mouse", { type: "mousePressed", ...tap, buttons: 1 }, finger.aim)) return
        dispatch("mouse", { type: "mouseReleased", ...tap, buttons: 0 }, finger.aim)
        onPress?.(event)
      },
      // A second button is pressed and released without a pointer event.
      onMouseUp: (event) => release(event.button, event),
      onPointerCancel: letGo,
      onLostPointerCapture: letGo,
      onWheel: (event) => scroll(event, event.deltaX, event.deltaY),
      onKeyDown(event) {
        if (!takeKey?.(event)) key(event, "keyDown")
      },
      onKeyUp: (event) => key(event, "keyUp"),
      onBlur() {
        touch.current = null
        releaseAll()
        for (const { aim, ...held } of keys.current.values())
          dispatch("key", { type: "keyUp", ...held, modifiers: 0 }, aim)
        keys.current.clear()
      },
      onPaste(event) {
        const text = event.clipboardData?.getData("text/plain")
        if (!enabled || !text) return
        event.preventDefault()
        typeText(text)
      },
      onBeforeInput: (event) => event.preventDefault(),
      onCompositionStart() {
        composition.current = aimNow()
      },
      onCompositionEnd(event) {
        const aim = composition.current ?? undefined
        composition.current = null
        typeText(event.data, aim)
        event.currentTarget.textContent = ""
      },
    },
  }
}
