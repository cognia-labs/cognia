import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import messages from "@/i18n/messages/en/remoteDesktop.json"
import fixture from "@/crates/cognia-remote-desktop/fixtures/frame-v1.json"
import { NativeDesktopViewer } from "./native-desktop-viewer"
import type { RemoteDesktopRawChannel } from "@/lib/remote-desktop/stream"
import {
  NATIVE_OPEN_TIMEOUT_MS,
  type NativeFrameStreamDeps,
} from "@/lib/remote-desktop/native-stream"

const WIDTH = 1000
const HEIGHT = 500
function sized(hex: string) {
  const bytes = Uint8Array.from(Buffer.from(hex, "hex"))
  const header = new DataView(bytes.buffer)
  header.setUint32(12, WIDTH)
  header.setUint32(16, HEIGHT)
  return bytes
}
const picture = () => sized(fixture.hex)

function setup(inputReceipts = false) {
  const channels: RemoteDesktopRawChannel[] = []
  const sends = jest.fn()
  const closed = jest.fn()
  const openSession = jest.fn<
    ReturnType<NonNullable<NativeFrameStreamDeps["openSession"]>>,
    Parameters<NonNullable<NativeFrameStreamDeps["openSession"]>>
  >(async (_, args) => ({
    sessionId: String(channels.length),
    mode: args.mode,
    inputReceipts,
    transport: "companion",
    expiresAt: Date.now() + 15000,
    ...(args.mode === "control"
      ? { lease: { token: "lease", fence: fixture.fence, expiresAt: Date.now() + 15000 } }
      : {}),
  }))
  const closeSession = jest.fn(async () => undefined)
  const deps: NativeFrameStreamDeps = {
    openSession,
    closeSession,
    renewSession: async () => ({ expiresAt: Date.now() + 15000 }),
    openStream: async () => {
      const channel = {
        readyState: "open",
        binaryType: "arraybuffer",
        protocol: "",
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: sends,
        close: closed,
      } as RemoteDesktopRawChannel
      channels.push(channel)
      return { connection: channel, close: closed }
    },
  }
  return {
    channels,
    sends,
    closeSession,
    openSession,
    deps,
    deliver: (index: number) => {
      const bytes = picture()
      act(() => channels[index]!.onmessage?.({ data: bytes.buffer } as MessageEvent))
    },
  }
}

beforeAll(() => {
  let url = 0
  URL.createObjectURL = jest.fn(() => "blob:native-frame-" + ++url)
  URL.revokeObjectURL = jest.fn()
})

test("a phone takes Control through the broker and releases when the viewer closes", async () => {
  const ua = jest.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone")
  const f = setup()
  const { unmount } = render(
    <NativeDesktopViewer
      host={{ kind: "remote", hostRef: "host" }}
      targetId="sandbox:a"
      deps={f.deps}
    />
  )
  await waitFor(() => expect(f.channels).toHaveLength(1))
  f.deliver(0)
  const take = await screen.findByRole("button", { name: "Take control" })
  await waitFor(() => expect(take).toBeEnabled())
  fireEvent.click(take)
  await waitFor(() => expect(f.channels).toHaveLength(2))
  expect(f.openSession).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ mode: "control", takeover: true })
  )
  f.deliver(1)
  expect(await screen.findByRole("toolbar", { name: "Special keys" })).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Tab" }))
  expect(f.sends).toHaveBeenCalledTimes(1)
  const bytes = f.sends.mock.calls[0]![0] as Uint8Array
  expect(JSON.parse(new TextDecoder().decode(bytes.subarray(4))).action).toEqual({
    kind: "pressKey",
    chord: "Tab",
  })
  unmount()
  await waitFor(() => expect(f.closeSession).toHaveBeenCalledWith(expect.anything(), "1"))
  ua.mockRestore()
})

test("equivalent Host objects retain Control and switching Hosts requires a new Take control", async () => {
  const f = setup()
  const viewer = (hostRef: string) => (
    <NativeDesktopViewer host={{ kind: "remote", hostRef }} targetId="sandbox:a" deps={f.deps} />
  )
  const { rerender } = render(viewer("first"))
  await waitFor(() => expect(f.channels).toHaveLength(1))
  f.deliver(0)
  fireEvent.click(await screen.findByRole("button", { name: "Take control" }))
  await waitFor(() => expect(f.channels).toHaveLength(2))
  f.deliver(1)
  rerender(viewer("first"))
  await act(async () => {})
  expect(f.openSession).toHaveBeenCalledTimes(2)
  rerender(viewer("second"))
  await waitFor(() => expect(f.channels).toHaveLength(3))
  expect(f.openSession).toHaveBeenLastCalledWith(
    { kind: "remote", hostRef: "second" },
    expect.objectContaining({ mode: "view", takeover: false })
  )
  expect(f.closeSession).toHaveBeenCalledWith({ kind: "remote", hostRef: "first" }, "1")
  f.deliver(2)
  expect(await screen.findByRole("button", { name: "Take control" })).toBeEnabled()
})

