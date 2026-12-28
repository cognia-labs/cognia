/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"
import type { ComponentProps, RefObject } from "react"

import type { LocalBrowserInput } from "@/lib/browser/local-input-queue"
import { useCanvasInput, type CanvasInputOptions, type CanvasPicture } from "./use-canvas-input"

const send = jest.fn((_input: LocalBrowserInput) => true)
/** A 600×300 page on a 600×600 canvas: bars above 150 and below 450. */
const picture: RefObject<CanvasPicture> = { current: { width: 600, height: 300, sequence: 1 } }

function Canvas(props: Partial<CanvasInputOptions>) {
  const { handlers, typeText } = useCanvasInput({ picture, enabled: true, send, ...props })
  return (
    <>
      <canvas role="application" tabIndex={0} {...handlers} />
      <button onClick={() => typeText("handed")} />
    </>
  )
}

function setup(props: ComponentProps<typeof Canvas> = {}) {
  const view = render(<Canvas {...props} />)
  const canvas = screen.getByRole("application") as HTMLCanvasElement
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 600, 600)
  return { canvas, update: (next: typeof props) => view.rerender(<Canvas {...next} />) }
}

const at = (x: number, y: number) => ({ clientX: x, clientY: y })
const paint = (sequence: number) => (picture.current = { ...picture.current, sequence })
const sent = () => send.mock.calls.map(([input]) => input)
const types = () => sent().map((input) => input.payload.type)

/** What a browser fires for one press: pointer events count no clicks, mouse events do. */
function mouse(canvas: HTMLElement, detail: number, down: object, up: object = down) {
  fireEvent.pointerDown(canvas, { pointerType: "mouse", buttons: 1, ...down })
  fireEvent.mouseDown(canvas, { detail, buttons: 1, ...down })
  fireEvent.pointerUp(canvas, { pointerType: "mouse", ...up })
  fireEvent.mouseUp(canvas, { detail, ...up })
  fireEvent.click(canvas, { detail, ...up })
}

beforeEach(() => {
  send.mockReset().mockReturnValue(true)
  paint(1)
})

describe("the mouse", () => {
  it("counts the clicks of a double click", () => {
    const { canvas } = setup()
    mouse(canvas, 1, at(40, 200))
    mouse(canvas, 2, at(40, 200))
    expect(sent().map(({ payload }) => [payload.type, payload.clickCount])).toEqual([
      ["mousePressed", 1],
      ["mouseReleased", 1],
      ["mousePressed", 2],
      ["mouseReleased", 2],
    ])
  })

  it("presses nothing in the bars around the page", () => {
    const onPress = jest.fn()
    const { canvas } = setup({ onPress })
    mouse(canvas, 1, at(40, 50))
    fireEvent.pointerMove(canvas, at(40, 60))
    fireEvent.wheel(canvas, { deltaY: 10, ...at(40, 500) })
    expect(send).not.toHaveBeenCalled()
    expect(onPress).not.toHaveBeenCalled()
    mouse(canvas, 1, at(40, 160))
    expect(sent()[0].payload).toMatchObject({ x: 40, y: 10 })
    expect(onPress).toHaveBeenCalledTimes(1)
  })

  it("keeps a drag that leaves the page, up to its release", () => {
    const { canvas } = setup()
    canvas.setPointerCapture = jest.fn()
    fireEvent.pointerDown(canvas, { pointerId: 4, buttons: 1, ...at(40, 200) })
    expect(canvas.setPointerCapture).toHaveBeenCalledWith(4)
    fireEvent.mouseDown(canvas, { detail: 1, buttons: 1, ...at(40, 200) })
    fireEvent.pointerMove(canvas, { buttons: 1, ...at(700, 900) })
    fireEvent.pointerUp(canvas, at(700, 900))
    expect(sent().map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ type: "mousePressed", x: 40, y: 50 }),
      expect.objectContaining({ type: "mouseMoved", x: 599, y: 299, button: "left", buttons: 1 }),
      expect.objectContaining({ type: "mouseReleased", x: 599, y: 299, button: "left" }),
    ])
  })

  it("does not tell the page of a button that was pressed elsewhere", () => {
    const { canvas } = setup()
    fireEvent.pointerMove(canvas, { buttons: 1, ...at(40, 200) })
    fireEvent.pointerUp(canvas, at(40, 200))
    expect(sent()).toHaveLength(1)
    expect(sent()[0].payload).toMatchObject({ type: "mouseMoved", button: "none", buttons: 0 })
  })

  it("holds two buttons apart", () => {
    const { canvas } = setup()
    fireEvent.pointerDown(canvas, { button: 0, buttons: 1, ...at(40, 200) })
    fireEvent.mouseDown(canvas, { button: 0, buttons: 1, ...at(40, 200) })
    // The second button has no pointerdown or pointerup of its own.
    fireEvent.mouseDown(canvas, { button: 2, buttons: 3, ...at(40, 200) })
    fireEvent.mouseUp(canvas, { button: 2, buttons: 1, ...at(40, 200) })
    fireEvent.pointerUp(canvas, { button: 0, ...at(40, 200) })
    fireEvent.mouseUp(canvas, { button: 0, ...at(40, 200) })
    expect(sent().map(({ payload }) => [payload.type, payload.button])).toEqual([
      ["mousePressed", "left"],
      ["mousePressed", "right"],
      ["mouseReleased", "right"],
      ["mouseReleased", "left"],
    ])
  })

  it.each(["pointerCancel", "lostPointerCapture", "blur"] as const)(
    "lets go of the button once on %s",
    (event) => {
      const { canvas } = setup()
      fireEvent.pointerDown(canvas, { buttons: 1, ...at(40, 200) })
      fireEvent.mouseDown(canvas, { buttons: 1, ...at(40, 200) })
      fireEvent.pointerMove(canvas, { buttons: 1, ...at(50, 210) })
      fireEvent[event](canvas)
      fireEvent.pointerUp(canvas, at(90, 290))
      expect(types()).toEqual(["mousePressed", "mouseMoved", "mouseReleased"])
      expect(sent()[2].payload).toMatchObject({ x: 50, y: 60, button: "left" })
    }
  )

  it("holds nothing after a press that was not taken", () => {
    const onPress = jest.fn()
    send.mockReturnValue(false)
    const { canvas } = setup({ onPress })
    mouse(canvas, 1, at(40, 200))
    expect(types()).toEqual(["mousePressed"])
    expect(onPress).not.toHaveBeenCalled()
  })

  it("sends nothing before a page has been painted", () => {
    picture.current = { width: 0, height: 0 }
    const { canvas } = setup()
    mouse(canvas, 1, at(40, 200))
    expect(send).not.toHaveBeenCalled()
    picture.current = { width: 600, height: 300, sequence: 1 }
  })
})

