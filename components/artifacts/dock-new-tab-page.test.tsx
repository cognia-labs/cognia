/** @jest-environment jsdom */
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { UIMessage } from "ai"

import { DockNewTabPage, type DockNewTabPageProps } from "./dock-new-tab-page"
import { useLocalBrowser } from "@/hooks/browser/use-local-browser"
import { useArtifactStore } from "@/stores/artifact/artifact-store"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}${JSON.stringify(values)}` : key,
}))
jest.mock("@/hooks/browser/use-local-browser", () => ({ useLocalBrowser: jest.fn() }))
let recentPages: string[] = []
jest.mock("@/hooks/browser/use-recent-pages", () => ({
  useRecentPages: () => ({ recent: recentPages, clear: jest.fn() }),
}))
jest.mock("./dock-tool-deck", () => ({
  DockToolDeck: ({
    sessionId,
    chromiumReady,
    onOpenPanel,
  }: {
    sessionId: string | null
    chromiumReady: boolean
    onOpenPanel: (panelId: string) => void
  }) => (
    <button
      type="button"
      data-testid="tool-deck"
      data-ready={chromiumReady}
      onClick={() => onOpenPanel("workspace")}
    >
      {`tools of ${sessionId}`}
    </button>
  ),
}))
jest.mock("@/components/browser/browser-local-previews", () => ({
  BrowserLocalPreviews: ({
    sessionId,
    onOpen,
  }: {
    sessionId: string | null
    onOpen: (url: string) => void
  }) => (
    <button type="button" onClick={() => onOpen("http://localhost:3000/")}>
      {`previews of ${sessionId}`}
    </button>
  ),
}))
jest.mock("@/components/browser/local-chromium-install", () => ({
  LocalChromiumInstall: () => <div data-testid="chromium-install" />,
}))

const onOpenPanel = jest.fn()
const onOpenPage = jest.fn()

/** What `useLocalBrowser` knows; `null` is a status not read yet. */
function local(installed: boolean | null, supported = true) {
  jest.mocked(useLocalBrowser).mockReturnValue({
    supported,
    status: installed === null ? null : { installed },
  } as never)
}

function renderPage(props: Partial<DockNewTabPageProps> = {}) {
  const page = () => (
    <DockNewTabPage
      sessionId="s1"
      messages={[]}
      onOpenPanel={onOpenPanel}
      onOpenPage={onOpenPage}
      desktop={false}
      {...props}
    />
  )
  const view = render(page())
  return { ...view, redraw: () => view.rerender(page()) }
}

beforeEach(() => {
  jest.clearAllMocks()
  recentPages = []
  local(null, false)
  useArtifactStore.setState({ artifacts: {}, activeArtifactIdBySession: {} })
})

it("opens an address and a tool in this tab's place", async () => {
  const user = userEvent.setup()
  renderPage()
  await user.type(screen.getByRole("textbox", { name: "omniboxLabel" }), "example.com{Enter}")
  expect(onOpenPage).toHaveBeenCalledWith("https://example.com/")
  await user.click(screen.getByRole("button", { name: "tools of s1" }))
  expect(onOpenPanel).toHaveBeenCalledWith("workspace")
})

it("draws only the lists that have something in them", () => {
  renderPage()
  expect(screen.queryByRole("region")).toBeNull()
  expect(screen.queryByRole("list")).toBeNull()
})

it("lists this task's artifacts, newest first, and opens one", () => {
  act(() =>
    useArtifactStore.setState({
      artifacts: {
        a1: { id: "a1", sessionId: "s1", type: "document", title: "Old", updatedAt: 1 },
        a2: { id: "a2", sessionId: "s1", type: "code", title: "New", updatedAt: 2 },
        a3: { id: "a3", sessionId: "other", type: "code", title: "Elsewhere", updatedAt: 3 },
      } as never,
    })
  )
  renderPage()
  const list = screen.getByRole("region", { name: "artifacts" })
  expect(
    within(list)
      .getAllByRole("button")
      .map((b) => b.textContent)
  ).toEqual(["New", "Old"])
  fireEvent.click(within(list).getByText("New"))
  expect(useArtifactStore.getState().activeArtifactIdBySession.s1).toBe("a2")
})

it("offers the links this task shared", () => {
  const messages = [
    {
      id: "m1",
      role: "assistant",
      parts: [{ type: "text", text: "Docs at https://example.com/guide" }],
    },
  ] as UIMessage[]
  renderPage({ messages })
  const links = screen.getByRole("region", { name: "taskLinks" })
  fireEvent.click(within(links).getByRole("button", { name: "example.com/guide" }))
  expect(onOpenPage).toHaveBeenCalledWith("https://example.com/guide")
})

it("lists recent pages, labelled as global", () => {
  recentPages = ["https://example.com/a"]
  renderPage()
  const recent = screen.getByRole("region", { name: "recent" })
  fireEvent.click(within(recent).getByRole("button", { name: "example.com/a" }))
  expect(onOpenPage).toHaveBeenCalledWith("https://example.com/a")
})

it("previews what runs on this computer, on the desktop only", () => {
  local(true)
  const view = renderPage({ desktop: true })
  fireEvent.click(screen.getByRole("button", { name: "previews of s1" }))
  expect(onOpenPage).toHaveBeenCalledWith("http://localhost:3000/")
  view.unmount()
  renderPage({ desktop: false })
  expect(screen.queryByRole("button", { name: "previews of s1" })).toBeNull()
})

it("offers Chromium only once it is known to be missing", () => {
  local(null)
  const view = renderPage({ desktop: true })
  expect(screen.queryByTestId("chromium-install")).toBeNull()

  local(false)
  view.redraw()
  const install = screen.getByRole("region", { name: "installTitle" })
  expect(within(install).getByTestId("chromium-install")).toBeInTheDocument()
  expect(screen.getByTestId("tool-deck")).toHaveAttribute("data-ready", "false")

  local(true)
  view.redraw()
  expect(screen.queryByTestId("chromium-install")).toBeNull()
  expect(screen.getByTestId("tool-deck")).toHaveAttribute("data-ready", "true")
})
