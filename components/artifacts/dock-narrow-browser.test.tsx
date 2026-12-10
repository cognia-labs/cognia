/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react"

import { selectActivePageTab, useDockTabsStore } from "@/stores/artifact/dock-tabs-store"
import { useChatStore } from "@/stores/chat"
import { useContextWorkbenchStore } from "@/stores/context-workbench/context-workbench-store"

import { NarrowDockBrowser } from "./dock-narrow-browser"

jest.mock("@/lib/browser/local-client", () => ({
  localBrowser: {
    onEvent: jest.fn(async () => () => undefined),
    createSession: jest.fn(),
    closeSession: jest.fn(),
    subscribeFrames: jest.fn(),
    rpc: jest.fn(async () => undefined),
  },
}))

interface PaneProps {
  sessionId?: string
  initialUrl?: string
  dockPage?: {
    owner: string
    tabId: string
    engine: string
    onEngineChange: (engine: string) => void
    onNavigated?: (url: string) => void
  }
}
const panes: PaneProps[] = []
jest.mock("@/components/browser/browser-preview-pane", () => ({
  BrowserPreviewPane: (props: PaneProps) => {
    panes.push(props)
    return (
      <div
        data-testid="pane"
        data-url={props.initialUrl ?? ""}
        data-tab={props.dockPage?.tabId ?? ""}
        data-owner={props.dockPage?.owner ?? ""}
      />
    )
  },
}))
jest.mock("./dock-new-tab-page", () => ({
  DockNewTabPage: (props: {
    sessionId: string | null
    onOpenPage: (url: string) => void
    onOpenPanel: (panelId: string) => void
  }) => (
    <div data-testid="start-page" data-session={props.sessionId ?? ""}>
      <button type="button" onClick={() => props.onOpenPage("https://typed.test/")}>
        open page
      </button>
      <button type="button" onClick={() => props.onOpenPanel("workspace")}>
        open tool
      </button>
    </div>
  ),
}))

function seedTabs(
  sessionId: string,
  pages: Array<{ id: string; url: string }>,
  activePageTabId: string | null
) {
  useDockTabsStore.setState((state) => ({
    bySession: {
      ...state.bySession,
      [sessionId]: {
        order: [],
        dock: null,
        lastUsedAt: Date.now(),
        pages: pages.map((page) => ({ ...page, title: "", engine: "auto" as const })),
        activePageTabId,
      },
    },
  }))
}

const pane = () => screen.getByTestId("pane")

beforeEach(() => {
  panes.length = 0
  useDockTabsStore.setState({ bySession: {} })
  useContextWorkbenchStore.setState({ layouts: {}, availablePanelIds: {} })
  useChatStore.setState({ activeSessionId: "task-a" })
})

