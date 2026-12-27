/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import en from "@/i18n/messages/en.json"
import type { LocalPreviews } from "@/hooks/browser/use-local-previews"

jest.mock("@tauri-apps/plugin-dialog", () => ({ open: jest.fn(), save: jest.fn() }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/hooks/browser/use-local-previews", () => ({ useLocalPreviews: jest.fn() }))
jest.mock("@/lib/browser/local-content-client", () => ({
  serveLocalFile: jest.fn(),
  stopLocalFile: jest.fn(),
}))

import { open as openDialog } from "@tauri-apps/plugin-dialog"
import { toast } from "sonner"
import { useLocalPreviews } from "@/hooks/browser/use-local-previews"
import { serveLocalFile, stopLocalFile } from "@/lib/browser/local-content-client"

import { BrowserLocalPreviews, LOCAL_PREVIEW_LIMIT } from "./browser-local-previews"

const copy = en.browserVault.localContent

const web = {
  name: "web",
  runtimeExecutable: "pnpm",
  runtimeArgs: ["dev"],
  port: 3000,
  url: null,
  cwd: null,
  env: {},
}
const vite = {
  url: "http://localhost:5173/",
  port: 5173,
  pid: 42,
  process: "node",
  title: "Vite App",
}
const bare = { url: "http://localhost:4310/", port: 4310, pid: null, process: null, title: null }
const site = { path: "/Users/me/site", root: "r1", url: "http://127.0.0.1:61000/abc/" }

const refresh = jest.fn()
const start = jest.fn()

function previews(overrides: Partial<LocalPreviews> = {}) {
  jest.mocked(useLocalPreviews).mockReturnValue({
    loading: false,
    servers: [],
    serversFailed: false,
    configurations: [],
    listening: new Set(),
    invalid: 0,
    launchError: null,
    served: [],
    hasProject: false,
    starting: null,
    refresh,
    start,
    ...overrides,
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  previews()
})

it("lists servers, shared folders and launch configurations in one list", () => {
  previews({ servers: [bare, vite], served: [site], configurations: [web], hasProject: true })
  const onOpen = jest.fn()
  render(<BrowserLocalPreviews sessionId="s1" onOpen={onOpen} />)
  expect(useLocalPreviews).toHaveBeenCalledWith("s1")

  const list = within(screen.getByRole("region", { name: copy.title })).getByRole("list")
  expect(
    within(list).getByRole("button", { name: "Open http://localhost:4310/" })
  ).toHaveTextContent("localhost:4310Port 4310")
  expect(
    within(list).getByRole("button", { name: "Open http://localhost:5173/" })
  ).toHaveTextContent("Vite AppPort 5173 · node")
  expect(within(list).getByRole("button", { name: /^site/ })).toHaveTextContent("site/Users/me")
  expect(within(list).getByTestId("browser-launch-config-web")).toHaveTextContent(
    "webpnpm devPort 3000"
  )

  fireEvent.click(within(list).getByRole("button", { name: "Open http://localhost:5173/" }))
  expect(onOpen).toHaveBeenLastCalledWith("http://localhost:5173/")
  fireEvent.click(within(list).getByRole("button", { name: /^site/ }))
  expect(onOpen).toHaveBeenLastCalledWith(site.url)
})

it("folds a long list behind one row", () => {
  const servers = Array.from({ length: LOCAL_PREVIEW_LIMIT + 2 }, (_, i) => ({
    ...bare,
    port: 4000 + i,
    url: `http://localhost:${4000 + i}/`,
  }))
  previews({ servers })
  render(<BrowserLocalPreviews onOpen={jest.fn()} />)
  expect(screen.getAllByRole("button", { name: /^Open http/ })).toHaveLength(LOCAL_PREVIEW_LIMIT)
  fireEvent.click(screen.getByRole("button", { name: "Show 2 more" }))
  expect(screen.getAllByRole("button", { name: /^Open http/ })).toHaveLength(servers.length)
  expect(screen.queryByRole("button", { name: /more$/ })).toBeNull()
})

it("says what an empty list needs, and only once it is known to be empty", () => {
  previews({ loading: true })
  const view = render(<BrowserLocalPreviews onOpen={jest.fn()} />)
  expect(screen.getByRole("status")).toBeInTheDocument()
  expect(screen.queryByText(copy.empty)).toBeNull()

  previews()
  view.rerender(<BrowserLocalPreviews onOpen={jest.fn()} />)
  expect(screen.queryByRole("status")).toBeNull()
  expect(screen.getByText(copy.empty)).toBeInTheDocument()

  previews({ hasProject: true })
  view.rerender(<BrowserLocalPreviews onOpen={jest.fn()} />)
  expect(screen.getByText(copy.emptyProject)).toBeInTheDocument()
})

it("reports what could not be read, and reads again on refresh", () => {
  previews({ serversFailed: true, launchError: "ValueExpected at offset 0", invalid: 2 })
  render(<BrowserLocalPreviews onOpen={jest.fn()} />)
  expect(screen.getByText(copy.devServersFailed)).toBeInTheDocument()
  expect(
    screen.getByText("Could not read launch.json: ValueExpected at offset 0")
  ).toBeInTheDocument()
  expect(screen.getByText(/^2 launch entries were skipped/)).toBeInTheDocument()
  expect(screen.queryByText(copy.empty)).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: en.browserVault.common.refresh }))
  expect(refresh).toHaveBeenCalledTimes(1)
})

