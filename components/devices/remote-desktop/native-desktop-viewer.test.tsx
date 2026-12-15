jest.mock("next-intl", () => {
  const messages = {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    remoteDesktop: require("@/i18n/messages/en/remoteDesktop.json"),
  }
  return {
    NextIntlClientProvider: ({ children }: { children: React.ReactNode }) => children,
    useTranslations:
      (namespace: string) => (key: string, values?: Record<string, string | number>) => {
        const value = `${namespace}.${key}`
          .split(".")
          .reduce<unknown>(
            (at, part) =>
              at && typeof at === "object" ? (at as Record<string, unknown>)[part] : undefined,
            messages
          )
        return typeof value === "string"
          ? value.replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name] ?? `{${name}}`))
          : key
      },
  }
})
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import messages from "@/i18n/messages/en/remoteDesktop.json"
import fixture from "@/crates/cognia-remote-desktop/fixtures/frame-v1.json"
import { NativeDesktopViewer } from "./native-desktop-viewer"
import type { RemoteDesktopRawChannel } from "@/lib/remote-desktop/stream"
import type { NativeFrameStreamDeps } from "@/lib/remote-desktop/native-stream"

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
      const bytes = Uint8Array.from(Buffer.from(fixture.hex, "hex"))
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
    <NextIntlClientProvider locale="en" messages={{ remoteDesktop: messages }}>
      <NativeDesktopViewer
        host={{ kind: "remote", hostRef: "host" }}
        targetId="sandbox:a"
        deps={f.deps}
      />
    </NextIntlClientProvider>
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

test("a failed native session renders the translated alert", async () => {
  const f = setup()
  f.openSession.mockRejectedValueOnce(new Error("remote_desktop_native_unavailable"))
  render(
    <NativeDesktopViewer
      host={{ kind: "remote", hostRef: "host" }}
      targetId="sandbox:a"
      deps={f.deps}
    />
  )
  expect(await screen.findByRole("alert")).toHaveTextContent(messages.errors.unavailable)
  expect(f.channels).toHaveLength(0)
})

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
})

test("a press before an image loads cannot be completed against the new image", async () => {
  const { f, img } = await controlDesktop()
  const original = img.getAttribute("src")
  const bytes = Uint8Array.from(Buffer.from(fixture.hex, "hex"))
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
  const next = Uint8Array.from(Buffer.from(fixture.unchanged.hex, "hex"))
  await act(async () => f.channels[1]!.onmessage?.({ data: next.buffer } as MessageEvent))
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
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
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
    const bytes = Uint8Array.from(Buffer.from(fixture.hex, "hex"))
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