describe("NarrowDockBrowser (A14)", () => {
  it("shows the task's page tab in front, bound to that tab like the desktop panel", () => {
    seedTabs(
      "task-a",
      [
        { id: "t1", url: "https://one.test/" },
        { id: "t2", url: "https://two.test/" },
      ],
      "t1"
    )
    render(<NarrowDockBrowser sessionId="task-a" active />)
    expect(pane()).toHaveAttribute("data-url", "https://one.test/")
    expect(pane()).toHaveAttribute("data-tab", "t1")
    expect(pane()).toHaveAttribute("data-owner", "chat:task-a")
  })

  it("continues a desktop task's page after narrowing, settling it as the tab in front", () => {
    // The wide strip left two tabs and none in front (its browser was closed).
    seedTabs(
      "task-a",
      [
        { id: "t1", url: "https://one.test/" },
        { id: "t2", url: "https://two.test/" },
      ],
      null
    )
    render(<NarrowDockBrowser sessionId="task-a" active />)
    expect(pane()).toHaveAttribute("data-url", "https://two.test/")
    expect(selectActivePageTab(useDockTabsStore.getState(), "task-a")?.id).toBe("t2")
  })

  it("leaves the tab in front alone while it is not on screen", () => {
    seedTabs("task-a", [{ id: "t1", url: "https://one.test/" }], null)
    render(<NarrowDockBrowser sessionId="task-a" active={false} />)
    expect(pane()).toHaveAttribute("data-url", "https://one.test/")
    expect(useDockTabsStore.getState().bySession["task-a"]?.activePageTabId).toBeNull()
  })

  it("comes back to each task's own page across task switches", () => {
    seedTabs("task-a", [{ id: "a1", url: "https://a.test/" }], "a1")
    seedTabs("task-b", [{ id: "b1", url: "https://b.test/" }], "b1")
    const view = render(<NarrowDockBrowser sessionId="task-a" active />)
    expect(pane()).toHaveAttribute("data-url", "https://a.test/")
    view.rerender(<NarrowDockBrowser sessionId="task-b" active />)
    expect(pane()).toHaveAttribute("data-url", "https://b.test/")
    view.rerender(<NarrowDockBrowser sessionId="task-a" active />)
    expect(pane()).toHaveAttribute("data-url", "https://a.test/")
  })

  it("remembers where the page went and which engine shows it, on the tab", () => {
    seedTabs("task-a", [{ id: "t1", url: "https://one.test/" }], "t1")
    render(<NarrowDockBrowser sessionId="task-a" active />)
    const props = panes.at(-1)!
    act(() => props.dockPage!.onNavigated!("https://one.test/next"))
    act(() => props.dockPage!.onEngineChange("embedded"))
    expect(useDockTabsStore.getState().bySession["task-a"]?.pages[0]).toMatchObject({
      url: "https://one.test/next",
      engine: "embedded",
    })
  })

  it("starts on the New Tab page with no page tab, and shows the page an address opens", () => {
    render(<NarrowDockBrowser sessionId="task-a" active />)
    expect(screen.getByTestId("start-page")).toHaveAttribute("data-session", "task-a")
    fireEvent.click(screen.getByRole("button", { name: "open page" }))
    expect(selectActivePageTab(useDockTabsStore.getState(), "task-a")?.url).toBe(
      "https://typed.test/"
    )
    expect(pane()).toHaveAttribute("data-url", "https://typed.test/")
  })

  it("opens a tool from the start page in the conversation's workbench", () => {
    render(<NarrowDockBrowser sessionId="task-a" active />)
    fireEvent.click(screen.getByRole("button", { name: "open tool" }))
    const layouts = Object.values(useContextWorkbenchStore.getState().layouts)
    expect(layouts.map((layout) => layout.activePanelId)).toContain("workspace")
  })

  it("draws nothing without a conversation", () => {
    const view = render(<NarrowDockBrowser sessionId={null} active />)
    expect(view.container).toBeEmptyDOMElement()
  })

  it("lets the compact drawer switch, close, and add saved page tabs in the session", () => {
    seedTabs(
      "task-a",
      [
        { id: "ta", url: "https://a.test/" },
        { id: "tb", url: "https://b.test/" },
      ],
      "tb"
    )
    render(<NarrowDockBrowser sessionId="task-a" active />)

    expect(screen.getByTestId("narrow-dock-page-tabs")).toHaveAttribute("role", "tablist")
    expect(screen.getByRole("tab", { name: "b.test" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("tab", { name: "a.test" })).toHaveAttribute("aria-selected", "false")

    // Switch to the other saved page tab.
    fireEvent.click(screen.getByRole("tab", { name: "a.test" }))
    expect(pane()).toHaveAttribute("data-tab", "ta")
    expect(selectActivePageTab(useDockTabsStore.getState(), "task-a")?.id).toBe("ta")

    // Close the second saved page tab directly from the compact drawer.
    const tabB = screen.getByTestId("narrow-dock-page-tab-tb")
    const closeB = tabB.querySelector("button:not([role='tab'])") as HTMLButtonElement
    fireEvent.click(closeB)
    expect(useDockTabsStore.getState().bySession["task-a"]?.pages.map((p) => p.id)).toEqual(["ta"])
    expect(useDockTabsStore.getState().bySession["task-a"]?.closedTabs).toHaveLength(1)
    expect(pane()).toHaveAttribute("data-tab", "ta")

    // Open a new page via the `+` control.
    fireEvent.click(screen.getByTestId("narrow-dock-new-page"))
    expect(screen.getByTestId("start-page")).toBeInTheDocument()
    // Tablist stays keyboard-reachable while on the start page.
    expect(screen.getByRole("tab", { name: "a.test" })).toHaveAttribute("tabindex", "0")
    fireEvent.click(screen.getByRole("button", { name: "open page" }))
    expect(useDockTabsStore.getState().bySession["task-a"]?.pages).toHaveLength(2)
    expect(pane()).toHaveAttribute("data-url", "https://typed.test/")

    // Arrow-key navigation switches between saved pages via roving tabindex.
    const tabList = screen.getByTestId("narrow-dock-page-tabs")
    const secondTab = screen.getByRole("tab", { name: "typed.test" })
    secondTab.focus()
    fireEvent.keyDown(tabList, { key: "ArrowLeft" })
    expect(pane()).toHaveAttribute("data-tab", "ta")
  })
})
