/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { createRef, useEffect } from "react"
import { LocalBrowserCanvas, useFrameCanvas } from "./local-browser-surface"
import { localBrowser } from "@/lib/browser/local-client"
jest.mock("@/lib/browser/local-client", () => ({
  localBrowser: { rpc: jest.fn(async () => undefined) },
}))
function Surface({ pageId = "page" }: { pageId?: string }) {
  const canvas = useFrameCanvas()
  return (
    <LocalBrowserCanvas canvas={canvas} sessionId="viewer" pageId={pageId} ready label="Document" />
  )
}
beforeEach(() => jest.clearAllMocks())
it("targets native pointer, wheel and key input at the supplied isolated page", async () => {
  render(<Surface />)
  const canvas = screen.getByRole("application", { name: "Document" })
  await act(async () => {
    fireEvent.pointerDown(canvas, { button: 0 })
    fireEvent.pointerUp(canvas, { button: 0 })
    fireEvent.wheel(canvas, { deltaY: 20 })
    fireEvent.keyDown(canvas, { key: "a", code: "KeyA" })
    fireEvent.keyUp(canvas, { key: "a", code: "KeyA" })
  })
  expect(
    jest
      .mocked(localBrowser.rpc)
      .mock.calls.map(([, payload]) => [
        payload?.sessionId,
        payload?.pageId,
        (payload?.input as { payload: { type: string } }).payload.type,
      ])
  ).toEqual([
    ["viewer", "page", "mousePressed"],
    ["viewer", "page", "mouseReleased"],
    ["viewer", "page", "mouseWheel"],
    ["viewer", "page", "keyDown"],
    ["viewer", "page", "keyUp"],
  ])
})
it("commits IME text once without forwarding composing keystrokes", async () => {
  render(<Surface />)
  const canvas = screen.getByRole("application", { name: "Document" })
  await act(async () => {
    fireEvent.compositionStart(canvas)
    fireEvent.keyDown(canvas, { key: "Process", keyCode: 229 })
    fireEvent.compositionEnd(canvas, { data: "文档" })
  })
  expect(localBrowser.rpc).toHaveBeenCalledTimes(1)
  expect(localBrowser.rpc).toHaveBeenCalledWith("browser.input", {
    sessionId: "viewer",
    pageId: "page",
    input: { kind: "key", payload: { type: "char", text: "文档" } },
  })
})
it("forwards double-click count, modifiers, hover button=none, strips chord text, and prevents context menu", async () => {
  render(<Surface />)
  const canvas = screen.getByRole("application", { name: "Document" })
  await act(async () => {
    fireEvent.pointerMove(canvas, { buttons: 0, shiftKey: true })
    fireEvent.pointerDown(canvas, { button: 0, detail: 2, metaKey: true })
    fireEvent.pointerUp(canvas, { button: 0, detail: 2, metaKey: true })
    fireEvent.wheel(canvas, { deltaY: 10, ctrlKey: true })
    fireEvent.keyDown(canvas, { key: "c", code: "KeyC", metaKey: true })
  })
  const payloads = jest
    .mocked(localBrowser.rpc)
    .mock.calls.map(
      ([, payload]) => (payload?.input as { payload: Record<string, unknown> }).payload
    )
  expect(payloads[0]).toMatchObject({
    type: "mouseMoved",
    button: "none",
    buttons: 0,
    modifiers: 8,
  })
  expect(payloads[1]).toMatchObject({
    type: "mousePressed",
    button: "left",
    clickCount: 2,
    modifiers: 4,
  })
  expect(payloads[2]).toMatchObject({
    type: "mouseReleased",
    button: "left",
    clickCount: 2,
    modifiers: 4,
  })
  expect(payloads[3]).toMatchObject({ type: "mouseWheel", deltaY: 10, modifiers: 2 })
  expect(payloads[4]).toEqual({
    type: "keyDown",
    key: "c",
    code: "KeyC",
    modifiers: 4,
  })
  const prevented = !fireEvent.contextMenu(canvas)
  expect(prevented).toBe(true)
})

