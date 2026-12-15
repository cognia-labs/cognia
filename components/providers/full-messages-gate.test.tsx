import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

const mockEndWait = jest.fn()
jest.mock("@/lib/perf/app-timing", () => ({
  APP_TIMING_MEASURES: { catalogWait: "boot:catalog-wait" },
  startTiming: () => mockEndWait,
}))
let mockLocale = "en"
const mockProviders: Array<{ locale: string; messages: Record<string, unknown> }> = []
jest.mock("next-intl", () => ({
  useLocale: () => mockLocale,
  useTimeZone: () => "Asia/Shanghai",
  useTranslations: () => (key: string) => key,
  NextIntlClientProvider: (props: {
    locale: string
    messages: Record<string, unknown>
    children: React.ReactNode
  }) => {
    mockProviders.push(props)
    return props.children
  },
}))
jest.mock("@/i18n/messages", () => ({
  loadMessages: jest.fn(),
  startupMessages: {
    en: { loading: { title: "Loading" } },
    "zh-CN": { loading: { title: "加载中" } },
  },
}))
let mockPathname: string | null = "/"
jest.mock("next/navigation", () => ({ usePathname: () => mockPathname }))
jest.mock("@/components/ui/loading-states", () => ({
  PageLoading: () => <div role="status">loading</div>,
}))
import { loadMessages } from "@/i18n/messages"
import { FullMessagesGate } from "./full-messages-gate"
const load = loadMessages as jest.Mock

beforeEach(() => {
  mockLocale = "en"
  mockPathname = "/"
  mockProviders.length = 0
  load.mockReset()
  mockEndWait.mockClear()
})

it("waits for the complete selected catalog before mounting translated children", async () => {
  let resolve!: (value: unknown) => void
  load.mockImplementation(
    () =>
      new Promise((r) => {
        resolve = r
      })
  )
  render(
    <FullMessagesGate>
      <div>workspace</div>
    </FullMessagesGate>
  )
  expect(screen.queryByText("workspace")).not.toBeInTheDocument()
  expect(screen.getByRole("status")).toBeInTheDocument()
  expect(load).toHaveBeenCalledWith("en")
  expect(mockEndWait).not.toHaveBeenCalled()
  await act(async () => {
    resolve({ chat: { title: "Chat" } })
  })
  expect(screen.getByText("workspace")).toBeInTheDocument()
  expect(mockEndWait).toHaveBeenCalledTimes(1)
})

it("keeps a transparent overlay empty while its catalog loads, then mounts it", async () => {
  let resolve!: (value: unknown) => void
  load.mockImplementation(
    () =>
      new Promise((r) => {
        resolve = r
      })
  )
  const { container } = render(<FullMessagesGate fallback={null}>overlay</FullMessagesGate>)
  expect(container).toBeEmptyDOMElement()
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
  await act(async () => {
    resolve({ pet: { title: "Pet" } })
  })
  expect(screen.getByText("overlay")).toBeInTheDocument()
  expect(mockEndWait).not.toHaveBeenCalled()
})

it("retains language-load recovery when the loading fallback is empty", async () => {
  load.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ pet: {} })
  render(<FullMessagesGate fallback={null}>overlay</FullMessagesGate>)
  await screen.findByRole("alert")
  expect(screen.queryByText("overlay")).not.toBeInTheDocument()
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "retryLanguage" }))
  await screen.findByText("overlay")
})

it("loads only Chinese for a Chinese user and includes plugin messages", async () => {
  mockLocale = "zh-CN"
  load.mockResolvedValue({ chat: { title: "聊天" } })
  render(
    <FullMessagesGate additionalMessages={{ "zh-CN": { plugin: { title: "插件" } } }}>
      workspace
    </FullMessagesGate>
  )
  await screen.findByText("workspace")
  expect(load.mock.calls).toEqual([["zh-CN"]])
  expect(mockProviders.at(-1)?.messages).toEqual({
    chat: { title: "聊天" },
    plugin: { title: "插件" },
  })
})

it("offers a working retry without mounting incomplete UI on chunk failure", async () => {
  load.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ chat: {} })
  render(<FullMessagesGate>workspace</FullMessagesGate>)
  await screen.findByRole("alert")
  expect(screen.queryByText("workspace")).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "retryLanguage" }))
  await screen.findByText("workspace")
  expect(load).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
})

