/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import {
  DockTabStrip,
  drawnDockTabs,
  isKnownDockPanel,
  isReopenClosedTabShortcut,
  pageTabLabel,
  presentDockTabs,
  reorderDirection,
} from "./dock-tab-strip"
import { dockSessionScopeKey, openDockNewTab } from "@/lib/artifacts/dock-pages"
import {
  __resetDockTabFocusForTests,
  registerDockFocusReturn,
} from "@/lib/artifacts/dock-tab-focus"
import { setLocalChromiumInstalled } from "@/lib/browser/agent-engine"
import { openExternal } from "@/lib/tauri/opener"
import {
  closeDocumentViewerPage,
  hasDocumentViewerPage,
} from "@/lib/browser/document-viewer-session"
import { contextPanelRegistry } from "@/lib/context-workbench/panel-registry"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { selectClosedTabCount, useDockTabsStore } from "@/stores/artifact/dock-tabs-store"
import { useDockDocumentsStore } from "@/stores/artifact/dock-documents-store"
import { subscribeDockDocumentLifecycle } from "@/lib/artifacts/dock-documents"
import { useChatStore } from "@/stores/chat"
import { useChatViewportStore } from "@/stores/chat/chat-viewport-store"
import { useContextWorkbenchStore } from "@/stores/context-workbench/context-workbench-store"
import { toast } from "sonner"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}${JSON.stringify(values)}` : key,
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
jest.mock("@/lib/tauri/opener", () => ({ openExternal: jest.fn() }))
jest.mock("@/lib/browser/document-viewer-session", () => ({
  ...jest.requireActual("@/lib/browser/document-viewer-session"),
  hasDocumentViewerPage: jest.fn(() => false),
  closeDocumentViewerPage: jest.fn(async () => true),
}))
jest.mock("@/components/chat/motion/motion-reveal", () => ({
  MotionSelectionIndicator: () => null,
}))

const SESSION = "s1"
const SCOPE = dockSessionScopeKey("s1")
const onWidthHint = jest.fn()

function artifact(id: string, title: string) {
  return {
    id,
    sessionId: SESSION,
    messageId: `m-${id}`,
    type: "document",
    title,
    content: "x",
    version: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }
}

function setPanels(activatedPanelIds: string[], activePanelId: string | null) {
  act(() =>
    useContextWorkbenchStore.setState({
      layouts: {
        [SCOPE]: {
          mode: "narrow",
          width: 360,
          panelWidths: {},
          activePanelId,
          userPinned: false,
          activatedPanelIds,
          pendingPanelIds: [],
          lastUsedAt: Date.now(),
          splitPanelId: null,
          splitRatio: 50,
        },
      },
    })
  )
}

function setArtifacts(open: string[], active: string | null) {
  act(() =>
    useArtifactStore.setState({
      artifacts: { a1: artifact("a1", "Report"), a2: artifact("a2", "Notes") } as never,
      openArtifactIdsBySession: { [SESSION]: open },
      activeArtifactIdBySession: { [SESSION]: active },
    })
  )
}

function renderStrip() {
  return render(
    <DockTabStrip sessionId={SESSION} sessionScopeKey={SCOPE} onWidthHint={onWidthHint} />
  )
}

function tabNames() {
  return screen.getAllByRole("tab").map((tab) => tab.textContent)
}

beforeEach(() => {
  jest.clearAllMocks()
  localStorage.clear()
  __resetDockTabFocusForTests()
  useChatStore.setState({ activeSessionId: SESSION })
  useDockTabsStore.setState({ bySession: {} })
  useDockDocumentsStore.setState({ bySession: {} })
  useArtifactDockLayoutStore.getState().resetLayout()
  act(() => useArtifactDockLayoutStore.getState().setDockCollapsed(false))
  useContextWorkbenchStore.setState({ layouts: {}, availablePanelIds: {} })
  setArtifacts([], null)
})

afterEach(() => subscribeDockDocumentLifecycle()())

it("draws document titles/provider icons, activates and closes individual documents", () => {
  useDockDocumentsStore.getState().put(SESSION, {
    id: "d1",
    providerId: "google",
    resourceKind: "doc",
    resourceId: "abcdefghijklmnop1234",
    url: "https://docs.google.com/document/d/abcdefghijklmnop1234/edit",
    title: "Cloud report",
    view: "snapshot",
    openedAt: 1,
  })
  setPanels(["cloud-document", "new-tab"], "new-tab")
  renderStrip()
  expect(tabNames()).toEqual(["contextWorkbench.newTab.title", "DCloud report"])
  fireEvent.click(screen.getByRole("tab", { name: "Cloud report" }))
  expect(useDockDocumentsStore.getState().bySession[SESSION].activeDocumentTabId).toBe("d1")
  expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("cloud-document")
  expect(onWidthHint).toHaveBeenCalledWith("wide", "cloud-document")
  fireEvent.click(screen.getByRole("button", { name: 'close{"name":"Cloud report"}' }))
  expect(useDockDocumentsStore.getState().bySession[SESSION].documents).toHaveLength(0)
})

it("uses a generic document icon for a plugin provider", () => {
  useDockDocumentsStore.getState().put(SESSION, {
    id: "plugin-doc",
    providerId: "plugin:acme/docs",
    resourceKind: "doc",
    resourceId: "report",
    url: "",
    title: "Plugin report",
    view: "snapshot",
    openedAt: 1,
  })
  setPanels(["cloud-document"], "cloud-document")
  renderStrip()
  const tab = screen.getByRole("tab", { name: "Plugin report" })
  expect(tab.querySelector(".lucide-file-text")).toBeInTheDocument()
  expect(within(tab).queryByRole("img")).toBeNull()
})

it("offers document open/copy actions and uses the canonical link", async () => {
  const user = userEvent.setup()
  ;(openExternal as jest.Mock).mockResolvedValue(undefined)
  const url = "https://docs.google.com/document/d/abcdefghijklmnop1234/edit"
  useDockDocumentsStore.getState().put(SESSION, {
    id: "doc",
    providerId: "google",
    resourceKind: "doc",
    resourceId: "abcdefghijklmnop1234",
    url,
    title: "Cloud",
    view: "live",
    openedAt: 1,
  })
  setPanels(["cloud-document"], "cloud-document")
  renderStrip()
  await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("tab", { name: "Cloud" }) })
  expect(screen.getByRole("menuitem", { name: "copyLink" })).toBeInTheDocument()
  await user.click(screen.getByRole("menuitem", { name: "openSystem" }))
  expect(openExternal).toHaveBeenCalledWith(url)
})

describe("presentDockTabs", () => {
  it("lists panels, the one in front included, then open artifacts that exist", () => {
    expect(
      presentDockTabs({
        activatedPanelIds: ["browser", "nope"],
        activePanelId: "new-tab",
        openArtifactIds: ["a1", "gone"],
        artifactExists: (id) => id === "a1",
        isKnownPanel: (id) => id !== "nope",
      })
    ).toEqual(["panel:browser", "panel:new-tab", "artifact:a1"])
  })

  it("knows first-party panels and registered plugin panels only", () => {
    expect(isKnownDockPanel("workspace")).toBe(true)
    expect(isKnownDockPanel("not-a-panel")).toBe(false)
  })
})

describe("DockTabStrip", () => {
  it("draws panels and artifacts as one tablist, marking what is in front", () => {
    setPanels(["new-tab", "workspace"], "workspace")
    setArtifacts(["a1"], null)
    renderStrip()

    expect(screen.getByRole("tablist", { name: "label" })).toBeInTheDocument()
    expect(tabNames()).toEqual([
      "contextWorkbench.newTab.title",
      "artifacts.dock.workspaceMode",
      "Report",
    ])
    expect(screen.getByRole("tab", { name: "artifacts.dock.workspaceMode" })).toHaveAttribute(
      "aria-selected",
      "true"
    )
  })

  it("shows the artifact in front when one is active, whatever the panel scope says", () => {
    setPanels(["workspace"], "workspace")
    setArtifacts(["a1"], "a1")
    renderStrip()
    expect(screen.getByRole("tab", { name: "Report" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("tab", { name: "artifacts.dock.workspaceMode" })).toHaveAttribute(
      "aria-selected",
      "false"
    )
  })

  it("parks the artifact when a panel tab is chosen, keeping its tab", () => {
    setPanels(["workspace"], "workspace")
    setArtifacts(["a1"], "a1")
    renderStrip()

    fireEvent.click(screen.getByRole("tab", { name: "artifacts.dock.workspaceMode" }))

    expect(useArtifactStore.getState().activeArtifactIdBySession[SESSION]).toBeNull()
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("workspace")
    // The browser wants room: the dock is asked for it.
    expect(onWidthHint).toHaveBeenCalledWith("wide", "workspace")
    expect(screen.getByRole("tab", { name: "Report" })).toBeInTheDocument()
  })

  it("brings an artifact forward from its tab", () => {
    setPanels(["workspace"], "workspace")
    setArtifacts(["a1", "a2"], null)
    renderStrip()
    fireEvent.click(screen.getByRole("tab", { name: "Notes" }))
    expect(useArtifactStore.getState().activeArtifactIdBySession[SESSION]).toBe("a2")
  })

  it("hands the front to the right-hand neighbour when the active tab closes", () => {
    setPanels(["workspace", "comments"], "workspace")
    setArtifacts(["a1"], null)
    renderStrip()

    fireEvent.click(
      screen.getByRole("button", { name: 'close{"name":"artifacts.dock.workspaceMode"}' })
    )

    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activatedPanelIds).toEqual([
      "comments",
    ])
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("comments")
  })

  it("closes an artifact tab through the artifact store", () => {
    setPanels(["workspace"], "workspace")
    setArtifacts(["a1", "a2"], "a1")
    renderStrip()
    // Middle-click, the browser convention.
    fireEvent(
      screen.getByRole("tab", { name: "Report" }),
      new MouseEvent("auxclick", { bubbles: true, button: 1 })
    )
    expect(useArtifactStore.getState().openArtifactIdsBySession[SESSION]).toEqual(["a2"])
    expect(useArtifactStore.getState().activeArtifactIdBySession[SESSION]).toBe("a2")
  })

  it("closes the dock with its last tab", () => {
    setPanels(["new-tab"], "new-tab")
    renderStrip()
    fireEvent.click(
      screen.getByRole("button", { name: 'close{"name":"contextWorkbench.newTab.title"}' })
    )
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(true)
  })

  it("keeps keyboard focus on the tab that takes the front after Delete (A03)", async () => {
    const user = userEvent.setup()
    setPanels(["workspace"], "workspace")
    setArtifacts(["a1", "a2"], "a1")
    renderStrip()
    screen.getByRole("tab", { name: "Report" }).focus()

    await user.keyboard("{Delete}")

    expect(useArtifactStore.getState().openArtifactIdsBySession[SESSION]).toEqual(["a2"])
    // Focus used to fall to <body> with the removed element.
    expect(screen.getByRole("tab", { name: "Notes" })).toHaveFocus()
  })

  it("keeps focus in the strip when Delete closes a tab that is not in front (A03)", async () => {
    const user = userEvent.setup()
    setPanels(["workspace"], "workspace")
    setArtifacts(["a1", "a2"], "a1")
    renderStrip()
    screen.getByRole("tab", { name: "Notes" }).focus()

    await user.keyboard("{Delete}")

    expect(useArtifactStore.getState().activeArtifactIdBySession[SESSION]).toBe("a1")
    expect(screen.getByRole("tab", { name: "Report" })).toHaveFocus()
  })

  it("returns focus to the dock toggle when Delete closes the last tab (A03)", async () => {
    const user = userEvent.setup()
    const toggle = document.createElement("button")
    document.body.appendChild(toggle)
    const dispose = registerDockFocusReturn(toggle)
    setPanels(["new-tab"], "new-tab")
    renderStrip()
    screen.getByRole("tab", { name: "contextWorkbench.newTab.title" }).focus()

    await user.keyboard("{Delete}")

    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(true)
    expect(toggle).toHaveFocus()
    dispose()
    toggle.remove()
  })

  it("leaves focus alone when a pointer closes a tab", () => {
    const outside = document.createElement("button")
    document.body.appendChild(outside)
    setPanels(["workspace"], "workspace")
    setArtifacts(["a1", "a2"], "a1")
    renderStrip()
    outside.focus()

    fireEvent(
      screen.getByRole("tab", { name: "Report" }),
      new MouseEvent("auxclick", { bubbles: true, button: 1 })
    )

    expect(outside).toHaveFocus()
    outside.remove()
  })

  it("leaves out a saved panel tab the conversation can no longer show (C06)", () => {
    setPanels(["new-tab", "project-overview"], "new-tab")
    // The session workbench resolved no Project overview: the project roots are gone.
    act(() =>
      useContextWorkbenchStore.setState({
        availablePanelIds: { [SCOPE]: ["new-tab", "artifacts"] },
      })
    )
    renderStrip()

    expect(tabNames()).toEqual(["contextWorkbench.newTab.title"])
    expect(drawnDockTabs(SESSION, SCOPE)).toEqual(["panel:new-tab"])

    // Once it resolves again, the saved tab is back where it was.
    act(() =>
      useContextWorkbenchStore.setState({
        availablePanelIds: { [SCOPE]: ["new-tab", "project-overview", "artifacts"] },
      })
    )
    expect(tabNames()).toEqual(["contextWorkbench.newTab.title", "projectOverview.panelTitle"])
  })

  it("draws every known panel tab before the workbench has reconciled", () => {
    setPanels(["new-tab", "project-overview"], "new-tab")
    renderStrip()
    expect(tabNames()).toEqual(["contextWorkbench.newTab.title", "projectOverview.panelTitle"])
  })

  it("opens the New Tab page from +, parking the artifact", () => {
    setPanels(["workspace"], "workspace")
    setArtifacts(["a1"], "a1")
    renderStrip()
    fireEvent.click(screen.getByTestId("dock-tab-new"))
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("new-tab")
    expect(useArtifactStore.getState().activeArtifactIdBySession[SESSION]).toBeNull()
  })

  it("keeps the order the user dragged tabs into, across kinds", () => {
    setPanels(["workspace"], "workspace")
    setArtifacts(["a1"], null)
    renderStrip()
    const report = screen.getByTestId("dock-tab-artifact:a1")
    const browser = screen.getByTestId("dock-tab-panel:workspace")
    fireEvent.dragStart(report, { dataTransfer: { effectAllowed: "" } })
    fireEvent.dragOver(browser)
    fireEvent.drop(browser)

    expect(tabNames()).toEqual(["Report", "artifacts.dock.workspaceMode"])
    expect(useDockTabsStore.getState().bySession[SESSION].order).toEqual([
      "artifact:a1",
      "panel:workspace",
    ])
  })

  it("moves through the tabs from the keyboard, activating as it goes", async () => {
    const user = userEvent.setup()
    setPanels(["new-tab", "workspace"], "new-tab")
    setArtifacts(["a1"], null)
    renderStrip()
    screen.getByRole("tab", { name: "contextWorkbench.newTab.title" }).focus()

    await user.keyboard("{ArrowRight}")
    expect(screen.getByRole("tab", { name: "artifacts.dock.workspaceMode" })).toHaveFocus()
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("workspace")

    await user.keyboard("{End}")
    expect(useArtifactStore.getState().activeArtifactIdBySession[SESSION]).toBe("a1")

    await user.keyboard("{Home}")
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("new-tab")
  })

  it("offers referencing and the source jump on an artifact tab", async () => {
    const user = userEvent.setup()
    const jumpToMessage = jest.fn(() => true)
    useChatViewportStore.setState({ jumpToMessage } as never)
    const addContextSelection = jest.fn()
    useChatStore.setState({ addContextSelection } as never)
    setArtifacts(["a1"], "a1")
    renderStrip()

    fireEvent.contextMenu(screen.getByTestId("dock-tab-artifact:a1"))
    await user.click(await screen.findByRole("menuitem", { name: "dock.goToSource" }))
    expect(jumpToMessage).toHaveBeenCalledWith("m-a1", undefined, { align: "center" })

    fireEvent.contextMenu(screen.getByTestId("dock-tab-artifact:a1"))
    await user.click(await screen.findByRole("menuitem", { name: "dock.referenceInChat" }))
    expect(addContextSelection).toHaveBeenCalled()
    useChatViewportStore.setState({ jumpToMessage: null } as never)
  })

  it("marks a panel with something pending", () => {
    setPanels(["workspace", "comments"], "workspace")
    act(() =>
      useContextWorkbenchStore.setState((state) => ({
        layouts: {
          [SCOPE]: { ...state.layouts[SCOPE], pendingPanelIds: ["comments"] },
        },
      }))
    )
    renderStrip()
    expect(
      within(screen.getByTestId("dock-tab-panel:comments")).getByTestId(
        "dock-tab-pending-panel:comments"
      )
    ).toBeInTheDocument()
  })

  it("labels a plugin panel from the registry", () => {
    const unregister = contextPanelRegistry.register({
      id: "plugin-panel",
      activity: "inspect",
      labelKey: "plugin.label",
      label: "Plugin Panel",
      appliesTo: () => true,
      renderer: () => null,
    } as never)
    try {
      setPanels(["plugin-panel"], "plugin-panel")
      renderStrip()
      expect(screen.getAllByRole("tab")).toHaveLength(1)
    } finally {
      if (typeof unregister === "function") unregister()
    }
  })

  it("drops the tab of a plugin panel that is unregistered while it is open", () => {
    const panel = (id: string, label: string) =>
      contextPanelRegistry.register({
        id,
        activity: "inspect",
        labelKey: `plugin.${id}`,
        label,
        appliesTo: () => true,
        renderer: () => null,
      } as never)
    const removals = [panel("goes", "Goes"), panel("stays", "Stays")]
    try {
      setPanels(["goes", "stays"], "goes")
      renderStrip()
      expect(screen.getAllByRole("tab")).toHaveLength(2)
      act(() => removals[0]())
      expect(screen.getByRole("tab")).toHaveTextContent("plugin.stays")
    } finally {
      for (const remove of removals) remove()
    }
  })
})

describe("openDockNewTab", () => {
  it("opens a shut dock on the New Tab page", () => {
    act(() => useArtifactDockLayoutStore.getState().setDockCollapsed(true))
    setArtifacts(["a1"], "a1")
    act(() => openDockNewTab(SESSION, SCOPE))
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(false)
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("new-tab")
    expect(useArtifactStore.getState().activeArtifactIdBySession[SESSION]).toBeNull()
  })
})

describe("page tabs", () => {
  function addPage(id: string, url: string, title = "", activate = false) {
    act(() =>
      useDockTabsStore
        .getState()
        .addPageTab(SESSION, { id, url, title, engine: "auto" }, { activate })
    )
  }

  it("labels a page by its title, else its host, else its address", () => {
    expect(pageTabLabel({ title: "Docs", url: "https://a.test/x" })).toBe("Docs")
    expect(pageTabLabel({ title: "", url: "https://a.test/x" })).toBe("a.test")
    expect(pageTabLabel({ title: "", url: "not a url" })).toBe("not a url")
  })

  it("stands page tabs in for the browser panel", () => {
    expect(
      presentDockTabs({
        activatedPanelIds: ["browser", "workspace"],
        activePanelId: "browser",
        openArtifactIds: ["a1"],
        artifactExists: () => true,
        isKnownPanel: () => true,
        pageTabIds: ["pt-1"],
      })
    ).toEqual(["panel:workspace", "artifact:a1", "page:pt-1"])
  })

  it("draws the strip as the dock shows it, pages included", () => {
    setPanels(["browser", "workspace"], "browser")
    addPage("pt-1", "https://a.test/")
    expect(drawnDockTabs(SESSION, SCOPE)).toEqual(["panel:workspace", "page:pt-1"])
  })

  it("draws pages with their icon, the one shown in front", () => {
    setPanels(["browser"], "browser")
    addPage("pt-1", "https://a.test/", "Alpha")
    addPage("pt-2", "http://localhost:5173/", "", true)
    renderStrip()
    expect(tabNames()).toEqual(["Alpha", "localhost:5173"])
    expect(screen.getByRole("tab", { name: "localhost:5173" })).toHaveAttribute(
      "aria-selected",
      "true"
    )
    expect(screen.queryByRole("tab", { name: "browser.title" })).toBeNull()
    const icon = screen.getByTestId("dock-tab-page:pt-1").querySelector("img")
    expect(icon).toHaveAttribute("src", "https://a.test/favicon.ico")
  })

  it("shows a page from its tab, asking for room", () => {
    setPanels(["workspace"], "workspace")
    setArtifacts(["a1"], "a1")
    addPage("pt-1", "https://a.test/")
    renderStrip()
    fireEvent.click(screen.getByRole("tab", { name: "a.test" }))
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("browser")
    expect(useDockTabsStore.getState().bySession[SESSION].activePageTabId).toBe("pt-1")
    expect(useArtifactStore.getState().activeArtifactIdBySession[SESSION]).toBeNull()
    expect(onWidthHint).toHaveBeenCalledWith("wide", "browser")
  })

  it("closes a page tab, and the browser panel with the last one", () => {
    setPanels(["browser", "workspace"], "browser")
    addPage("pt-1", "https://a.test/", "", true)
    renderStrip()
    fireEvent.click(screen.getByRole("button", { name: 'close{"name":"a.test"}' }))
    expect(useDockTabsStore.getState().bySession[SESSION].pages).toEqual([])
    const layout = useContextWorkbenchStore.getState().layouts[SCOPE]
    expect(layout.activatedPanelIds).toEqual(["workspace"])
    expect(layout.activePanelId).toBe("workspace")
  })

  it("moves a page to the lightweight preview from its menu", async () => {
    const user = userEvent.setup()
    setPanels(["browser"], "browser")
    addPage("pt-1", "https://a.test/", "", true)
    renderStrip()
    fireEvent.contextMenu(screen.getByTestId("dock-tab-page:pt-1"))
    await user.click(await screen.findByRole("menuitem", { name: "openInLightweight" }))
    expect(useDockTabsStore.getState().bySession[SESSION].pages[0].engine).toBe("embedded")
    expect(screen.getByTestId("dock-tab-lightweight-page:pt-1")).toBeInTheDocument()
  })

  it("offers Chromium back only where it is installed", async () => {
    const user = userEvent.setup()
    setPanels(["browser"], "browser")
    act(() =>
      useDockTabsStore
        .getState()
        .addPageTab(SESSION, { id: "pt-1", url: "https://a.test/", title: "", engine: "embedded" })
    )
    const view = renderStrip()
    fireEvent.contextMenu(screen.getByTestId("dock-tab-page:pt-1"))
    await screen.findByRole("menuitem", { name: "openInDefaultBrowser" })
    expect(screen.queryByRole("menuitem", { name: "openInChromium" })).toBeNull()
    view.unmount()

    setLocalChromiumInstalled(true)
    try {
      renderStrip()
      fireEvent.contextMenu(screen.getByTestId("dock-tab-page:pt-1"))
      await user.click(await screen.findByRole("menuitem", { name: "openInChromium" }))
      expect(useDockTabsStore.getState().bySession[SESSION].pages[0].engine).toBe("auto")
    } finally {
      setLocalChromiumInstalled(false)
    }
  })

  it("opens a page in the default browser from its menu", async () => {
    const user = userEvent.setup()
    setPanels(["browser"], "browser")
    addPage("pt-1", "https://a.test/", "", true)
    renderStrip()
    fireEvent.contextMenu(screen.getByTestId("dock-tab-page:pt-1"))
    await user.click(await screen.findByRole("menuitem", { name: "openInDefaultBrowser" }))
    expect(openExternal).toHaveBeenCalledWith("https://a.test/")
  })
})

describe("workbench gap audit regressions", () => {
  function putDocument(id: string, title: string) {
    useDockDocumentsStore.getState().put(SESSION, {
      id,
      providerId: "google",
      resourceKind: "doc",
      resourceId: `abcdefghijklmnop${id}`,
      url: `https://docs.google.com/document/d/abcdefghijklmnop${id}/edit`,
      title,
      view: "live",
      openedAt: 1,
    })
  }

  it("leaves the tab in front alone when it is re-selected (A08)", async () => {
    const user = userEvent.setup()
    act(() => useContextWorkbenchStore.getState().navigatePanel(SCOPE, "workspace", "focus"))
    act(() => useContextWorkbenchStore.getState().setMode(SCOPE, "wide"))
    renderStrip()
    const tab = screen.getByRole("tab", { selected: true })

    fireEvent.click(tab)
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].mode).toBe("wide")
    act(() => useContextWorkbenchStore.getState().setMode(SCOPE, "focus"))
    tab.focus()
    await user.keyboard("{ArrowRight}")
    expect(useContextWorkbenchStore.getState().layouts[SCOPE]).toMatchObject({
      activePanelId: "workspace",
      mode: "focus",
    })
    expect(onWidthHint).not.toHaveBeenCalled()
  })

  it("reads Alt+Shift+arrows and Ctrl+Shift+PageUp/PageDown as a move (F3)", () => {
    const key = (
      k: string,
      mods: Partial<Record<"altKey" | "shiftKey" | "ctrlKey" | "metaKey", boolean>>
    ) =>
      reorderDirection({
        key: k,
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        ...mods,
      })
    expect(key("ArrowLeft", { altKey: true, shiftKey: true })).toBe(-1)
    expect(key("ArrowRight", { altKey: true, shiftKey: true })).toBe(1)
    expect(key("PageUp", { ctrlKey: true, shiftKey: true })).toBe(-1)
    expect(key("PageDown", { ctrlKey: true, shiftKey: true })).toBe(1)
    expect(key("ArrowRight", {})).toBeNull()
    expect(key("ArrowRight", { altKey: true })).toBeNull()
    expect(key("ArrowRight", { altKey: true, shiftKey: true, metaKey: true })).toBeNull()
  })

  it("moves the focused tab from the keyboard, keeping focus on it (F3)", async () => {
    const user = userEvent.setup()
    setPanels(["new-tab", "workspace"], "new-tab")
    setArtifacts(["a1"], null)
    renderStrip()
    const tab = screen.getByRole("tab", { name: "contextWorkbench.newTab.title" })
    expect(tab.getAttribute("aria-keyshortcuts")).toContain(
      "Alt+Shift+ArrowLeft Alt+Shift+ArrowRight"
    )
    tab.focus()

    await user.keyboard("{Alt>}{Shift>}{ArrowRight}{/Shift}{/Alt}")
    expect(tabNames()).toEqual([
      "artifacts.dock.workspaceMode",
      "contextWorkbench.newTab.title",
      "Report",
    ])
    expect(screen.getByRole("tab", { name: "contextWorkbench.newTab.title" })).toHaveFocus()
    // Moving does not select: the panel in front is the one that was.
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("new-tab")

    await user.keyboard("{Alt>}{Shift>}{ArrowLeft}{ArrowLeft}{/Shift}{/Alt}")
    expect(tabNames()[0]).toBe("contextWorkbench.newTab.title")
  })

  it("moves a tab from its menu, with the ends disabled (F3)", async () => {
    const user = userEvent.setup()
    setPanels(["new-tab", "workspace"], "new-tab")
    renderStrip()
    fireEvent.contextMenu(screen.getByTestId("dock-tab-panel:new-tab"))
    expect(await screen.findByRole("menuitem", { name: /moveLeft/ })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await user.click(screen.getByRole("menuitem", { name: /moveRight/ }))
    expect(tabNames()).toEqual(["artifacts.dock.workspaceMode", "contextWorkbench.newTab.title"])
  })

  it("keeps a live document in front until its page agrees to close (A04)", async () => {
    let answer!: (closed: boolean) => void
    jest.mocked(hasDocumentViewerPage).mockReturnValue(true)
    jest
      .mocked(closeDocumentViewerPage)
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => (answer = resolve)))
    putDocument("d1", "Cloud report")
    setPanels(["workspace", "cloud-document"], "workspace")
    renderStrip()

    fireEvent.click(screen.getByRole("button", { name: 'close{"name":"Cloud report"}' }))
    // The document comes forward to show its prompt, and stays there.
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("cloud-document")
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(false)

    await act(async () => answer(true))
    expect(useDockDocumentsStore.getState().bySession[SESSION].documents).toHaveLength(0)
    // …then hands back to the tab that was in front when the close was asked for.
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("workspace")
  })

  it("keeps the dock open behind a last live document until it is closed (A04)", async () => {
    let answer!: (closed: boolean) => void
    jest.mocked(hasDocumentViewerPage).mockReturnValue(true)
    jest
      .mocked(closeDocumentViewerPage)
      .mockImplementation(() => new Promise<boolean>((resolve) => (answer = resolve)))
    putDocument("d1", "Cloud report")
    setPanels(["cloud-document"], "cloud-document")
    renderStrip()

    fireEvent.click(screen.getByRole("button", { name: 'close{"name":"Cloud report"}' }))
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(false)

    // Kept: nothing moves, and a later close still works.
    await act(async () => answer(false))
    expect(useDockDocumentsStore.getState().bySession[SESSION].documents).toHaveLength(1)
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(false)

    fireEvent.click(screen.getByRole("button", { name: 'close{"name":"Cloud report"}' }))
    await act(async () => answer(true))
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(true)
    jest.mocked(closeDocumentViewerPage).mockImplementation(async () => true)
  })
})