test("a session that cannot open says why and can be tried again", async () => {
  const f = setup()
  f.openSession.mockRejectedValueOnce(new Error("remote_desktop_native_unavailable"))
  render(
    <NativeDesktopViewer
      host={{ kind: "remote", hostRef: "host" }}
      targetId="sandbox:a"
      deps={f.deps}
    />
  )
  const alert = await screen.findByRole("alert")
  expect(alert).toHaveTextContent(messages.errors.nativeUnavailable)
  expect(screen.queryByText(messages.native.loading)).toBeNull()
  expect(f.channels).toHaveLength(0)
  fireEvent.click(screen.getByRole("button", { name: messages.native.retry }))
  await waitFor(() => expect(f.channels).toHaveLength(1))
  f.deliver(0)
  expect(await screen.findByRole("img")).toBeInTheDocument()
  expect(screen.queryByRole("alert")).toBeNull()
})

test("an error the Host gave no detail for shows no placeholder", async () => {
  const f = setup()
  f.openSession.mockRejectedValueOnce(new Error())
  render(<NativeDesktopViewer host={{ kind: "local" }} targetId="sandbox:a" deps={f.deps} />)
  const alert = await screen.findByRole("alert")
  expect(alert).toHaveTextContent("Remote desktops are unavailable here.")
  expect(alert.textContent).not.toMatch(/[{}]/)
})

/** The same picture under a new single-use proof. */
function refreshed(proof: number) {
  const bytes = sized(fixture.unchanged.hex)
  bytes[40] = proof
  return bytes
}
/** 0 accepted, 1 rejected, 2 stale, 3 unknown. */
function receipt(sequence: number, status: number) {
  const bytes = new Uint8Array(64)
  bytes.set([67, 71, 73, 82, 0, 0, 0, sequence, status])
  return bytes
}

async function controlDesktop(inputReceipts = false) {
  const f = setup(inputReceipts)
  render(<NativeDesktopViewer host={{ kind: "local" }} targetId="sandbox:a" deps={f.deps} />)
  await waitFor(() => expect(f.channels).toHaveLength(1))
  f.deliver(0)
  const take = await screen.findByRole("button", { name: "Take control" })
  await waitFor(() => expect(take).toBeEnabled())
  fireEvent.click(take)
  await waitFor(() => expect(f.channels).toHaveLength(2))
  f.deliver(1)
  await screen.findByRole("button", { name: messages.native.release })
  const img = screen.getByRole("img")
  fireEvent.load(img)
  img.getBoundingClientRect = () => new DOMRect(0, 0, 200, 100)
  return { f, img }
}

test("a disconnect reports pending inputs separately from those never sent", async () => {
  const { f, img } = await controlDesktop(true)
  fireEvent.keyDown(img, { key: "Enter" })
  fireEvent.keyDown(img, { key: "Tab" })
  expect(f.sends).toHaveBeenCalledTimes(1)
  await act(async () => f.channels[1]!.onclose?.({} as Event))
  const status = screen.getByRole("status")
  expect(status).toHaveTextContent(messages.native.input.unknown.replace("{sequence}", "1"))
  expect(status).toHaveTextContent(messages.native.input.unsent.replace("{count}", "1"))
  expect(screen.getByRole("alert")).toHaveTextContent(messages.errors.connectionLost)
})

test("a press before an image loads cannot be completed against the new image", async () => {
  const { f, img } = await controlDesktop()
  const original = img.getAttribute("src")
  const bytes = picture()
  bytes[40]! ^= 1
  await act(async () => f.channels[1]!.onmessage?.({ data: bytes.buffer } as MessageEvent))
  expect(img.getAttribute("src")).not.toBe(original)
  const pointer = (type: string) =>
    fireEvent(img, new MouseEvent(type, { clientX: 50, clientY: 50, button: 0, bubbles: true }))
  pointer("pointerdown")
  fireEvent.load(img)
  pointer("pointerup")
  expect(f.sends).not.toHaveBeenCalled()
  pointer("pointerdown")
  pointer("pointerup")
  expect(f.sends).toHaveBeenCalledTimes(1)
})