describe("launch configurations", () => {
  it("starts one and opens its page once it answers", async () => {
    const user = userEvent.setup()
    const onOpen = jest.fn()
    previews({ configurations: [web], hasProject: true })
    start.mockResolvedValueOnce({ kind: "ready", url: "http://localhost:3000/" })
    render(<BrowserLocalPreviews sessionId="s1" onOpen={onOpen} />)
    await user.click(screen.getByRole("button", { name: "Start web and open it" }))
    expect(start).toHaveBeenCalledWith(web)
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("http://localhost:3000/"))
  })

  it("says a running one opens rather than starts", () => {
    previews({ configurations: [web], listening: new Set([3000]) })
    render(<BrowserLocalPreviews onOpen={jest.fn()} />)
    expect(screen.getByRole("button", { name: "Open web" })).toBeInTheDocument()
  })

  it("shows which one is starting and holds the others", () => {
    previews({ configurations: [web, { ...web, name: "docs" }], starting: "web" })
    render(<BrowserLocalPreviews onOpen={jest.fn()} />)
    expect(screen.getByTestId("browser-launch-config-web")).toHaveTextContent(copy.starting)
    expect(screen.getByTestId("browser-launch-config-web")).toBeDisabled()
    expect(screen.getByTestId("browser-launch-config-docs")).toBeDisabled()
  })

  it("reports a portless start, a timeout and a failure, and stays quiet when cancelled", async () => {
    const user = userEvent.setup()
    const onOpen = jest.fn()
    previews({ configurations: [web] })
    render(<BrowserLocalPreviews onOpen={onOpen} />)
    const row = screen.getByTestId("browser-launch-config-web")

    start.mockResolvedValueOnce(null)
    await user.click(row)
    expect(toast.error).not.toHaveBeenCalled()

    start.mockResolvedValueOnce({ kind: "started" })
    await user.click(row)
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("web started in a terminal tab.")
    )

    start.mockResolvedValueOnce({ kind: "timeout", port: 3000 })
    await user.click(row)
    await waitFor(() =>
      expect(toast.error).toHaveBeenLastCalledWith(
        "web did not open port 3000 in time. Check its terminal tab."
      )
    )

    start.mockRejectedValueOnce(new Error("denied"))
    await user.click(row)
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith("Could not start web: denied"))
    expect(onOpen).not.toHaveBeenCalled()
  })
})

describe("local files", () => {
  it.each([
    ["file", copy.openFile, "/Users/me/site/index.html"],
    ["folder", copy.openFolder, "/Users/me/site"],
  ])("serves a picked %s and opens it", async (kind, name, path) => {
    const user = userEvent.setup()
    const onOpen = jest.fn()
    jest.mocked(openDialog).mockResolvedValueOnce(path as never)
    jest.mocked(serveLocalFile).mockResolvedValueOnce({ url: "http://127.0.0.1:1/x", root: "r" })
    render(<BrowserLocalPreviews onOpen={onOpen} />)
    await user.click(screen.getByRole("button", { name }))
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("http://127.0.0.1:1/x"))
    expect(openDialog).toHaveBeenCalledWith({ multiple: false, directory: kind === "folder" })
    expect(serveLocalFile).toHaveBeenCalledWith(path)
  })

  it("does nothing when the picker is cancelled, and reports a file it cannot serve", async () => {
    const user = userEvent.setup()
    const onOpen = jest.fn()
    jest
      .mocked(openDialog)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("/bad" as never)
    jest.mocked(serveLocalFile).mockRejectedValueOnce(new Error("denied"))
    render(<BrowserLocalPreviews onOpen={onOpen} />)
    await user.click(screen.getByRole("button", { name: copy.openFile }))
    expect(serveLocalFile).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: copy.openFile }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(copy.serveFailed))
    expect(onOpen).not.toHaveBeenCalled()
  })

  it("stops sharing by root, and says when it could not", async () => {
    const user = userEvent.setup()
    previews({ served: [site] })
    jest.mocked(stopLocalFile).mockResolvedValueOnce(undefined)
    render(<BrowserLocalPreviews onOpen={jest.fn()} />)
    const stop = screen.getByRole("button", { name: "Stop sharing site" })
    await user.click(stop)
    expect(stopLocalFile).toHaveBeenCalledWith("r1")
    expect(toast.error).not.toHaveBeenCalled()
    jest.mocked(stopLocalFile).mockRejectedValueOnce(new Error("gone"))
    await user.click(stop)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(copy.stopFailed))
  })
})