describe("the page an input is for", () => {
  it("is the one in the picture, and stays so for what was already begun", () => {
    const { canvas, update } = setup({ pageId: "a" })
    fireEvent.pointerDown(canvas, { buttons: 1, ...at(40, 200) })
    fireEvent.mouseDown(canvas, { buttons: 1, ...at(40, 200) })
    fireEvent.keyDown(canvas, { key: "Shift", code: "ShiftLeft", shiftKey: true })
    paint(7)
    update({ pageId: "b" })
    fireEvent.pointerMove(canvas, { buttons: 1, ...at(50, 210) })
    fireEvent.keyDown(canvas, { key: "Shift", code: "ShiftLeft", repeat: true })
    fireEvent.pointerUp(canvas, at(50, 210))
    fireEvent.keyUp(canvas, { key: "Shift", code: "ShiftLeft" })
    fireEvent.pointerMove(canvas, at(60, 220))
    fireEvent.keyDown(canvas, { key: "x", code: "KeyX" })
    expect(sent().map((input) => [input.payload.type, input.pageId, input.frameSequence])).toEqual([
      ["mousePressed", "a", 1],
      ["keyDown", "a", 1],
      ["mouseMoved", "a", 1],
      ["keyDown", "a", 1],
      ["mouseReleased", "a", 1],
      ["keyUp", "a", 1],
      ["mouseMoved", "b", 7],
      ["keyDown", "b", 7],
    ])
  })

  it("is the one under the finger when a touch began", () => {
    const { canvas } = setup()
    const finger = { pointerType: "touch", pointerId: 3 }
    fireEvent.pointerDown(canvas, { ...finger, ...at(40, 200) })
    paint(2)
    fireEvent.pointerMove(canvas, { ...finger, ...at(40, 180) })
    expect(sent()).toEqual([
      expect.objectContaining({
        frameSequence: 1,
        payload: expect.objectContaining({ type: "mouseWheel", deltaY: 20 }),
      }),
    ])
  })

  it("is the one a composition began on", () => {
    const { canvas } = setup()
    fireEvent.compositionStart(canvas)
    paint(2)
    fireEvent.compositionEnd(canvas, { data: "文档" })
    expect(sent()).toEqual([
      { kind: "key", payload: { type: "char", text: "文档" }, frameSequence: 1 },
    ])
  })
})