it("accepts frames within 2px fractional-DPR viewport tolerance", async () => {
  const originalDecode = globalThis.createImageBitmap
  const bitmap = { width: 801, height: 601, close: jest.fn() }
  globalThis.createImageBitmap = jest.fn().mockResolvedValue(bitmap)
  const capturedRef = createRef<ReturnType<typeof useFrameCanvas>>()
  function Harness() {
    const frameCanvas = useFrameCanvas()
    useEffect(() => {
      capturedRef.current = frameCanvas
    }, [frameCanvas])
    return (
      <LocalBrowserCanvas
        canvas={frameCanvas}
        sessionId="viewer"
        pageId="page"
        ready
        label="Document"
      />
    )
  }
  try {
    render(<Harness />)
    const captured = capturedRef.current!
    const canvas = screen.getByRole("application", { name: "Document" }) as HTMLCanvasElement
    const drawImage = jest.fn()
    Object.defineProperty(canvas, "getContext", {
      configurable: true,
      value: () => ({ drawImage }),
    })
    captured.requestViewport({ width: 800, height: 600, deviceScaleFactor: 1.5, fitToWidth: false })
    captured.applyViewport(
      { width: 800, height: 600, deviceScaleFactor: 1.5, fitToWidth: false },
      { frameSequence: 0 }
    )
    const frame = new Uint8Array(25)
    const header = new DataView(frame.buffer)
    header.setUint8(0, 1)
    header.setUint8(1, 1)
    header.setUint16(2, 24)
    header.setUint32(4, 1)
    header.setUint16(8, 801)
    header.setUint16(10, 599)
    header.setUint32(20, 1)
    await act(async () => {
      captured.drawFrame(frame)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0)
  } finally {
    globalThis.createImageBitmap = originalDecode
  }
})

it("attaches and clears the supplied canvas ref across replacement and unmount", () => {
  const first = createRef<HTMLCanvasElement>()
  const second = createRef<HTMLCanvasElement>()
  const canvas = {
    canvasRef: first,
    frameSizeRef: { current: { width: 1, height: 1 } },
    drawFrame: jest.fn(),
    resetPage: jest.fn(),
    requestViewport: jest.fn(),
    applyViewport: jest.fn(),
  }
  const { rerender, unmount } = render(
    <LocalBrowserCanvas canvas={canvas} sessionId="viewer" ready label="Document" />
  )
  const element = screen.getByRole("application", { name: "Document" })
  expect(first.current).toBe(element)
  rerender(
    <LocalBrowserCanvas
      canvas={{ ...canvas, canvasRef: second }}
      sessionId="viewer"
      ready
      label="Document"
    />
  )
  expect(first.current).toBeNull()
  expect(second.current).toBe(element)
  unmount()
  expect(second.current).toBeNull()
})

it("handles single-finger touch tap and drag-to-scroll with touch-none class", async () => {
  render(<Surface />)
  const canvas = screen.getByRole("application", { name: "Document" })
  expect(canvas.className).toContain("touch-none")

  // Touch tap (<8px movement) -> mousePressed + mouseReleased
  await act(async () => {
    fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: "touch", clientX: 50, clientY: 60 })
    fireEvent.pointerUp(canvas, { pointerId: 1, pointerType: "touch", clientX: 52, clientY: 61 })
  })
  expect(
    jest
      .mocked(localBrowser.rpc)
      .mock.calls.map(
        ([, payload]) => (payload?.input as { payload: { type: string } }).payload.type
      )
  ).toEqual(["mousePressed", "mouseReleased"])

  jest.mocked(localBrowser.rpc).mockClear()

  // Touch drag (>=8px movement) -> mouseWheel only (no stray click on pointerUp)
  await act(async () => {
    fireEvent.pointerDown(canvas, {
      pointerId: 2,
      pointerType: "touch",
      clientX: 100,
      clientY: 200,
    })
    fireEvent.pointerMove(canvas, {
      pointerId: 2,
      pointerType: "touch",
      clientX: 100,
      clientY: 160,
    })
    fireEvent.pointerUp(canvas, { pointerId: 2, pointerType: "touch", clientX: 100, clientY: 160 })
  })
  expect(localBrowser.rpc).toHaveBeenCalledTimes(1)
  expect(
    (
      jest.mocked(localBrowser.rpc).mock.calls[0][1] as {
        input: { payload: Record<string, unknown> }
      }
    ).input.payload
  ).toMatchObject({ type: "mouseWheel", deltaX: 0, deltaY: 40 })
})
