/** @jest-environment jsdom */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

import { DockOmnibox, resolveOmniboxTarget } from "./dock-omnibox"
import { serveLocalFile } from "@/lib/browser/local-content-client"
import { requestCommandPalette } from "@/lib/shell/command-palette-request"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}${JSON.stringify(values)}` : key,
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
jest.mock("@/lib/browser/local-content-client", () => ({
  ...jest.requireActual("@/lib/browser/local-content-client"),
  serveLocalFile: jest.fn(),
}))
jest.mock("@/lib/shell/command-palette-request", () => ({ requestCommandPalette: jest.fn() }))

const onOpenPage = jest.fn()

function renderOmnibox(desktop = false) {
  render(<DockOmnibox desktop={desktop} onOpenPage={onOpenPage} />)
  return screen.getByRole("textbox", { name: "omniboxLabel" })
}

beforeEach(() => jest.clearAllMocks())

describe("resolveOmniboxTarget", () => {
  it.each([
    ["", null],
    ["   ", null],
    ["example.com", { kind: "url", url: "https://example.com/" }],
    ["localhost:3000", { kind: "url", url: "http://localhost:3000/" }],
    ["http://intranet", { kind: "url", url: "http://intranet/" }],
    ["192.168.1.4:8080/app", { kind: "url", url: "http://192.168.1.4:8080/app" }],
    // A bare word would otherwise open https://react/.
    ["react", { kind: "search", query: "react" }],
    ["fix the login bug", { kind: "search", query: "fix the login bug" }],
    ["/tmp/report.html", { kind: "path", path: "/tmp/report.html" }],
    ["file:///tmp/a.html", { kind: "path", path: "/tmp/a.html" }],
  ])("%j", (input, expected) => {
    expect(resolveOmniboxTarget(input)).toEqual(expected)
  })
})

describe("DockOmnibox", () => {
  it("opens an address in the dock's browser", async () => {
    const user = userEvent.setup()
    await user.type(renderOmnibox(), "example.com{Enter}")
    expect(onOpenPage).toHaveBeenCalledWith("https://example.com/")
  })

  it("hands anything else to the command palette with the words typed", async () => {
    const user = userEvent.setup()
    await user.type(renderOmnibox(), "auth token{Enter}")
    expect(requestCommandPalette).toHaveBeenCalledWith({ query: "auth token" })
    expect(onOpenPage).not.toHaveBeenCalled()
  })

  it("serves a local file on the desktop, and says when it cannot", async () => {
    const user = userEvent.setup()
    jest
      .mocked(serveLocalFile)
      .mockResolvedValueOnce({ url: "http://127.0.0.1:9/a.html", root: "r" })
    const box = renderOmnibox(true)
    await user.type(box, "/tmp/a.html{Enter}")
    await waitFor(() => expect(onOpenPage).toHaveBeenCalledWith("http://127.0.0.1:9/a.html"))

    jest.mocked(serveLocalFile).mockRejectedValueOnce(new Error("denied"))
    await user.clear(box)
    await user.type(box, "/tmp/b.html{Enter}")
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('openFailed{"path":"/tmp/b.html"}')
    )
  })

  it("cannot serve local files off the desktop", async () => {
    const user = userEvent.setup()
    await user.type(renderOmnibox(), "/tmp/a.html{Enter}")
    expect(serveLocalFile).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalled()
  })

  it("takes the focus of the tab that opened it", () => {
    expect(renderOmnibox()).toHaveFocus()
  })

  it("names what Enter will do while typing, and offers nothing to press before that", async () => {
    const user = userEvent.setup()
    const box = renderOmnibox()
    expect(screen.queryByRole("button")).toBeNull()
    await user.type(box, "react")
    expect(screen.getByRole("button")).toHaveTextContent("search")
    await user.type(box, ".dev")
    expect(screen.getByRole("button")).toHaveTextContent("openPage")
    await user.click(screen.getByRole("button"))
    expect(onOpenPage).toHaveBeenCalledWith("https://react.dev/")
    await user.clear(box)
    await user.type(box, "/tmp/a.html")
    expect(screen.getByRole("button")).toHaveTextContent("openFile")
  })
})
