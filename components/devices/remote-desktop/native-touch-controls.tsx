"use client"

import { useEffect, useImperativeHandle, useLayoutEffect, useState, type RefObject } from "react"
import {
  KEYSYM,
  MODIFIER_KEYSYM,
  TouchKeyBar,
  TouchTrackpadLayer,
  type Modifier,
  type TouchInputMode,
  type TouchLabels,
  type TouchPoint,
  type TouchSurfaceSink,
} from "@cognia/plugin-ui"
import type { Point } from "@/lib/automation/types"
import type { NativeUiAction } from "@/lib/remote-desktop/frames"

/** `seen` is false for a gesture that began before its picture was on screen. */
type SendInput = (action: NativeUiAction, point: Point | null, seen?: boolean) => void
interface Geometry {
  width: number
  height: number
  displayWidth: number
  displayHeight: number
}

/** Gesture-to-UiAction adapter belongs to the native viewer, not the kit or RFB.
 * A tap waits for a second one to become a double click. Whatever else comes
 * first ends that wait: the tap may have moved the focus the next input needs.
 */
export class NativeTouchAdapter implements TouchSurfaceSink {
  private down: {
    send: SendInput
    point: Point
    at: number
    button: "left" | "right"
    longPress: boolean
    width: number
    height: number
  } | null = null
  private click: { send: SendInput; point: Point; timer: ReturnType<typeof setTimeout> } | null =
    null
  private modifiers = new Set<Modifier>()
  private tapSender?: SendInput
  // Trackpad taps synthesize both mouse edges on release. Pin their source
  // when the finger lands, before a newly painted frame can replace it.
  beginTouch(seen = true) {
    const send = this.send
    this.tapSender = seen ? send : (action, point) => send(action, point, false)
  }
  constructor(
    private geometry: () => Geometry | null,
    private send: SendInput
  ) {}
  update(geometry: () => Geometry | null, send: SendInput) {
    this.geometry = geometry
    this.send = send
  }
  private point(at: TouchPoint): Point | null {
    const size = this.geometry()
    if (!size?.displayWidth || !size.displayHeight) return null
    return {
      x: Math.max(0, Math.min(size.width - 1, Math.floor((at.x * size.width) / size.displayWidth))),
      y: Math.max(
        0,
        Math.min(size.height - 1, Math.floor((at.y * size.height) / size.displayHeight))
      ),
    }
  }
  pointer = (at: TouchPoint, buttons: number, longPress = false) => {
    const point = this.point(at)
    const size = this.geometry()
    if (!point || !size) return
    if (buttons && !this.down) {
      this.down = {
        send: this.tapSender ?? this.send,
        point,
        at: Date.now(),
        button: buttons & 2 ? "right" : "left",
        longPress,
        width: size.width,
        height: size.height,
      }
      this.tapSender = undefined
    } else if (!buttons && this.down) {
      const from = this.down
      this.down = null
      if (size.width !== from.width || size.height !== from.height) return
      if (Math.hypot(point.x - from.point.x, point.y - from.point.y) > 4) {
        this.settleTap()
        from.send({ kind: "drag", to: point, opts: { button: from.button } }, from.point)
      } else if (from.button === "right" || from.longPress || Date.now() - from.at >= 500) {
        this.settleTap()
        from.send({ kind: "click", button: "right", count: 1 }, point)
      } else if (
        this.click &&
        Math.hypot(point.x - this.click.point.x, point.y - this.click.point.y) <= 4
      ) {
        const send = this.click.send
        clearTimeout(this.click.timer)
        this.click = null
        send({ kind: "click", button: "left", count: 2 }, point)
      } else {
        this.settleTap()
        this.click = { send: from.send, point, timer: setTimeout(this.settleTap, 300) }
      }
    }
  }
  scroll = (at: TouchPoint, dy: number) => {
    const point = this.point(at)
    this.settleTap()
    if (point) this.send({ kind: "scroll", opts: { dx: 0, dy: Math.round(dy) } }, point)
  }
  /** Send a tap that still waits for a second one. */
  settleTap = () => {
    if (!this.click) return
    const { send, point, timer } = this.click
    clearTimeout(timer)
    this.click = null
    send({ kind: "click", button: "left", count: 1 }, point)
  }
  /** The press in progress ends without an action; a tap already made stays. */
  cancel = () => {
    this.tapSender = undefined
    this.down = null
  }
  discard() {
    this.cancel()
    this.modifiers.clear()
    if (this.click) clearTimeout(this.click.timer)
    this.click = null
  }
  sendKey = (keysym: number, down?: boolean) => {
    const modifier = (Object.keys(MODIFIER_KEYSYM) as Modifier[]).find(
      (key) => MODIFIER_KEYSYM[key] === keysym
    )
    if (modifier) {
      if (down) this.modifiers.add(modifier)
      else this.modifiers.delete(modifier)
      return
    }
    if (down) return
    this.settleTap()
    const names: Record<number, string> = {
      [KEYSYM.BackSpace]: "Backspace",
      [KEYSYM.Tab]: "Tab",
      [KEYSYM.Return]: "Enter",
      [KEYSYM.Escape]: "Escape",
      [KEYSYM.Left]: "ArrowLeft",
      [KEYSYM.Up]: "ArrowUp",
      [KEYSYM.Right]: "ArrowRight",
      [KEYSYM.Down]: "ArrowDown",
    }
    const char =
      keysym < 0x100
        ? String.fromCodePoint(keysym)
        : keysym >= 0x01000000
          ? String.fromCodePoint(keysym - 0x01000000)
          : null
    if (names[keysym] || this.modifiers.size) {
      this.send(
        {
          kind: "pressKey",
          chord: [
            ...this.modifiers,
            names[keysym] ?? (char === " " ? "Space" : char === "+" ? "Plus" : char),
          ].join("+"),
        },
        null
      )
    } else if (char) this.send({ kind: "typeText", text: char }, null)
  }
  sendText = (text: string, modifiers: readonly Modifier[]) => {
    if (!text) return
    this.settleTap()
    if (!modifiers.length) {
      this.send({ kind: "typeText", text }, null)
      return
    }
    const [first, ...rest] = Array.from(text)
    this.send(
      {
        kind: "pressKey",
        chord: [...modifiers, first === " " ? "Space" : first === "+" ? "Plus" : first].join("+"),
      },
      null
    )
    if (rest.length) this.send({ kind: "typeText", text: rest.join("") }, null)
  }
}

