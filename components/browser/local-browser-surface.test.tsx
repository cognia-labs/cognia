/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { createRef, useEffect } from "react"
import { LocalBrowserCanvas, useFrameCanvas } from "./local-browser-surface"
import { localBrowser } from "@/lib/browser/local-client"
jest.mock("@/lib/browser/local-client", () => ({
  localBrowser: { rpc: jest.fn(async () => undefined) },
}))
type FrameCanvas = ReturnType<typeof useFrameCanvas>
const VIEWPORT = { width: 800, height: 600, deviceScaleFactor: 1.5, fitToWidth: false }
let painted: FrameCanvas

function Surface({
  pageId = "page",
  sessionId = "viewer",
}: {
  pageId?: string
  sessionId?: string
}) {
  const canvas = useFrameCanvas()
  useEffect(() => {
    painted = canvas
  }, [canvas])
  return (
    <LocalBrowserCanvas
      canvas={canvas}
      sessionId={sessionId}
      pageId={pageId}
      ready
      label="Document"
    />
  )
}

/** One screencast frame, decoded and drawn. */
async function paint(sequence: number, { width, height } = VIEWPORT) {
  const frame = new Uint8Array(25)
  const header = new DataView(frame.buffer)
  header.setUint8(0, 1)
  header.setUint8(1, 1)
  header.setUint16(2, 24)
  header.setUint32(4, sequence)
  header.setUint16(8, width)
  header.setUint16(10, height)
  header.setUint32(20, 1)
  await act(async () => {
    painted.requestViewport(VIEWPORT)
    painted.applyViewport(VIEWPORT, { frameSequence: 0 })
    painted.drawFrame(frame)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const calls = () => jest.mocked(localBrowser.rpc).mock.calls.map(([, payload]) => payload!)
const click = (canvas: HTMLElement) => {
  fireEvent.pointerDown(canvas, { button: 0 })
  fireEvent.mouseDown(canvas, { button: 0, detail: 1 })
  fireEvent.pointerUp(canvas, { button: 0 })
}

const originalDecode = globalThis.createImageBitmap
const drawImage = jest.fn()
beforeEach(() => {
  jest.clearAllMocks()
  globalThis.createImageBitmap = jest
    .fn()
    .mockResolvedValue({ width: 1200, height: 900, close: jest.fn() })
  jest.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as never)
  jest
    .spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 800, 600))
})
afterEach(() => {
  globalThis.createImageBitmap = originalDecode
  jest.restoreAllMocks()
})
it("targets native pointer, wheel and key input at the page in the picture", async () => {
  render(<Surface />)
  await paint(3)
  const canvas = screen.getByRole("application", { name: "Document" })
  await act(async () => {
    click(canvas)
    fireEvent.wheel(canvas, { deltaY: 20 })
    fireEvent.keyDown(canvas, { key: "a", code: "KeyA" })
    fireEvent.keyUp(canvas, { key: "a", code: "KeyA" })
  })
  expect(
    calls().map(({ sessionId, pageId, input }) => {
      const { payload, frameSequence } = input as {
        payload: { type: string }
        frameSequence: number
      }
      return [sessionId, pageId, frameSequence, payload.type]
    })
  ).toEqual([
    ["viewer", "page", 3, "mousePressed"],
    ["viewer", "page", 3, "mouseReleased"],
    ["viewer", "page", 3, "mouseWheel"],
    ["viewer", "page", 3, "keyDown"],
    ["viewer", "page", 3, "keyUp"],
  ])
})

it("still delivers a click that was waiting when another page came to the front", async () => {
  const { rerender } = render(<Surface pageId="a" />)
  await paint(3)
  const canvas = screen.getByRole("application", { name: "Document" })
  let answer!: () => void
  jest
    .mocked(localBrowser.rpc)
    .mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve(undefined))))
  fireEvent.pointerMove(canvas)
  click(canvas)
  rerender(<Surface pageId="b" />)
  fireEvent.keyDown(canvas, { key: "a", code: "KeyA" })
  await act(async () => answer())
  expect(
    calls().map(({ pageId, input }) => [
      pageId,
      (input as { payload: { type: string } }).payload.type,
    ])
  ).toEqual([
    ["a", "mouseMoved"],
    ["a", "mousePressed"],
    ["a", "mouseReleased"],
    ["b", "keyDown"],
  ])
})

it("does not report a failure of the session it no longer shows", async () => {
  const onError = jest.fn()
  const canvas = {
    canvasRef: createRef<HTMLCanvasElement>(),
    pictureRef: { current: { width: 0, height: 0 } },
    drawFrame: jest.fn(),
    resetPage: jest.fn(),
    requestViewport: jest.fn(),
    applyViewport: jest.fn(),
  }
  const surface = (sessionId: string) => (
    <LocalBrowserCanvas
      canvas={canvas}
      sessionId={sessionId}
      ready
      label="Document"
      onError={onError}
    />
  )
  jest.mocked(localBrowser.rpc).mockRejectedValue(new Error("gone"))
  const { rerender } = render(surface("first"))
  const element = screen.getByRole("application", { name: "Document" })
  fireEvent.keyDown(element, { key: "a", code: "KeyA" })
  rerender(surface("second"))
  await act(async () => undefined)
  expect(onError).not.toHaveBeenCalled()
  await act(async () => void fireEvent.keyDown(element, { key: "a", code: "KeyA" }))
  expect(onError).toHaveBeenCalledTimes(1)
  jest.mocked(localBrowser.rpc).mockResolvedValue(undefined)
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
it("accepts frames within 2px fractional-DPR viewport tolerance", async () => {
  render(<Surface />)
  await paint(1, { ...VIEWPORT, width: 803, height: 600 })
  expect(drawImage).not.toHaveBeenCalled()
  await paint(2, { ...VIEWPORT, width: 801, height: 599 })
  expect(drawImage).toHaveBeenCalledTimes(1)
})

it("points at nothing once the page it showed is gone", async () => {
  render(<Surface />)
  await paint(3)
  act(() => painted.resetPage())
  const canvas = screen.getByRole("application", { name: "Document" })
  await act(async () => {
    click(canvas)
    fireEvent.keyDown(canvas, { key: "a", code: "KeyA" })
  })
  expect(calls()).toEqual([
    { sessionId: "viewer", pageId: "page", input: { kind: "key", payload: expect.anything() } },
  ])
})

it("attaches and clears the supplied canvas ref across replacement and unmount", () => {
  const first = createRef<HTMLCanvasElement>()
  const second = createRef<HTMLCanvasElement>()
  const canvas = {
    canvasRef: first,
    pictureRef: { current: { width: 0, height: 0 } },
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
