/** @jest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { CHROME_WEB_STORE_URL, DockToolDeck, type DockToolDeckProps } from "./dock-tool-deck"
import {
  getActiveContextResource,
  getActiveWorkbenchPanels,
} from "@/lib/context-workbench/active-context"
import { terminalAvailable } from "@/lib/terminal/pick-transport"
import { useTerminalStore } from "@/stores/terminal/terminal-store"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}${JSON.stringify(values)}` : key,
}))
let changedFiles = { files: 0, insertions: 0, deletions: 0, linesKnown: true }
jest.mock("@/hooks/chat/use-session-resource-changes", () => ({
  useSessionResourceChanges: () => ({ totals: changedFiles }),
}))
jest.mock("@/lib/context-workbench/active-context", () => ({
  getActiveContextResource: jest.fn(),
  getActiveWorkbenchPanels: jest.fn(),
  getActiveContextRevision: () => 0,
  subscribeActiveContext: () => () => {},
}))
jest.mock("@/lib/terminal/pick-transport", () => ({ terminalAvailable: jest.fn(() => true) }))
jest.mock("@/components/browser/extensions/browser-extensions-panel", () => ({
  BrowserExtensionsPanel: ({ backend, sessionId }: { backend: string; sessionId?: string }) => (
    <div data-testid="extensions-panel">{`${backend}:${sessionId ?? "settings"}`}</div>
  ),
}))

const onOpenPanel = jest.fn()
const onOpenPage = jest.fn()

function renderDeck(props: Partial<DockToolDeckProps> = {}) {
  return render(
    <DockToolDeck
      sessionId="s1"
      chromiumReady={false}
      onOpenPanel={onOpenPanel}
      onOpenPage={onOpenPage}
      {...props}
    />
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  changedFiles = { files: 0, insertions: 0, deletions: 0, linesKnown: true }
  jest.mocked(terminalAvailable).mockReturnValue(true)
  jest.mocked(getActiveContextResource).mockReturnValue({
    kind: "session",
    sessionId: "s1",
    capabilities: [],
  })
  jest.mocked(getActiveWorkbenchPanels).mockReturnValue([
    { id: "new-tab", activity: "preview-run", labelKey: "contextWorkbench.newTab.title" },
    { id: "workspace", activity: "workspace", labelKey: "artifacts.dock.workspaceMode" },
    { id: "session-sidechat", activity: "ai", labelKey: "contextWorkbench.sessionSidechat" },
    { id: "browser", activity: "preview-run", labelKey: "browser.title" },
    { id: "metadata", activity: "inspect", labelKey: "contextWorkbench.metadata.sessionTitle" },
    { id: "memory", activity: "inspect", labelKey: "contextWorkbench.memoryPanel.title" },
  ])
  useTerminalStore.setState({ panelOpen: false })
})

describe("DockToolDeck", () => {
  it("opens this task's tools in place, with the changes' line totals", () => {
    changedFiles = { files: 2, insertions: 12, deletions: 3, linesKnown: true }
    renderDeck()
    const tools = screen.getByRole("region", { name: "tools" })
    expect(within(tools).getByTestId("dock-new-tab-tool-workspace")).toHaveTextContent("+12 −3")
    fireEvent.click(within(tools).getByTestId("dock-new-tab-tool-workspace"))
    expect(onOpenPanel).toHaveBeenCalledWith("workspace")
    fireEvent.click(within(tools).getByTestId("dock-new-tab-tool-session-sidechat"))
    expect(onOpenPanel).toHaveBeenCalledWith("session-sidechat")
  })

  /** P2b: a tool that cannot work here says so before it is picked. */
  it("says why a tool cannot work here, on its tile and under More tools", async () => {
    changedFiles = { files: 2, insertions: 12, deletions: 3, linesKnown: true }
    jest.mocked(getActiveWorkbenchPanels).mockReturnValue([
      {
        id: "workspace",
        activity: "workspace",
        labelKey: "artifacts.dock.workspaceMode",
        unavailable: { reason: "host-not-paired" },
      },
      {
        id: "memory",
        activity: "inspect",
        labelKey: "contextWorkbench.memoryPanel.title",
        unavailable: { reason: "no-session" },
      },
    ])
    const user = userEvent.setup()
    renderDeck()
    const tile = within(screen.getByRole("region", { name: "tools" })).getByTestId(
      "dock-new-tab-tool-workspace"
    )
    expect(tile).toHaveAttribute("data-unavailable", "true")
    expect(tile).toHaveTextContent("reasons.host-not-paired.short")
    // The reason replaces the change totals: there is no workspace to count.
    expect(tile).not.toHaveTextContent("+12")
    // Still opens: the panel explains and carries the step that fixes it.
    fireEvent.click(tile)
    expect(onOpenPanel).toHaveBeenCalledWith("workspace")

    await user.click(screen.getByTestId("dock-new-tab-more-tools"))
    expect(screen.getByRole("menuitem")).toHaveTextContent("reasons.no-session.short")
  })

  it("lists the remaining tools, but never itself, under More tools", async () => {
    const user = userEvent.setup()
    renderDeck()
    await user.click(screen.getByTestId("dock-new-tab-more-tools"))
    const items = screen.getAllByRole("menuitem").map((item) => item.textContent)
    expect(items).toEqual(["contextWorkbench.memoryPanel.title"])
    await user.click(screen.getByRole("menuitem", { name: "contextWorkbench.memoryPanel.title" }))
    expect(onOpenPanel).toHaveBeenCalledWith("memory")
  })

  it("offers no tools while another resource is the active workbench", () => {
    jest.mocked(getActiveContextResource).mockReturnValue({
      kind: "artifact",
      artifactId: "a1",
      version: "1",
      capabilities: [],
    })
    renderDeck()
    expect(screen.queryByTestId("dock-new-tab-tool-workspace")).toBeNull()
  })

  it("toggles the bottom terminal rather than opening a dock tab", () => {
    renderDeck()
    const terminal = screen.getByTestId("dock-new-tab-tool-terminal")
    fireEvent.click(terminal)
    expect(useTerminalStore.getState().panelOpen).toBe(true)
    expect(terminal).toHaveAttribute("aria-pressed", "true")
    expect(terminal).toHaveTextContent("terminalOpen")
    expect(onOpenPanel).not.toHaveBeenCalled()
  })

  it("never offers the browser as a tool: pages open by address", async () => {
    const user = userEvent.setup()
    renderDeck()
    expect(screen.queryByTestId("dock-new-tab-tool-browser")).toBeNull()
    await user.click(screen.getByTestId("dock-new-tab-more-tools"))
    expect(screen.queryByRole("menuitem", { name: "browser.title" })).toBeNull()
  })

  it("adds Chromium's extensions and their store to More tools once it is ready", async () => {
    const user = userEvent.setup()
    const view = renderDeck()
    await user.click(screen.getByTestId("dock-new-tab-more-tools"))
    expect(screen.queryByTestId("dock-new-tab-extensions")).toBeNull()
    expect(screen.queryByTestId("dock-new-tab-web-store")).toBeNull()
    view.unmount()

    renderDeck({ chromiumReady: true })
    await user.click(screen.getByTestId("dock-new-tab-more-tools"))
    await user.click(screen.getByTestId("dock-new-tab-web-store"))
    expect(onOpenPage).toHaveBeenCalledWith(CHROME_WEB_STORE_URL)

    await user.click(screen.getByTestId("dock-new-tab-more-tools"))
    await user.click(screen.getByTestId("dock-new-tab-extensions"))
    expect(await screen.findByTestId("extensions-panel")).toHaveTextContent(
      "local-chromium:settings"
    )
  })

  it("hides the terminal where there is none", () => {
    jest.mocked(terminalAvailable).mockReturnValue(false)
    renderDeck()
    expect(screen.queryByTestId("dock-new-tab-tool-terminal")).toBeNull()
  })

  it("counts changed files when their lines are unknown, and nothing when there are none", () => {
    const view = renderDeck()
    expect(screen.getByTestId("dock-new-tab-tool-workspace")).toHaveTextContent(/^changes$/)
    view.unmount()
    changedFiles = { files: 2, insertions: 0, deletions: 0, linesKnown: false }
    renderDeck()
    expect(screen.getByTestId("dock-new-tab-tool-workspace")).toHaveTextContent(
      'changesFiles{"count":2}'
    )
  })

  it("is not drawn when there is nothing to offer", () => {
    jest.mocked(terminalAvailable).mockReturnValue(false)
    jest.mocked(getActiveWorkbenchPanels).mockReturnValue([])
    const { container } = renderDeck()
    expect(container).toBeEmptyDOMElement()
  })
})