/** Mounted only while this viewer holds control. The adapter never sends held input. */
export function NativeTouchControls({
  surface,
  width,
  height,
  labels,
  input,
  painted,
  settleRef,
}: {
  surface: () => HTMLElement | null
  width: number
  height: number
  labels: TouchLabels
  input: SendInput
  /** Whether the current picture is on screen yet. */
  painted: () => boolean
  /** Lets a viewer put its own keys and text behind a tap that still waits. */
  settleRef?: RefObject<(() => void) | null>
}) {
  const [mode, setMode] = useState<TouchInputMode>("trackpad")
  const geometry = () => {
    const rect = surface()?.getBoundingClientRect()
    return rect ? { width, height, displayWidth: rect.width, displayHeight: rect.height } : null
  }
  const [adapter] = useState(() => new NativeTouchAdapter(geometry, input))
  useLayoutEffect(() => {
    adapter.update(geometry, input)
  })
  useEffect(() => () => adapter.discard(), [adapter])
  useImperativeHandle(settleRef, () => adapter.settleTap, [adapter])
  return (
    <>
      <div
        className="contents"
        onPointerDownCapture={(event) => {
          if (event.isPrimary) adapter.beginTouch(painted())
        }}
      >
        <TouchTrackpadLayer canvas={surface} labels={labels} inputMode={mode} sink={adapter} />
      </div>
      <div className="relative">
        <TouchKeyBar
          labels={labels}
          sendKey={adapter.sendKey}
          sendText={adapter.sendText}
          sendCtrlAltDel={() => {
            adapter.settleTap()
            input({ kind: "pressKey", chord: "ctrl+alt+Delete" }, null)
          }}
          inputMode={mode}
          onInputModeChange={(next) => {
            adapter.settleTap()
            adapter.cancel()
            setMode(next)
          }}
        />
      </div>
    </>
  )
}