test("a burst of wheel input is coalesced without losing control", async () => {
  const { f, img } = await controlDesktop()
  for (let i = 0; i < 60; i++) fireEvent.wheel(img, { clientX: 1, clientY: 2, deltaY: 1 })
  await waitFor(() => expect(f.sends).toHaveBeenCalledTimes(1))
  const bytes = f.sends.mock.calls[0]![0] as Uint8Array
  expect(JSON.parse(new TextDecoder().decode(bytes.subarray(4))).action.opts.dy).toBe(60)
  expect(screen.getByRole("button", { name: messages.native.release })).toBeEnabled()
})

test("manual release lists all unresolved receipts and clears them only on fresh control", async () => {
  const { f, img } = await controlDesktop(true)
  fireEvent.keyDown(img, { key: "Enter" })
  await act(async () => {
    f.channels[1]!.onmessage?.({ data: receipt(1, 3).buffer } as MessageEvent)
    f.channels[1]!.onmessage?.({ data: refreshed(1).buffer } as MessageEvent)
  })
  // Whether the first key arrived is not known, so the next one waits for the user.
  fireEvent.keyDown(img, { key: "Tab" })
  expect(f.sends).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole("button", { name: messages.native.typing.resume }))
  fireEvent.keyDown(img, { key: "Tab" })
  expect(f.sends).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByRole("button", { name: messages.native.release }))
  await waitFor(() => expect(f.channels).toHaveLength(3))
  f.deliver(2)
  const take = screen.getByRole("button", { name: messages.native.takeControl })
  await waitFor(() => expect(take).toBeEnabled())
  expect(screen.getByRole("status")).toHaveTextContent(
    messages.native.input.unconfirmed.replace("{sequence}", "1").replace("{count}", "2")
  )
  fireEvent.click(take)
  await waitFor(() => expect(f.channels).toHaveLength(4))
  expect(screen.getByRole("status").textContent).toBe(messages.native.takingControl)
})

test("a trackpad tap keeps the image from the initial touch until the delayed click", async () => {
  const ua = jest.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone")
  try {
    const { f, img } = await controlDesktop()
    const surface = screen.getByLabelText(messages.native.touch.surfaceLabel)
    const pointer = (type: string) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: 10, clientY: 10 })
      Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } })
      fireEvent(surface, event)
    }
    pointer("pointerdown")
    const bytes = picture()
    bytes[40]! ^= 1
    await act(async () => f.channels[1]!.onmessage?.({ data: bytes.buffer } as MessageEvent))
    fireEvent.load(img)
    pointer("pointerup")
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        messages.native.input.stale.replace("{sequence}", "1")
      )
    )
    expect(f.sends).not.toHaveBeenCalled()
  } finally {
    ua.mockRestore()
  }
})

function press(img: HTMLElement, init: MouseEventInit & { pointerId?: number }) {
  return (type: string, x: number, y: number, pointerId = init.pointerId ?? 1) => {
    const event = new MouseEvent(type, { bubbles: true, ...init, clientX: x, clientY: y })
    Object.defineProperty(event, "pointerId", { value: pointerId })
    fireEvent(img, event)
  }
}
const sent = (sends: jest.Mock) =>
  sends.mock.calls.map(([bytes]) => JSON.parse(new TextDecoder().decode(bytes.subarray(4))))

test.each([
  [0, "left"],
  [1, "middle"],
  [2, "right"],
])("mouse button %i drags as %s and stops at the edge of the picture", async (button, name) => {
  const { f, img } = await controlDesktop()
  const pointer = press(img, { button })
  pointer("pointerdown", 20, 20)
  // Another pointer, a release outside and a cancelled press send nothing.
  pointer("pointerup", 90, 20, 2)
  pointer("pointerup", 250, 50)
  pointer("pointerdown", 20, 20)
  pointer("pointercancel", 20, 20)
  pointer("pointerup", 20, 20)
  expect(f.sends).not.toHaveBeenCalled()
  pointer("pointerdown", 20, 20)
  pointer("pointerup", 90, 20)
  const at = (x: number, y: number) => ({
    x: (x / 200) * WIDTH,
    y: (y / 100) * HEIGHT,
  })
  expect(sent(f.sends)).toEqual([
    expect.objectContaining({
      point: at(20, 20),
      action: { kind: "drag", to: at(90, 20), opts: { button: name } },
    }),
  ])
})

test("a button the desktop has no gesture for is not a left click", async () => {
  const { f, img } = await controlDesktop()
  for (const button of [3, 4]) {
    const pointer = press(img, { button })
    pointer("pointerdown", 20, 20)
    pointer("pointerup", 20, 20)
  }
  expect(f.sends).not.toHaveBeenCalled()
  const middle = press(img, { button: 1 })
  middle("pointerdown", 20, 20)
  middle("pointerup", 20, 20)
  expect(sent(f.sends)[0].action).toEqual({ kind: "click", button: "middle", count: 1 })
})

