/** @jest-environment jsdom */

import { act, fireEvent, render, screen } from "@testing-library/react"

import type { PersistentProcessRecord } from "@/lib/plugin/persistent-processes/client"
import { processRecord } from "@/lib/plugin/persistent-processes/test-record"

jest.mock("./process-output", () => ({
  ProcessOutput: ({ visible }: { visible: boolean }) => <pre>output {String(visible)}</pre>,
}))
const mockRefresh = jest.fn(async () => [])
jest.mock("@/lib/plugin/persistent-processes/store", () => ({
  ...jest.requireActual("@/lib/plugin/persistent-processes/store"),
  refreshPersistentProcesses: () => mockRefresh(),
}))
const mockOpen = jest.fn()
jest.mock("@/lib/plugin/persistent-processes/controls", () => ({
  ...jest.requireActual("@/lib/plugin/persistent-processes/controls"),
  openProcessPage: (url: string) => mockOpen(url),
}))

import { usePersistentProcessStore } from "@/lib/plugin/persistent-processes/store"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"
import { PAGE_KEPT_MS, PAGE_LOAD_BUDGET_MS, PersistentProcessView } from "./persistent-process-view"

const page = () => screen.queryByTestId("process-page")
const put = (change: Partial<PersistentProcessRecord> = {}) =>
  act(() => usePersistentProcessStore.setState({ records: { i1: processRecord(change) } }))
const declare = (preview?: unknown) =>
  usePluginStore.setState({
    plugins: {
      demo: {
        status: "enabled",
        path: "/plugins/demo",
        manifest: { persistentProcesses: [{ id: "api", label: "API server", preview }] },
      },
    },
  } as never)
/** Rendered, and answered by the Host. */
async function show() {
  const view = render(<PersistentProcessView instanceId="i1" />)
  await later(0)
  return view
}
const later = (ms: number) => act(async () => jest.advanceTimersByTimeAsync(ms))

beforeEach(() => {
  jest.useFakeTimers()
  mockOpen.mockReset()
  declare({ port: "http", path: "/app" })
  usePersistentProcessStore.setState({ records: {} })
})
afterEach(() => jest.useRealTimers())

describe("PersistentProcessView", () => {
  it("shows the declared page of the assigned port, in a frame of its own", async () => {
    put()
    await show()
    expect(screen.getByRole("region", { name: "API server" })).toBeInTheDocument()
    expect(page()).toHaveAttribute("src", "http://127.0.0.1:41001/app")
    expect(page()).toHaveAttribute("sandbox", "allow-scripts allow-same-origin allow-forms")
    expect(page()).toHaveAttribute("referrerpolicy", "no-referrer")
    expect(page()).not.toHaveAttribute("allow")
    expect(page()).toHaveAccessibleName("Page of API server")
  })

  it("shows the output until the process is ready", async () => {
    put({ state: "starting" })
    await show()
    expect(screen.getByText("output true")).toBeInTheDocument()
    expect(page()).not.toBeInTheDocument()
    put({ revision: 2 })
    expect(page()).toBeInTheDocument()
    expect(screen.queryByText(/^output/)).not.toBeInTheDocument()
  })

  it("keeps the page while the user looks at the output", async () => {
    put()
    await show()
    const frame = page()
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Output" }))
    expect(screen.getByText("output true")).toBeInTheDocument()
    expect(page()).toBe(frame)
    expect(frame?.parentElement).toHaveClass("hidden")
  })

  it("says why it is not well, with the page still there", async () => {
    put({ state: "unhealthy", reason: "check_failed", detail: "HTTP 500" })
    await show()
    expect(screen.getByRole("alert")).toHaveTextContent("It no longer passes its check.HTTP 500")
    expect(page()).toBeInTheDocument()
  })

  it("fills itself with the output when no page is declared", async () => {
    declare()
    put({ ports: {} })
    await show()
    expect(screen.getByText("output true")).toBeInTheDocument()
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument()
  })

  it("says that a process its plugin talks to ends with the app", async () => {
    put()
    await show()
    expect(screen.queryByText(/stops when Cognia restarts/)).not.toBeInTheDocument()
    put({ revision: 2, rules: { ...processRecord().rules, stdin: "open" } })
    expect(screen.getByText(/stops when Cognia restarts/)).toBeInTheDocument()
  })

  it("drops the page a while after it went out of sight, and loads it again", async () => {
    put()
    const { rerender } = await show()
    fireEvent.load(page()!)
    rerender(<PersistentProcessView instanceId="i1" active={false} />)
    await later(PAGE_KEPT_MS - 1)
    expect(page()).toBeInTheDocument()
    await later(1)
    expect(page()).not.toBeInTheDocument()
    rerender(<PersistentProcessView instanceId="i1" active />)
    expect(page()).toBeInTheDocument()
  })

  it("offers the browser when the page does not load in a frame", async () => {
    put()
    await show()
    await later(PAGE_LOAD_BUDGET_MS)
    expect(page()).not.toBeInTheDocument()
    expect(screen.getByTestId("process-page-refused")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Open in the side browser" }))
    expect(mockOpen).toHaveBeenCalledWith("http://127.0.0.1:41001/app")
  })

  it("does not call a page that did load refused", async () => {
    put()
    await show()
    fireEvent.load(page()!)
    await later(PAGE_LOAD_BUDGET_MS)
    expect(page()).toBeInTheDocument()
  })

  it("says that the process is gone, once the Host was asked", async () => {
    render(<PersistentProcessView instanceId="i1" />)
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    await later(0)
    expect(screen.getByRole("status")).toHaveTextContent("This process no longer exists.")
  })
})