describe("reopening closed tabs", () => {
  const closedCount = () => selectClosedTabCount(useDockTabsStore.getState(), SESSION)
  const reopenChord = "{Control>}{Shift>}T{/Shift}{/Control}"

  function putDocument(id: string, title: string, providerId = "google") {
    useDockDocumentsStore.getState().put(SESSION, {
      id,
      providerId,
      resourceKind: "doc",
      resourceId: `abcdefghijklmnop${id}`,
      url:
        providerId === "google"
          ? `https://docs.google.com/document/d/abcdefghijklmnop${id}/edit`
          : "",
      title,
      view: "snapshot",
      openedAt: 1,
    })
  }

  /** The menu reopens once it has closed (its focus hand-back runs on a timer). */
  async function menuClosed() {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
  }

  async function openMenuOn(testId: string) {
    fireEvent.contextMenu(screen.getByTestId(testId))
    return screen.findByRole("menuitem", { name: /reopenClosed/ })
  }

  it("reads Ctrl+Shift+T and ⌘⇧T as the reopen chord", () => {
    const key = (
      k: string,
      mods: Partial<Record<"altKey" | "shiftKey" | "ctrlKey" | "metaKey", boolean>>
    ) =>
      isReopenClosedTabShortcut({
        key: k,
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        ...mods,
      })
    expect(key("T", { ctrlKey: true, shiftKey: true })).toBe(true)
    expect(key("t", { metaKey: true, shiftKey: true })).toBe(true)
    expect(key("t", { ctrlKey: true })).toBe(false)
    expect(key("T", { shiftKey: true })).toBe(false)
    expect(key("T", { ctrlKey: true, shiftKey: true, altKey: true })).toBe(false)
    expect(key("W", { ctrlKey: true, shiftKey: true })).toBe(false)
  })

  it("brings an artifact back where it was, in front and focused, from the keyboard", async () => {
    const user = userEvent.setup()
    setPanels(["workspace"], "workspace")
    setArtifacts(["a1", "a2"], "a1")
    renderStrip()
    expect(screen.getByRole("tab", { name: "Report" }).getAttribute("aria-keyshortcuts")).toContain(
      "Control+Shift+T"
    )
    screen.getByRole("tab", { name: "Report" }).focus()
    await user.keyboard("{Delete}")
    expect(tabNames()).toEqual(["artifacts.dock.workspaceMode", "Notes"])
    expect(closedCount()).toBe(1)

    await user.keyboard(reopenChord)

    expect(tabNames()).toEqual(["artifacts.dock.workspaceMode", "Report", "Notes"])
    expect(screen.getByRole("tab", { name: "Report" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("tab", { name: "Report" })).toHaveFocus()
    expect(closedCount()).toBe(0)
  })

  it("offers reopening from the tab menu only when something was closed", async () => {
    const user = userEvent.setup()
    setPanels(["workspace", "new-tab"], "new-tab")
    renderStrip()
    expect(await openMenuOn("dock-tab-panel:new-tab")).toHaveAttribute("aria-disabled", "true")
    await user.keyboard("{Escape}")

    fireEvent.click(
      screen.getByRole("button", { name: 'close{"name":"artifacts.dock.workspaceMode"}' })
    )
    expect(tabNames()).toEqual(["contextWorkbench.newTab.title"])
    await user.click(await openMenuOn("dock-tab-panel:new-tab"))
    await menuClosed()

    expect(tabNames()).toEqual(["artifacts.dock.workspaceMode", "contextWorkbench.newTab.title"])
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("workspace")
    expect(screen.getByRole("tab", { name: "artifacts.dock.workspaceMode" })).toHaveFocus()
  })

  it("does not remember the New Tab page or an unfilled page", () => {
    setPanels(["workspace", "new-tab", "browser"], "workspace")
    act(() =>
      useDockTabsStore
        .getState()
        .addPageTab(SESSION, { id: "blank", url: "", title: "", engine: "auto" })
    )
    renderStrip()
    fireEvent.click(
      screen.getByRole("button", { name: 'close{"name":"contextWorkbench.newTab.title"}' })
    )
    fireEvent.click(screen.getByRole("button", { name: 'close{"name":""}' }))
    expect(useDockTabsStore.getState().bySession[SESSION].pages).toEqual([])
    expect(closedCount()).toBe(0)
  })

  it("reopens a page fresh on its saved address and engine", async () => {
    const user = userEvent.setup()
    setPanels(["browser", "workspace"], "browser")
    act(() =>
      useDockTabsStore
        .getState()
        .addPageTab(
          SESSION,
          { id: "pt-1", url: "https://a.test/docs", title: "Alpha", engine: "remote" },
          { activate: true }
        )
    )
    act(() =>
      useDockTabsStore.getState().moveTab(SESSION, drawnDockTabs(SESSION, SCOPE), "page:pt-1", 0)
    )
    renderStrip()
    expect(tabNames()).toEqual(["Alpha", "artifacts.dock.workspaceMode"])
    fireEvent.click(screen.getByRole("button", { name: 'close{"name":"Alpha"}' }))
    expect(useDockTabsStore.getState().bySession[SESSION].pages).toEqual([])
    onWidthHint.mockClear()

    await user.click(await openMenuOn("dock-tab-panel:workspace"))
    await menuClosed()

    const [page] = useDockTabsStore.getState().bySession[SESSION].pages
    expect(page).toMatchObject({ url: "https://a.test/docs", title: "Alpha", engine: "remote" })
    expect(page.id).not.toBe("pt-1")
    expect(useDockTabsStore.getState().bySession[SESSION].activePageTabId).toBe(page.id)
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("browser")
    expect(onWidthHint).toHaveBeenCalledWith("wide", "browser")
    expect(tabNames()).toEqual(["Alpha", "artifacts.dock.workspaceMode"])
    expect(screen.getByRole("tab", { name: "Alpha" })).toHaveFocus()
  })

  it("reports a tab that can no longer be shown and does not reopen the one beneath it", async () => {
    const user = userEvent.setup()
    setPanels(["workspace"], "workspace")
    setArtifacts(["a1", "a2"], "a1")
    renderStrip()
    fireEvent.click(screen.getByRole("button", { name: 'close{"name":"Notes"}' }))
    fireEvent.click(screen.getByRole("button", { name: 'close{"name":"Report"}' }))
    expect(closedCount()).toBe(2)
    // The artifact closed last is deleted meanwhile.
    act(() =>
      useArtifactStore.setState((state) => ({
        artifacts: { a2: state.artifacts.a2 },
      }))
    )
    screen.getByRole("tab", { name: "artifacts.dock.workspaceMode" }).focus()

    await user.keyboard(reopenChord)

    expect(toast.error).toHaveBeenCalledWith('reopenUnavailable{"name":"Report"}')
    expect(tabNames()).toEqual(["artifacts.dock.workspaceMode"])
    expect(closedCount()).toBe(1)

    await user.keyboard(reopenChord)
    expect(tabNames()).toEqual(["artifacts.dock.workspaceMode", "Notes"])
  })

  it("skips a panel the conversation can no longer draw", async () => {
    const user = userEvent.setup()
    setPanels(["workspace", "new-tab"], "new-tab")
    renderStrip()
    fireEvent.click(
      screen.getByRole("button", { name: 'close{"name":"artifacts.dock.workspaceMode"}' })
    )
    act(() => useContextWorkbenchStore.setState({ availablePanelIds: { [SCOPE]: ["new-tab"] } }))
    screen.getByRole("tab", { name: "contextWorkbench.newTab.title" }).focus()

    await user.keyboard(reopenChord)

    expect(toast.error).toHaveBeenCalledWith(
      'reopenUnavailable{"name":"artifacts.dock.workspaceMode"}'
    )
    expect(tabNames()).toEqual(["contextWorkbench.newTab.title"])
  })

  it("remembers a live document only once its page agreed to close", async () => {
    let answer!: (closed: boolean) => void
    jest.mocked(hasDocumentViewerPage).mockReturnValue(true)
    jest
      .mocked(closeDocumentViewerPage)
      .mockImplementation(() => new Promise<boolean>((resolve) => (answer = resolve)))
    putDocument("d1", "Cloud report")
    setPanels(["workspace", "cloud-document"], "workspace")
    renderStrip()

    fireEvent.click(screen.getByRole("button", { name: 'close{"name":"Cloud report"}' }))
    await act(async () => answer(false))
    expect(closedCount()).toBe(0)

    fireEvent.click(screen.getByRole("button", { name: 'close{"name":"Cloud report"}' }))
    expect(closedCount()).toBe(0)
    await act(async () => answer(true))
    expect(closedCount()).toBe(1)
    expect(useDockTabsStore.getState().bySession[SESSION].closedTabs?.[0]).toMatchObject({
      kind: "doc",
      index: 1,
      document: { providerId: "google", title: "Cloud report" },
    })
    jest.mocked(hasDocumentViewerPage).mockReturnValue(false)
    jest.mocked(closeDocumentViewerPage).mockImplementation(async () => true)
  })

  it("reopens a document from its descriptor, back in its place", async () => {
    const user = userEvent.setup()
    jest.mocked(hasDocumentViewerPage).mockReturnValue(false)
    useChatStore.setState({ sessions: { [SESSION]: {} } as never })
    putDocument("d1", "Cloud report")
    setPanels(["cloud-document", "workspace"], "workspace")
    act(() =>
      useDockTabsStore.getState().moveTab(SESSION, drawnDockTabs(SESSION, SCOPE), "doc:d1", 0)
    )
    renderStrip()
    expect(tabNames()).toEqual(["DCloud report", "artifacts.dock.workspaceMode"])
    fireEvent.click(screen.getByRole("button", { name: 'close{"name":"Cloud report"}' }))
    expect(useDockDocumentsStore.getState().bySession[SESSION].documents).toHaveLength(0)
    screen.getByRole("tab", { name: "artifacts.dock.workspaceMode" }).focus()
    onWidthHint.mockClear()

    await user.keyboard(reopenChord)

    const [doc] = useDockDocumentsStore.getState().bySession[SESSION].documents
    expect(doc).toMatchObject({
      providerId: "google",
      resourceId: "abcdefghijklmnopd1",
      title: "Cloud report",
      view: "snapshot",
    })
    expect(useContextWorkbenchStore.getState().layouts[SCOPE].activePanelId).toBe("cloud-document")
    expect(onWidthHint).toHaveBeenCalledWith("wide", "cloud-document")
    expect(tabNames()).toEqual(["DCloud report", "artifacts.dock.workspaceMode"])
    expect(screen.getByRole("tab", { name: "Cloud report" })).toHaveFocus()
  })

  it("skips a document whose plugin provider is gone", async () => {
    const user = userEvent.setup()
    jest.mocked(hasDocumentViewerPage).mockReturnValue(false)
    useChatStore.setState({ sessions: { [SESSION]: {} } as never })
    putDocument("p1", "Plugin report", "plugin:acme/docs")
    setPanels(["workspace", "cloud-document"], "workspace")
    renderStrip()
    fireEvent.click(screen.getByRole("button", { name: 'close{"name":"Plugin report"}' }))
    screen.getByRole("tab", { name: "artifacts.dock.workspaceMode" }).focus()

    await user.keyboard(reopenChord)

    expect(toast.error).toHaveBeenCalledWith('reopenUnavailable{"name":"Plugin report"}')
    expect(useDockDocumentsStore.getState().bySession[SESSION]?.documents ?? []).toHaveLength(0)
  })

  it("attributes reopened closed documents as explicit-reopen rather than picker (#20)", async () => {
    const user = userEvent.setup()
    const { configureBehaviorEventExporters } = await import("@/lib/telemetry/events/track-event")
    const { DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS, configureBehaviorTelemetrySettings } =
      await import("@/lib/telemetry/events/settings")
    const captured: Array<{ name: string; attributes: Record<string, unknown> }> = []
    configureBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      destinations: { local: false, remote: true },
      sampleRate: 1,
    })
    configureBehaviorEventExporters([
      {
        id: "capture",
        export: async (event) => {
          captured.push({ name: event.name, attributes: event.attributes })
        },
      },
    ])
    try {
      jest.mocked(hasDocumentViewerPage).mockReturnValue(false)
      useChatStore.setState({ sessions: { [SESSION]: {} } as never })
      putDocument("d2", "Architecture Doc")
      setPanels(["cloud-document", "workspace"], "workspace")
      renderStrip()

      fireEvent.click(screen.getByRole("button", { name: 'close{"name":"Architecture Doc"}' }))
      screen.getByRole("tab", { name: "artifacts.dock.workspaceMode" }).focus()

      await user.keyboard(reopenChord)

      expect(useDockDocumentsStore.getState().bySession[SESSION].documents[0]).toMatchObject({
        title: "Architecture Doc",
        view: "snapshot",
      })
      await waitFor(() =>
        expect(captured).toContainEqual({
          name: "right_panel.continuity.recorded",
          attributes: expect.objectContaining({
            continuityKind: "explicit-reopen",
            panelCategory: "document",
          }),
        })
      )
    } finally {
      configureBehaviorEventExporters([])
      configureBehaviorTelemetrySettings(null)
    }
  })
})