test("typing after a click that was skipped waits until the user has seen it", async () => {
  const { f, img } = await controlDesktop(true)
  const pointer = press(img, { button: 0 })
  const click = (x: number) => {
    pointer("pointerdown", x, 20)
    pointer("pointerup", x, 20)
  }
  click(20)
  click(120)
  fireEvent.keyDown(img, { key: "a" })
  await act(async () => {
    f.channels[1]!.onmessage?.({ data: receipt(1, 0).buffer } as MessageEvent)
    f.channels[1]!.onmessage?.({ data: refreshed(1).buffer } as MessageEvent)
  })
  expect(f.sends).toHaveBeenCalledTimes(1)
  const status = screen.getByRole("status")
  // The late success of the first click does not hide the skipped second one.
  expect(status).toHaveTextContent(messages.native.input.stale.replace("{sequence}", "2"))
  expect(status).toHaveTextContent(messages.native.typing.held)
  expect(status).toHaveTextContent("1 key presses or texts were not sent.")
  fireEvent.click(screen.getByRole("button", { name: messages.native.typing.resume }))
  expect(screen.getByRole("status")).not.toHaveTextContent(messages.native.typing.held)
  fireEvent.keyDown(img, { key: "b" })
  expect(sent(f.sends).at(-1).input.action).toEqual({ kind: "typeText", text: "b" })
})

test("taking control shows that it waits and can be called off", async () => {
  const f = setup()
  render(<NativeDesktopViewer host={{ kind: "local" }} targetId="sandbox:a" deps={f.deps} />)
  await waitFor(() => expect(f.channels).toHaveLength(1))
  f.deliver(0)
  const take = await screen.findByRole("button", { name: messages.native.takeControl })
  await waitFor(() => expect(take).toBeEnabled())
  fireEvent.click(take)
  // The channel is up, but no picture has come.
  await waitFor(() => expect(f.channels).toHaveLength(2))
  expect(screen.getByRole("status")).toHaveTextContent(messages.native.takingControl)
  fireEvent.click(screen.getByRole("button", { name: messages.native.cancel }))
  await waitFor(() => expect(f.closeSession).toHaveBeenCalledWith(expect.anything(), "1"))
  await waitFor(() => expect(f.channels).toHaveLength(3))
  expect(f.openSession.mock.calls.at(-1)![1]).toMatchObject({ mode: "view", takeover: false })
  f.deliver(2)
  expect(await screen.findByRole("button", { name: messages.native.takeControl })).toBeEnabled()
  expect(screen.queryByRole("status")).toBeNull()
})

test("control without a first picture falls back to watching and says why", async () => {
  const f = setup()
  render(<NativeDesktopViewer host={{ kind: "local" }} targetId="sandbox:a" deps={f.deps} />)
  await waitFor(() => expect(f.channels).toHaveLength(1))
  f.deliver(0)
  const take = await screen.findByRole("button", { name: messages.native.takeControl })
  await waitFor(() => expect(take).toBeEnabled())
  jest.useFakeTimers()
  try {
    fireEvent.click(take)
    await act(async () => jest.advanceTimersByTimeAsync(0))
    expect(f.channels).toHaveLength(2)
    await act(async () => jest.advanceTimersByTimeAsync(NATIVE_OPEN_TIMEOUT_MS))
    expect(f.closeSession).toHaveBeenCalledWith(expect.anything(), "1")
    expect(f.openSession.mock.calls.at(-1)![1]).toMatchObject({ mode: "view" })
    // Watching goes on. The reason control ended stays until control is taken again.
    f.deliver(2)
    await act(async () => jest.advanceTimersByTimeAsync(0))
    expect(screen.getByRole("alert")).toHaveTextContent(messages.errors.nativeTimeout)
    fireEvent.click(screen.getByRole("button", { name: messages.native.takeControl }))
    expect(screen.queryByRole("alert")).toBeNull()
  } finally {
    jest.useRealTimers()
  }
})

test("a phone's tap reaches the desktop before keys from its own keyboard", async () => {
  const ua = jest.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone")
  try {
    const { f, img } = await controlDesktop()
    const surface = screen.getByLabelText(messages.native.touch.surfaceLabel)
    const pointer = press(surface, {})
    pointer("pointerdown", 10, 10)
    pointer("pointerup", 10, 10)
    fireEvent.keyDown(img, { key: "a" })
    await act(async () => f.channels[1]!.onmessage?.({ data: refreshed(1).buffer } as MessageEvent))
    expect(sent(f.sends).map(({ action }) => action.kind)).toEqual(["click", "typeText"])
  } finally {
    ua.mockRestore()
  }
})