it("ignores stale requests and switches Chinese back to English without remounting children", async () => {
  let resolveChinese!: (value: unknown) => void
  load.mockResolvedValueOnce({ greeting: "Hello" })
  let mounts = 0
  function Child() {
    const React = jest.requireActual("react")
    React.useEffect(() => {
      mounts++
    }, [])
    return <div>workspace</div>
  }
  const { rerender } = render(
    <FullMessagesGate>
      <Child />
    </FullMessagesGate>
  )
  await screen.findByText("workspace")
  load.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveChinese = resolve
      })
  )
  mockLocale = "zh-CN"
  rerender(
    <FullMessagesGate>
      <Child />
    </FullMessagesGate>
  )
  expect(mockProviders.at(-1)?.locale).toBe("en")
  mockLocale = "en"
  load.mockResolvedValueOnce({ greeting: "Hello again" })
  rerender(
    <FullMessagesGate>
      <Child />
    </FullMessagesGate>
  )
  await waitFor(() => expect(mockProviders.at(-1)?.messages.greeting).toBe("Hello again"))
  await act(async () => {
    resolveChinese({ greeting: "你好" })
  })
  expect(mockProviders.at(-1)?.locale).toBe("en")
  expect(mounts).toBe(1)
  expect(mockEndWait).toHaveBeenCalledTimes(1)
})

it("does not download SSR English before the boot locale and settings have resolved", async () => {
  const { LocaleReadyContext } = await import("./full-messages-gate")
  load.mockResolvedValue({ greeting: "你好" })
  const { rerender } = render(
    <LocaleReadyContext.Provider value={false}>
      <FullMessagesGate ready={false}>workspace</FullMessagesGate>
    </LocaleReadyContext.Provider>
  )
  expect(load).not.toHaveBeenCalled()
  mockLocale = "zh-CN"
  rerender(
    <LocaleReadyContext.Provider value={true}>
      <FullMessagesGate ready={false}>workspace</FullMessagesGate>
    </LocaleReadyContext.Provider>
  )
  expect(load).not.toHaveBeenCalled()
  rerender(
    <LocaleReadyContext.Provider value={true}>
      <FullMessagesGate ready>workspace</FullMessagesGate>
    </LocaleReadyContext.Provider>
  )
  await screen.findByText("workspace")
  expect(load.mock.calls).toEqual([["zh-CN"]])
})

it("loads only the scoped catalog on the public status document, never the full one", async () => {
  mockPathname = "/status/"
  mockLocale = "zh-CN"
  render(<FullMessagesGate>status page</FullMessagesGate>)
  await screen.findByText("status page")
  expect(load).not.toHaveBeenCalled()
  const messages = mockProviders.at(-1)?.messages as Record<string, Record<string, unknown>>
  expect(Object.keys(messages).sort()).toEqual(["errorPage", "loading", "notFound", "publicStatus"])
  expect(messages.loading).toEqual({ title: "加载中" })
  expect(mockEndWait).not.toHaveBeenCalled()
  expect(messages.publicStatus.brand).toBe("Cognia")
})

it("loads every namespace on a scoped route when asked for the full catalog", async () => {
  // The public share viewer: its page renders from the `share` scope, and the
  // payload, once ready, mounts under a second gate that asks for everything.
  mockPathname = "/share/view"
  load.mockResolvedValue({ chat: { title: "Chat" }, share: { view: {} } })
  render(
    <FullMessagesGate fallback={null}>
      <span>viewer</span>
      <FullMessagesGate fullCatalog fallback={<span>payload loading</span>}>
        <span>payload</span>
      </FullMessagesGate>
    </FullMessagesGate>
  )
  await screen.findByText("payload")
  expect(load.mock.calls).toEqual([["en"]])
  const scoped = mockProviders.find(
    (props) => "share" in props.messages && !("chat" in props.messages)
  )
  expect(Object.keys(scoped?.messages ?? {}).sort()).toEqual([
    "errorPage",
    "loading",
    "notFound",
    "share",
  ])
  expect(mockProviders.at(-1)?.messages).toEqual({ chat: { title: "Chat" }, share: { view: {} } })
})

it("loads only the pet scope on the overlay", async () => {
  mockPathname = "/pet-overlay"
  render(<FullMessagesGate>overlay</FullMessagesGate>)
  await screen.findByText("overlay")
  expect(load).not.toHaveBeenCalled()
  expect(Object.keys(mockProviders.at(-1)?.messages ?? {}).sort()).toEqual([
    "errorPage",
    "loading",
    "notFound",
    "pet",
  ])
})

it("keeps loading the full catalog outside scoped routes", async () => {
  mockPathname = "/settings"
  load.mockResolvedValue({ pet: { title: "Pet" } })
  render(<FullMessagesGate>overlay</FullMessagesGate>)
  await screen.findByText("overlay")
  expect(load.mock.calls).toEqual([["en"]])
})

it("honors an explicit scope override even when pathname is unknown (root 404)", async () => {
  mockPathname = "/does-not-exist"
  render(
    <FullMessagesGate fallback={null} scope="publicDocument">
      <div>not-found</div>
    </FullMessagesGate>
  )
  await screen.findByText("not-found")
  expect(load).not.toHaveBeenCalled()
  expect(Object.keys(mockProviders.at(-1)?.messages ?? {}).sort()).toEqual([
    "errorPage",
    "loading",
    "notFound",
  ])
})