describe("touch and pen", () => {
  const finger = { pointerType: "touch", pointerId: 3 }

  it("taps once, whatever mouse events the browser makes up afterwards", () => {
    const { canvas } = setup()
    fireEvent.pointerDown(canvas, { ...finger, ...at(40, 200) })
    fireEvent.pointerUp(canvas, { ...finger, ...at(42, 201) })
    fireEvent.mouseDown(canvas, { detail: 1, ...at(42, 201) })
    fireEvent.mouseUp(canvas, { detail: 1, ...at(42, 201) })
    expect(types()).toEqual(["mousePressed", "mouseReleased"])
  })

  it("scrolls with a drag, and does not click at its end", () => {
    const { canvas } = setup()
    fireEvent.pointerDown(canvas, { ...finger, ...at(100, 300) })
    fireEvent.pointerMove(canvas, { ...finger, ...at(100, 295) })
    expect(send).not.toHaveBeenCalled()
    fireEvent.pointerMove(canvas, { ...finger, ...at(100, 260) })
    fireEvent.pointerUp(canvas, { ...finger, ...at(100, 260) })
    expect(sent()).toHaveLength(1)
    expect(sent()[0].payload).toMatchObject({ type: "mouseWheel", deltaX: 0, deltaY: 40 })
  })

  it("forgets a touch that is cancelled", () => {
    const { canvas } = setup()
    fireEvent.pointerDown(canvas, { ...finger, ...at(40, 200) })
    fireEvent.pointerCancel(canvas, finger)
    fireEvent.pointerUp(canvas, { ...finger, ...at(40, 200) })
    expect(send).not.toHaveBeenCalled()
  })

  it("presses a pen where it lands", () => {
    const { canvas } = setup()
    const pen = { pointerType: "pen", ...at(40, 200) }
    fireEvent.pointerDown(canvas, pen)
    fireEvent.mouseDown(canvas, { detail: 1, ...at(40, 200) })
    fireEvent.pointerUp(canvas, pen)
    fireEvent.mouseUp(canvas, { detail: 1, ...at(40, 200) })
    expect(types()).toEqual(["mousePressed", "mouseReleased"])
  })
})

describe("the keyboard", () => {
  it("sends the text of a key only when it types", () => {
    const { canvas } = setup()
    fireEvent.keyDown(canvas, { key: "a", code: "KeyA" })
    fireEvent.keyDown(canvas, { key: "c", code: "KeyC", ctrlKey: true })
    fireEvent.keyDown(canvas, { key: "Backspace", code: "Backspace" })
    expect(sent().map(({ payload }) => payload)).toEqual([
      { type: "keyDown", key: "a", code: "KeyA", modifiers: 0, text: "a" },
      { type: "keyDown", key: "c", code: "KeyC", modifiers: 2 },
      { type: "keyDown", key: "Backspace", code: "Backspace", modifiers: 0 },
    ])
  })

  it("lets go of what is held when it loses the keyboard", () => {
    const { canvas } = setup()
    fireEvent.keyDown(canvas, { key: "Meta", code: "MetaLeft", metaKey: true })
    fireEvent.blur(canvas)
    fireEvent.keyUp(canvas, { key: "Meta", code: "MetaLeft" })
    expect(sent().map(({ payload }) => payload)).toEqual([
      { type: "keyDown", key: "Meta", code: "MetaLeft", modifiers: 4 },
      { type: "keyUp", key: "Meta", code: "MetaLeft", modifiers: 0 },
    ])
  })

  it("leaves a key the host takes, and its release, off the page", () => {
    const { canvas } = setup({ takeKey: (event) => event.key === "f" })
    fireEvent.keyDown(canvas, { key: "f", code: "KeyF" })
    fireEvent.keyUp(canvas, { key: "f", code: "KeyF" })
    expect(send).not.toHaveBeenCalled()
  })

  it("commits composed text once without its keystrokes", () => {
    const { canvas } = setup()
    fireEvent.compositionStart(canvas)
    fireEvent.keyDown(canvas, { key: "w", code: "KeyW" })
    fireEvent.compositionEnd(canvas, { data: "文" })
    fireEvent.keyDown(canvas, { key: "Enter", code: "Enter", keyCode: 229 })
    expect(sent().map(({ payload }) => payload)).toEqual([{ type: "char", text: "文" }])
  })

  it("types pasted and handed text", () => {
    const { canvas } = setup()
    fireEvent.paste(canvas, { clipboardData: { getData: () => "pasted" } })
    fireEvent.click(screen.getByRole("button"))
    expect(sent().map(({ payload }) => payload.text)).toEqual(["pasted", "handed"])
  })
})

it("sends and swallows nothing while the page takes no input", () => {
  const { canvas } = setup({ enabled: false })
  mouse(canvas, 1, at(40, 200))
  fireEvent.wheel(canvas, { deltaY: 10, ...at(40, 200) })
  expect(fireEvent.keyDown(canvas, { key: "a", code: "KeyA" })).toBe(true)
  expect(send).not.toHaveBeenCalled()
})

it("hands a press to the picker instead of the page", () => {
  const pick = jest.fn()
  const { canvas } = setup({ pick })
  mouse(canvas, 1, at(40, 200))
  expect(pick).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
})
