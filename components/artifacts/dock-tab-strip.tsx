"use client"

/**
 * DockTabStrip — the chat dock's one tab strip (ADR-0214, D6).
 *
 * The dock used to stack two navigations: the open-artifact tabs
 * (`ArtifactTabStrip`) and, beside them, the workbench's own panel tabs or
 * activity rail. A conversation's side chat, its workspace, its browser and its
 * artifacts are all "things open in this task", so they share one strip here,
 * in the order the user arranged them.
 *
 * It owns no tabs. Each kind keeps its existing owner (see
 * `stores/artifact/dock-tabs-store.ts`): panel tabs are the session scope's
 * activated panels, artifact tabs the conversation's open artifacts, page tabs
 * the conversation's open addresses. The strip reads them, lays them out in
 * the remembered order, and drives the owners — `navigatePanel` /
 * `closePanelTab` for a panel, `setActiveArtifact` / `closeArtifact` for an
 * artifact, `lib/artifacts/dock-pages` for a page. Activating a panel or page
 * tab parks the active artifact (`setActiveArtifact(null)` keeps its tab),
 * which is what brings the dock from the artifact surface back to the session
 * surface.
 *
 * The `browser` panel never shows as a tab of its own: it is what renders the
 * page tab in front, so the pages stand in for it.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  CornerUpLeftIcon,
  ExternalLinkIcon,
  FeatherIcon,
  FileTextIcon,
  GlobeIcon,
  MessageSquarePlusIcon,
  PanelRightIcon,
  PlusIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react"

import { SourceFavicon } from "@/components/chat/message-parts/mcp-renderers/common"
import { useOptionalContextWorkbench } from "@/components/context-workbench/context-workbench"
import { MotionSelectionIndicator } from "@/components/chat/motion/motion-reveal"
import { Button } from "@/components/ui/button"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  useActiveArtifactId,
  useArtifactTabSummaries,
  useOpenArtifactIds,
} from "@/hooks/artifacts/use-session-artifacts"
import { useCopy } from "@/hooks/ui/use-copy"
import {
  DOCK_BROWSER_PANEL_ID,
  activateDockPageTab,
  closeDockPageTab,
  openDockNewTab,
  setDockPageEngine,
} from "@/lib/artifacts/dock-pages"
import { wholeArtifactSelection } from "@/lib/artifacts/format-selection-context"
import {
  activateDockDocument,
  closeDockDocument,
  DOCK_DOCUMENT_PANEL_ID,
  openDockDocument,
} from "@/lib/artifacts/dock-documents"
import { getDocsProvider } from "@/lib/docs-providers"
import { isPluginDocsProviderId } from "@/lib/docs-providers/types"
import { selectDockDocuments, useDockDocumentsStore } from "@/stores/artifact/dock-documents-store"
import { isLocalChromiumInstalled } from "@/lib/browser/agent-engine"
import { contextPanelRegistry } from "@/lib/context-workbench/panel-registry"
import { resolveWorkbenchPanelLabel } from "@/lib/context-workbench/panel-label"
import { openExternal } from "@/lib/tauri/opener"
import { formatKeybinding, toAriaKeyShortcuts } from "@/lib/shortcuts/utils"
import { cn } from "@/lib/utils"
import {
  requestDockTabFocus,
  returnFocusFromDock,
  takeDockTabFocus,
} from "@/lib/artifacts/dock-tab-focus"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { selectOpenArtifactIds, useArtifactStore } from "@/stores/artifact/artifact-store"
import {
  artifactTabKey,
  documentTabKey,
  newPageTabId,
  orderDockTabs,
  pageTabKey,
  panelTabKey,
  parseDockTabKey,
  selectClosedTabCount,
  selectPageTabs,
  useDockTabsStore,
  type ClosedDockTab,
  type DockPageTab,
  type DockTabKey,
} from "@/stores/artifact/dock-tabs-store"
import { useChatStore } from "@/stores/chat"
import { useChatViewportStore } from "@/stores/chat/chat-viewport-store"
import {
  classifyRightPanelCategory,
  recordRightPanelContinuity,
  recordRightPanelEntryExposure,
  resolveRightPanelLayout,
} from "@/lib/telemetry/right-panel-telemetry"
import { useContextWorkbenchStore } from "@/stores/context-workbench/context-workbench-store"
import type { ContextPanelMode } from "@cognia/plugin-contract/types/context-workbench"

import { getArtifactTypeIcon } from "./artifact-icons"
import { DOCK_SESSION_PANEL_META, NEW_TAB_PANEL_ID } from "./dock-panel-meta"

const EMPTY_IDS: string[] = []
const EMPTY_PAGES: DockPageTab[] = []

/** A tab close the strip has started; see `settleClose`. */
interface PendingClose {
  key: DockTabKey
  index: number
  previousActive: DockTabKey | null
  focusInStrip: boolean
  /** What reopening it needs, remembered once the close has really happened. */
  closed: ClosedDockTab | null
}

const TAB_ARIA_KEYSHORTCUTS = [
  toAriaKeyShortcuts("alt+shift+ArrowLeft"),
  toAriaKeyShortcuts("alt+shift+ArrowRight"),
  toAriaKeyShortcuts("ctrl+shift+T"),
].join(" ")

/**
 * Whether a key press asks to reopen the tab closed last: Ctrl+Shift+T, or
 * ⌘⇧T on Apple keyboards — the browsers' and editors' chord. Bound on the strip
 * only: the project editor already answers the same chord for its own file
 * tabs, so a window-wide binding would take it from there.
 */
export function isReopenClosedTabShortcut(event: {
  key: string
  altKey: boolean
  shiftKey: boolean
  ctrlKey: boolean
  metaKey: boolean
}): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "t"
  )
}

/**
 * Which way a key press asks to move the focused tab, if it does: Alt+Shift+←/→
 * on every platform, plus the Ctrl+Shift+PageUp/PageDown that browsers and
 * editors use to move tabs (W3C leaves reordering to the application).
 */
export function reorderDirection(event: {
  key: string
  altKey: boolean
  shiftKey: boolean
  ctrlKey: boolean
  metaKey: boolean
}): -1 | 1 | null {
  if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey) {
    if (event.key === "ArrowLeft") return -1
    if (event.key === "ArrowRight") return 1
  }
  if (event.ctrlKey && event.shiftKey && !event.altKey) {
    if (event.key === "PageUp") return -1
    if (event.key === "PageDown") return 1
  }
  return null
}

/**
 * The tabs the strip has to show before ordering: the session scope's panels
 * (the one in front included, even before the workbench records it), the
 * conversation's open artifacts that still exist, and — when `pageTabIds` is
 * given — its page tabs, which then stand in for the `browser` panel. Shared
 * with the New Tab page, which needs the strip as drawn to put a tool in its
 * own place.
 */
export function presentDockTabs({
  activatedPanelIds,
  activePanelId,
  openArtifactIds,
  artifactExists,
  isKnownPanel,
  pageTabIds,
  documentTabIds,
}: {
  activatedPanelIds: readonly string[]
  activePanelId: string | null
  openArtifactIds: readonly string[]
  artifactExists: (artifactId: string) => boolean
  isKnownPanel: (panelId: string) => boolean
  pageTabIds?: readonly string[]
  documentTabIds?: readonly string[]
}): DockTabKey[] {
  const panelIds =
    activePanelId && !activatedPanelIds.includes(activePanelId)
      ? [...activatedPanelIds, activePanelId]
      : activatedPanelIds
  return [
    ...panelIds
      .filter(
        (id) =>
          isKnownPanel(id) &&
          !(pageTabIds && id === DOCK_BROWSER_PANEL_ID) &&
          id !== DOCK_DOCUMENT_PANEL_ID
      )
      .map(panelTabKey),
    ...openArtifactIds.filter(artifactExists).map(artifactTabKey),
    ...(pageTabIds ?? []).map(pageTabKey),
    ...(documentTabIds ?? []).map(documentTabKey),
  ]
}

/**
 * Whether a panel tab can be drawn: the panel is known, and the session
 * workbench resolved it on its last reconcile (when it has reconciled at all).
 * A saved tab whose condition stopped holding — Project overview after the
 * conversation lost its project roots — would otherwise open a blank panel.
 */
export function isDrawableDockPanel(
  panelId: string,
  isKnown: (panelId: string) => boolean,
  available: readonly string[] | undefined
): boolean {
  return isKnown(panelId) && (available === undefined || available.includes(panelId))
}

/** The strip for `sessionId` as it is drawn, read outside React. */
export function drawnDockTabs(sessionId: string, sessionScopeKey: string): DockTabKey[] {
  const workbench = useContextWorkbenchStore.getState()
  const layout = workbench.layouts[sessionScopeKey]
  const available = workbench.availablePanelIds[sessionScopeKey]
  const artifacts = useArtifactStore.getState()
  const tabs = useDockTabsStore.getState()
  return orderDockTabs(
    tabs.bySession[sessionId]?.order,
    presentDockTabs({
      activatedPanelIds: layout?.activatedPanelIds ?? [],
      activePanelId: layout?.activePanelId ?? null,
      openArtifactIds: selectOpenArtifactIds(artifacts, sessionId),
      artifactExists: (id) => Boolean(artifacts.artifacts[id]),
      isKnownPanel: (id) => isDrawableDockPanel(id, isKnownDockPanel, available),
      pageTabIds: selectPageTabs(tabs, sessionId).map((tab) => tab.id),
      documentTabIds: selectDockDocuments(useDockDocumentsStore.getState(), sessionId).map(
        (tab) => tab.id
      ),
    })
  )
}

/** A page tab's label: its title, else its host, else its address. */
export function pageTabLabel(tab: Pick<DockPageTab, "title" | "url">): string {
  if (tab.title) return tab.title
  try {
    return new URL(tab.url).host || tab.url
  } catch {
    return tab.url
  }
}

/** Where a page's icon would be, for addresses that have one. */
function faviconFor(url: string): { src?: string; host: string } {
  try {
    const parsed = new URL(url)
    return /^https?:$/.test(parsed.protocol)
      ? { src: `${parsed.origin}/favicon.ico`, host: parsed.hostname }
      : { host: parsed.hostname || url }
  } catch {
    return { host: url }
  }
}

/** First-party session panels, and whatever plugins have registered. */
export function isKnownDockPanel(panelId: string): boolean {
  return panelId in DOCK_SESSION_PANEL_META || contextPanelRegistry.get(panelId) !== undefined
}

export interface DockTabStripProps {
  sessionId: string | null
  /** The session surface's workbench scope — where panel tabs live. */
  sessionScopeKey: string
  /** The dock's width hint, so a panel that wants room gets it from the strip too. */
  onWidthHint: (mode: ContextPanelMode, panelId?: string) => void
  /** Whether `+` can open the New Tab page here. */
  canOpenNewTab?: boolean
  className?: string
}

interface PanelInfo {
  label: string
  icon: React.ComponentType<{ className?: string }>
  preferredMode: ContextPanelMode
}

/** A panel's label, icon and width, whether first-party or from a plugin. */
function usePanelInfo(): (panelId: string) => PanelInfo | null {
  const t = useTranslations()
  // A plugin that is switched off takes its panels away. The tabs are computed
  // from this lookup, so it has to be a new one then, or a tab would be drawn
  // for a panel that is gone.
  const revision = useSyncExternalStore(
    contextPanelRegistry.subscribe,
    contextPanelRegistry.getRevision,
    contextPanelRegistry.getRevision
  )
  return useCallback(
    (panelId: string) => {
      const meta = DOCK_SESSION_PANEL_META[panelId]
      if (meta) {
        return {
          label: resolveWorkbenchPanelLabel(t, { labelKey: meta.labelKey }, meta.labelKey),
          icon: meta.icon,
          preferredMode: meta.preferredMode ?? "narrow",
        }
      }
      const registered = contextPanelRegistry.get(panelId)
      if (!registered) return null
      return {
        label: resolveWorkbenchPanelLabel(t, registered, registered.labelKey),
        icon: registered.icon ?? PanelRightIcon,
        preferredMode: registered.preferredMode ?? "narrow",
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `revision` stands for the registry's content
    [t, revision]
  )
}

/** Whether the strip's content is wider than the strip, and on which sides. */
function useOverflow(element: HTMLElement | null, contentKey: string) {
  const [overflow, setOverflow] = useState({ start: false, end: false })
  useEffect(() => {
    if (!element) return
    let rafId: number | null = null
    const measure = () => {
      const start = element.scrollLeft > 1
      const end = element.scrollLeft + element.clientWidth < element.scrollWidth - 1
      setOverflow((previous) =>
        previous.start === start && previous.end === end ? previous : { start, end }
      )
    }
    const schedule = () => {
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        measure()
      })
    }
    measure()
    element.addEventListener("scroll", schedule, { passive: true })
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule)
    observer?.observe(element)
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId)
      element.removeEventListener("scroll", schedule)
      observer?.disconnect()
    }
  }, [element, contentKey])
  return overflow
}

export function DockTabStrip({
  sessionId,
  sessionScopeKey,
  onWidthHint,
  canOpenNewTab = true,
  className,
}: DockTabStripProps) {
  const t = useTranslations("contextWorkbench.dockTabs")
  const tArtifacts = useTranslations("artifacts")
  const tJump = useTranslations("chat.jump")
  const tDoc = useTranslations("cloudDocPreview")
  const { copy } = useCopy()
  const panelInfo = usePanelInfo()
  const layout = useContextWorkbenchStore((state) => state.layouts[sessionScopeKey])
  const availablePanelIds = useContextWorkbenchStore(
    (state) => state.availablePanelIds[sessionScopeKey]
  )
  const navigatePanel = useContextWorkbenchStore((state) => state.navigatePanel)
  const closePanelTab = useContextWorkbenchStore((state) => state.closePanelTab)
  const openArtifactIds = useOpenArtifactIds()
  const activeArtifactId = useActiveArtifactId()
  const watchedArtifactIds = useMemo(
    () =>
      activeArtifactId && !openArtifactIds.includes(activeArtifactId)
        ? [...openArtifactIds, activeArtifactId]
        : openArtifactIds,
    [openArtifactIds, activeArtifactId]
  )
  const artifacts = useArtifactTabSummaries(watchedArtifactIds)
  const setActiveArtifact = useArtifactStore((state) => state.setActiveArtifact)
  const closeArtifact = useArtifactStore((state) => state.closeArtifact)
  const setDockCollapsed = useArtifactDockLayoutStore((state) => state.setDockCollapsed)
  const storedOrder = useDockTabsStore((state) =>
    sessionId ? state.bySession[sessionId]?.order : undefined
  )
  const pageTabs = useDockTabsStore((state) =>
    sessionId ? (state.bySession[sessionId]?.pages ?? EMPTY_PAGES) : EMPTY_PAGES
  )
  const activePageTabId = useDockTabsStore((state) =>
    sessionId ? (state.bySession[sessionId]?.activePageTabId ?? null) : null
  )
  const moveTab = useDockTabsStore((state) => state.moveTab)
  const rememberClosedTab = useDockTabsStore((state) => state.rememberClosedTab)
  const closedTabCount = useDockTabsStore((state) => selectClosedTabCount(state, sessionId))
  const documentTabs = useDockDocumentsStore((state) => selectDockDocuments(state, sessionId))
  const activeDocumentTabId = useDockDocumentsStore((state) =>
    sessionId ? state.bySession[sessionId]?.activeDocumentTabId : null
  )
  const addContextSelection = useChatStore((state) => state.addContextSelection)
  const activeTurnMessageIds = useChatViewportStore((state) => state.activeTurnMessageIds)
  const jumpToMessage = useChatViewportStore((state) => state.jumpToMessage)
  const [strip, setStrip] = useState<HTMLDivElement | null>(null)
  const [dragged, setDragged] = useState<DockTabKey | null>(null)
  const tabRefs = useRef(new Map<DockTabKey, HTMLButtonElement>())
  // The workbench this strip heads, for the W3C tabs association: the strip's
  // selected tab names the pane in front and is what that pane is labelled by.
  // While split is active, the workbench switches its panes from `tabpanel` to
  // two `region`s, so this strip degrades from `tablist`/`tab` to a `group` of
  // toggle buttons matching the workbench's own internal strip.
  const workbenchContext = useOptionalContextWorkbench()
  const tabAssociation = workbenchContext?.tabAssociation ?? null
  const isSessionSurface = workbenchContext?.scopeKey === sessionScopeKey
  const splitActive = tabAssociation?.splitActive === true
  const secondaryPanelId =
    splitActive && isSessionSurface ? (tabAssociation?.secondaryPanelId ?? null) : null
  // A close that has to wait for a live document page to agree (it may be
  // showing an unsaved-changes prompt). The strip leaves the tab in front until
  // the page is really gone, then finishes the close as if it were immediate.
  const pendingCloseRef = useRef<PendingClose | null>(null)
  // Reopening from a tab's menu waits for the menu to close: while it is open
  // the rest of the page is hidden from assistive tech and cannot take focus,
  // and closing it would hand focus back to what had it before it opened.
  const reopenAfterMenuRef = useRef(false)

  const activatedPanelIds = layout?.activatedPanelIds ?? EMPTY_IDS
  const activePanelId = layout?.activePanelId ?? null
  const pendingPanelIds = layout?.pendingPanelIds ?? EMPTY_IDS

  const keys = useMemo(
    () =>
      orderDockTabs(
        storedOrder,
        presentDockTabs({
          activatedPanelIds,
          activePanelId,
          openArtifactIds,
          artifactExists: (id) => Boolean(artifacts[id]),
          isKnownPanel: (id) =>
            isDrawableDockPanel(id, (panelId) => panelInfo(panelId) !== null, availablePanelIds),
          pageTabIds: pageTabs.map((tab) => tab.id),
          documentTabIds: documentTabs.map((tab) => tab.id),
        })
      ),
    [
      activatedPanelIds,
      activePanelId,
      artifacts,
      availablePanelIds,
      openArtifactIds,
      pageTabs,
      documentTabs,
      panelInfo,
      storedOrder,
    ]
  )

  const activeKey: DockTabKey | null =
    activeArtifactId && artifacts[activeArtifactId]
      ? artifactTabKey(activeArtifactId)
      : activePanelId === DOCK_DOCUMENT_PANEL_ID
        ? activeDocumentTabId && keys.includes(documentTabKey(activeDocumentTabId))
          ? documentTabKey(activeDocumentTabId)
          : null
        : activePanelId === DOCK_BROWSER_PANEL_ID
          ? activePageTabId && keys.includes(pageTabKey(activePageTabId))
            ? pageTabKey(activePageTabId)
            : null
          : activePanelId && keys.includes(panelTabKey(activePanelId))
            ? panelTabKey(activePanelId)
            : null

  const overflow = useOverflow(strip, keys.join("\u0000"))

  useEffect(() => {
    if (activeKey) tabRefs.current.get(activeKey)?.scrollIntoView?.({ inline: "nearest" })
  }, [activeKey])

  useEffect(() => {
    if (keys.length === 0) return
    void recordRightPanelEntryExposure({
      surface: "chat-dock",
      entry: "tab-strip",
      panelCategory: classifyRightPanelCategory(activePanelId),
      layout: resolveRightPanelLayout(layout?.mode, "desktop"),
    })
  }, [activePanelId, keys.length, layout?.mode])

  const activatePanel = (panelId: string) => {
    // Park the artifact rather than closing it: its tab stays on the strip.
    if (activeArtifactId) setActiveArtifact(null, sessionId)
    const mode = panelInfo(panelId)?.preferredMode ?? "narrow"
    navigatePanel(sessionScopeKey, panelId, mode)
    onWidthHint(mode, panelId)
  }

  const activate = (key: DockTabKey) => {
    // Re-selecting the tab in front is inert, as it is on the workbench's own
    // tabs: it used to re-navigate, which rewrote the mode to the panel's
    // preferred width — dropping Wide to Narrow, or the dock out of Focus.
    if (key === activeKey) return
    const tab = parseDockTabKey(key)
    if (tab.kind === "artifact") setActiveArtifact(tab.artifactId, sessionId)
    else if (tab.kind === "doc") {
      if (!sessionId) return
      activateDockDocument(sessionId, tab.docTabId)
      onWidthHint("wide", DOCK_DOCUMENT_PANEL_ID)
    } else if (tab.kind === "page") {
      if (!sessionId) return
      activateDockPageTab(sessionId, tab.tabId)
      onWidthHint("wide", DOCK_BROWSER_PANEL_ID)
    } else activatePanel(tab.panelId)
  }

  // Honour a focus request once this strip is the one on screen: activating a
  // tab can swap the dock's surface, and only the strip of the surface that
  // ends up visible may take focus (see `lib/artifacts/dock-tab-focus.ts`).
  useLayoutEffect(() => {
    takeDockTabFocus(sessionScopeKey, (key) => tabRefs.current.get(key as DockTabKey))
  })

  /**
   * What follows a tab leaving the strip: the dock folds away with the last
   * one, else the selection moves on. `previousActive` is the tab that was in
   * front when the close was asked for — a deferred close brings its own tab
   * forward to show the page's prompt, and must hand back to that one.
   */
  const settleClose = (
    { key, index, previousActive, focusInStrip }: PendingClose,
    remaining: readonly DockTabKey[]
  ) => {
    // Nothing left open in this task: the dock has nothing to show.
    if (remaining.length === 0) {
      setDockCollapsed(true)
      if (focusInStrip) returnFocusFromDock()
      return
    }
    // The browser convention: the tab to the right takes over, else the left.
    const next =
      previousActive && previousActive !== key && remaining.includes(previousActive)
        ? previousActive
        : remaining[Math.min(index, remaining.length - 1)]
    if (next && next !== activeKey) activate(next)
    if (focusInStrip && next) requestDockTabFocus(sessionScopeKey, next)
  }

  /**
   * What bringing `key` back will need, read before it closes. The New Tab page
   * is not remembered: reopening it is what `+` does.
   */
  const closedTabFor = (key: DockTabKey, index: number): ClosedDockTab | null => {
    const tab = parseDockTabKey(key)
    if (tab.kind === "artifact") {
      return {
        kind: "artifact",
        artifactId: tab.artifactId,
        title: artifacts[tab.artifactId]?.title ?? "",
        index,
      }
    }
    if (tab.kind === "page") {
      const page = pageTabs.find((entry) => entry.id === tab.tabId)
      // An empty address is an unfilled New Tab: nothing to bring back.
      return page?.url
        ? { kind: "page", url: page.url, title: page.title, engine: page.engine, index }
        : null
    }
    if (tab.kind === "doc") {
      const doc = documentTabs.find((entry) => entry.id === tab.docTabId)
      return doc ? { kind: "doc", document: { ...doc }, index } : null
    }
    return tab.panelId === NEW_TAB_PANEL_ID ? null : { kind: "panel", panelId: tab.panelId, index }
  }

  const remember = (closed: ClosedDockTab | null) => {
    if (closed && sessionId) rememberClosedTab(sessionId, closed)
  }

  const close = (key: DockTabKey) => {
    const index = keys.indexOf(key)
    const pending: PendingClose = {
      key,
      index,
      previousActive: activeKey,
      // Closing removes the element that has focus, which dropped it to <body>.
      // When the close came from the strip (Delete, the tab's X, middle-click),
      // focus follows the tab that is selected afterwards.
      focusInStrip: Boolean(strip?.contains(document.activeElement)),
      closed: closedTabFor(key, index),
    }
    const tab = parseDockTabKey(key)
    if (tab.kind === "artifact") closeArtifact(tab.artifactId, sessionId)
    else if (tab.kind === "doc") {
      if (sessionId) {
        const closed = closeDockDocument(sessionId, tab.docTabId)
        if (closed !== true) {
          // The live page may be asking about unsaved changes, in front so it
          // can be seen. Moving the selection on — or folding the dock away
          // with the last tab — would hide the prompt behind another tab.
          pendingCloseRef.current = pending
          void closed.then((removed) => {
            if (!removed && pendingCloseRef.current?.key === key) pendingCloseRef.current = null
          })
          return
        }
      }
    } else if (tab.kind === "page") {
      if (sessionId) closeDockPageTab(sessionId, tab.tabId)
    } else closePanelTab(sessionScopeKey, tab.panelId)
    remember(pending.closed)
    settleClose(
      pending,
      keys.filter((candidate) => candidate !== key)
    )
  }

  // A deferred close settles on the render where its tab is gone from the strip.
  useEffect(() => {
    const pending = pendingCloseRef.current
    if (!pending || keys.includes(pending.key)) return
    pendingCloseRef.current = null
    // Remembered only now: a close the page talked the user out of never
    // happened, and is not something to reopen.
    remember(pending.closed)
    settleClose(pending, keys)
    // Keyed on the strip's tabs alone: the rest is read fresh from this render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys])

  /**
   * Bring a closed tab back through its kind's owner, as a fresh tab: a page on
   * its saved address and engine, a document from its descriptor. `null` when
   * it can no longer be shown here — the artifact is gone, the conversation can
   * no longer draw the panel, the document's provider is gone.
   */
  const restoreClosedTab = (closed: ClosedDockTab): DockTabKey | null => {
    if (!sessionId) return null
    switch (closed.kind) {
      case "panel": {
        const drawable = isDrawableDockPanel(
          closed.panelId,
          (panelId) => panelInfo(panelId) !== null,
          availablePanelIds
        )
        if (!drawable) return null
        activatePanel(closed.panelId)
        return panelTabKey(closed.panelId)
      }
      case "artifact": {
        if (!useArtifactStore.getState().artifacts[closed.artifactId]) return null
        setActiveArtifact(closed.artifactId, sessionId)
        return artifactTabKey(closed.artifactId)
      }
      case "page": {
        const tabId = newPageTabId()
        useDockTabsStore
          .getState()
          .addPageTab(
            sessionId,
            { id: tabId, url: closed.url, title: closed.title, engine: closed.engine },
            { activate: true }
          )
        activateDockPageTab(sessionId, tabId)
        onWidthHint("wide", DOCK_BROWSER_PANEL_ID)
        return pageTabKey(tabId)
      }
      case "doc": {
        const { document: doc } = closed
        if (isPluginDocsProviderId(doc.providerId) && !getDocsProvider(doc.providerId)) return null
        const docTabId = openDockDocument({
          sessionId,
          target: {
            providerId: doc.providerId,
            resourceKind: doc.resourceKind,
            resourceId: doc.resourceId,
            url: doc.url,
            title: doc.title,
            ...(doc.sourceType ? { sourceType: doc.sourceType } : {}),
          },
          entry: "reopen",
          view: doc.view,
          ...(doc.snapshotRef ? { snapshot: { ...doc.snapshotRef } } : {}),
          ...(doc.remoteDocument ? { remoteDocument: doc.remoteDocument } : {}),
        })
        if (!docTabId) return null
        onWidthHint("wide", DOCK_DOCUMENT_PANEL_ID)
        return documentTabKey(docTabId)
      }
    }
  }

  const closedTabName = (closed: ClosedDockTab): string | null => {
    switch (closed.kind) {
      case "panel":
        return panelInfo(closed.panelId)?.label ?? null
      case "artifact":
        return closed.title || null
      case "page":
        return pageTabLabel(closed) || null
      case "doc":
        return closed.document.title || null
    }
  }

  /**
   * Reopen the tab closed last, where it was on the strip, in front. One that
   * can no longer be shown is reported and dropped; the one beneath it is not
   * reopened in its place — that would be a tab the user did not ask for.
   */
  const reopenClosedTab = (): boolean => {
    if (!sessionId) return false
    const closed = useDockTabsStore.getState().takeClosedTab(sessionId)
    if (!closed) return false
    const before = drawnDockTabs(sessionId, sessionScopeKey)
    const key = restoreClosedTab(closed)
    if (!key) {
      const name = closedTabName(closed)
      toast.error(name ? t("reopenUnavailable", { name }) : t("reopenUnavailableUnnamed"))
      return false
    }
    // Back where it was — unless it had been opened again since, in which case
    // it stays where the user has it and only comes to the front.
    const drawn = drawnDockTabs(sessionId, sessionScopeKey)
    if (!before.includes(key) && drawn.includes(key)) {
      moveTab(sessionId, drawn, key, Math.min(closed.index, drawn.length - 1))
    }
    // Asked for from the strip (its menu or its chord), so focus follows the tab.
    requestDockTabFocus(sessionScopeKey, key)
    const reopenedCategory =
      closed.kind === "panel"
        ? classifyRightPanelCategory(closed.panelId)
        : closed.kind === "artifact"
          ? "artifact"
          : closed.kind === "page"
            ? "browser"
            : "document"
    void recordRightPanelContinuity({
      continuityKind: "explicit-reopen",
      surface: "chat-dock",
      panelCategory: reopenedCategory,
      drawerVisible: true,
      warmth: closed.kind === "panel" ? "warm" : "cold",
      layout: resolveRightPanelLayout(layout?.mode, "desktop"),
    })
    return true
  }

  /** Move a tab one place along the strip — the keyboard and menu twin of a drag. */
  const moveBy = (key: DockTabKey, delta: -1 | 1) => {
    const index = keys.indexOf(key)
    const target = index + delta
    if (!sessionId || index === -1 || target < 0 || target >= keys.length) return
    moveTab(sessionId, keys, key, target)
    // The moved element changes place in the DOM, which can drop its focus.
    if (strip?.contains(document.activeElement)) requestDockTabFocus(sessionScopeKey, key)
  }

  const goToSource = (messageId: string) => {
    if (!jumpToMessage) return
    if (!jumpToMessage(messageId, undefined, { align: "center" })) toast.error(tJump("notFound"))
  }

  const focusTab = (key: DockTabKey | undefined) => {
    if (!key) return
    // Requested rather than focused here: crossing between a panel tab and an
    // artifact tab swaps the surface, and this strip is then the hidden copy.
    requestDockTabFocus(sessionScopeKey, key)
    activate(key)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isReopenClosedTabShortcut(event)) {
      event.preventDefault()
      reopenClosedTab()
      return
    }
    const focused = keys.find((key) => tabRefs.current.get(key) === document.activeElement)
    if (!focused) return
    const index = keys.indexOf(focused)
    const move = reorderDirection(event)
    if (move !== null) {
      event.preventDefault()
      moveBy(focused, move)
      return
    }
    if (event.key === "ArrowRight") focusTab(keys[(index + 1) % keys.length])
    else if (event.key === "ArrowLeft") focusTab(keys[(index - 1 + keys.length) % keys.length])
    else if (event.key === "Home") focusTab(keys[0])
    else if (event.key === "End") focusTab(keys.at(-1))
    else if (event.key === "Delete") close(focused)
    else return
    event.preventDefault()
  }

  const describe = (key: DockTabKey) => {
    const tab = parseDockTabKey(key)
    if (tab.kind === "doc") {
      const doc = documentTabs.find((entry) => entry.id === tab.docTabId)!
      const brand =
        doc.providerId === "google"
          ? "docs.google.com"
          : doc.providerId === "lark"
            ? "feishu.cn"
            : ""
      return {
        label: doc.title || pageTabLabel(doc) || tDoc("title"),
        icon: brand ? (
          <SourceFavicon host={brand} />
        ) : (
          <FileTextIcon className="size-3.5 shrink-0" />
        ),
        artifact: null,
        page: null,
      }
    }
    if (tab.kind === "artifact") {
      const artifact = artifacts[tab.artifactId]
      return {
        label: artifact.title,
        icon: (
          <span className="shrink-0 text-muted-foreground">
            {getArtifactTypeIcon(artifact.type)}
          </span>
        ),
        artifact,
        page: null,
      }
    }
    if (tab.kind === "page") {
      const page = pageTabs.find((entry) => entry.id === tab.tabId)!
      const favicon = faviconFor(page.url)
      return {
        label: pageTabLabel(page),
        icon: favicon.host ? (
          <SourceFavicon key={page.url} src={favicon.src} host={favicon.host} />
        ) : (
          <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />
        ),
        artifact: null,
        page,
      }
    }
    const info = panelInfo(tab.panelId)!
    const Icon = info.icon
    return {
      label: info.label,
      icon: <Icon className="size-3.5 shrink-0 text-muted-foreground" />,
      artifact: null,
      page: null,
    }
  }

  return (
    <div className={cn("flex min-w-0 flex-1 items-center gap-0.5", className)}>
      <div className="relative flex min-w-0 flex-1">
        <div
          ref={setStrip}
          role={splitActive ? "group" : "tablist"}
          aria-label={t("label")}
          data-testid="dock-tab-strip"
          onKeyDown={handleKeyDown}
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {keys.map((key, index) => {
            const { label, icon, artifact, page } = describe(key)
            const active = key === activeKey
            const tab = parseDockTabKey(key)
            const documentTab =
              tab.kind === "doc" ? documentTabs.find((doc) => doc.id === tab.docTabId) : null
            const pending = tab.kind === "panel" && pendingPanelIds.includes(tab.panelId)
            const sourceInView =
              artifact !== null && !active && activeTurnMessageIds.includes(artifact.messageId)
            const isSecondary =
              splitActive &&
              secondaryPanelId !== null &&
              (tab.kind === "panel"
                ? tab.panelId === secondaryPanelId
                : tab.kind === "page"
                  ? secondaryPanelId === DOCK_BROWSER_PANEL_ID && tab.tabId === activePageTabId
                  : tab.kind === "doc"
                    ? secondaryPanelId === DOCK_DOCUMENT_PANEL_ID &&
                      tab.docTabId === activeDocumentTabId
                    : false)
            const ariaControls =
              !splitActive && tabAssociation
                ? active
                  ? (tabAssociation.panelId ?? undefined)
                  : !isSessionSurface
                    ? undefined
                    : tab.kind === "panel"
                      ? (tabAssociation.panelIdFor(tab.panelId) ?? undefined)
                      : tab.kind === "page"
                        ? (tabAssociation.panelIdFor(DOCK_BROWSER_PANEL_ID) ?? undefined)
                        : tab.kind === "doc"
                          ? (tabAssociation.panelIdFor(DOCK_DOCUMENT_PANEL_ID) ?? undefined)
                          : undefined
                : undefined
            return (
              <ContextMenu key={key}>
                <ContextMenuTrigger asChild>
                  <div
                    draggable
                    data-testid={`dock-tab-${key}`}
                    data-active={active || undefined}
                    data-split-secondary={isSecondary || undefined}
                    data-source-in-view={sourceInView || undefined}
                    onDragStart={(event) => {
                      setDragged(key)
                      event.dataTransfer.effectAllowed = "move"
                    }}
                    onDragEnd={() => setDragged(null)}
                    onDragOver={(event) => {
                      // Required, or the browser refuses the drop.
                      if (dragged && dragged !== key) event.preventDefault()
                    }}
                    onDrop={(event) => {
                      event.preventDefault()
                      if (dragged && dragged !== key && sessionId) {
                        moveTab(sessionId, keys, dragged, index)
                      }
                      setDragged(null)
                    }}
                    className={cn(
                      "group relative flex h-7 min-w-24 max-w-44 flex-1 basis-36 items-center rounded-md",
                      !active && "hover:bg-accent/50",
                      // The conversation is scrolled to the turn this artifact
                      // came out of — a ring, since "selected" spends the fill.
                      sourceInView && "ring-1 ring-primary/40 ring-inset",
                      dragged === key && "opacity-50"
                    )}
                  >
                    <MotionSelectionIndicator
                      groupId={`dock-tabs-${sessionId ?? "none"}`}
                      active={active}
                      className="absolute inset-0 rounded-md bg-secondary"
                    />
                    <button
                      ref={(element) => {
                        if (element) tabRefs.current.set(key, element)
                        else tabRefs.current.delete(key)
                      }}
                      type="button"
                      role={splitActive ? undefined : "tab"}
                      id={
                        !splitActive && active && tabAssociation
                          ? tabAssociation.selectedTabId
                          : undefined
                      }
                      aria-selected={splitActive ? undefined : active}
                      aria-pressed={splitActive ? active || isSecondary : undefined}
                      aria-controls={ariaControls}
                      aria-keyshortcuts={TAB_ARIA_KEYSHORTCUTS}
                      tabIndex={splitActive || active || (!activeKey && index === 0) ? 0 : -1}
                      className="relative flex h-full min-w-0 flex-1 items-center gap-1.5 pl-2 text-xs outline-offset-[-2px]"
                      title={
                        artifact && jumpToMessage
                          ? tArtifacts("dock.tabHint", { title: artifact.title })
                          : page
                            ? page.url
                            : label
                      }
                      onClick={() => activate(key)}
                      onDoubleClick={() => {
                        if (artifact) goToSource(artifact.messageId)
                      }}
                      // Browser convention: middle-click closes the tab.
                      onAuxClick={(event) => {
                        if (event.button === 1) close(key)
                      }}
                    >
                      {icon}
                      <span className="min-w-0 truncate">{label}</span>
                      {page?.engine === "embedded" ? (
                        <FeatherIcon
                          className="size-3 shrink-0 text-muted-foreground"
                          aria-label={t("lightweightBadge")}
                          data-testid={`dock-tab-lightweight-${key}`}
                        />
                      ) : null}
                      {pending ? (
                        <span
                          className="size-1.5 shrink-0 rounded-full bg-primary"
                          data-testid={`dock-tab-pending-${key}`}
                        />
                      ) : null}
                    </button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      tabIndex={-1}
                      aria-label={t("close", { name: label })}
                      className={cn(
                        "relative mr-0.5 size-5 shrink-0 opacity-0 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100",
                        active && "opacity-100"
                      )}
                      onClick={() => close(key)}
                    >
                      <XIcon className="size-3" />
                    </Button>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent
                  onCloseAutoFocus={(event) => {
                    if (!reopenAfterMenuRef.current) return
                    reopenAfterMenuRef.current = false
                    if (reopenClosedTab()) event.preventDefault()
                  }}
                >
                  {documentTab ? (
                    <>
                      <ContextMenuItem
                        disabled={!documentTab.url}
                        onSelect={() =>
                          void openExternal(documentTab.url).catch(() =>
                            toast.error(tDoc("live.reasons.browser-error"))
                          )
                        }
                      >
                        <ExternalLinkIcon className="size-4" />
                        {tDoc("openSystem")}
                      </ContextMenuItem>
                      <ContextMenuItem
                        disabled={!documentTab.url}
                        onSelect={() =>
                          void copy(documentTab.url).then((copied) => {
                            if (!copied) toast.error(tDoc("copyFailed"))
                          })
                        }
                      >
                        {tDoc("copyLink")}
                      </ContextMenuItem>
                      {!documentTab.url ? (
                        <ContextMenuItem disabled>
                          {tDoc("live.reasons.unknown-link")}
                        </ContextMenuItem>
                      ) : null}
                    </>
                  ) : null}
                  {artifact ? (
                    <>
                      <ContextMenuItem
                        onSelect={() => {
                          const full = useArtifactStore.getState().artifacts[artifact.id]
                          if (full) addContextSelection(wholeArtifactSelection(full))
                        }}
                      >
                        <MessageSquarePlusIcon className="size-4" />
                        {tArtifacts("dock.referenceInChat")}
                      </ContextMenuItem>
                      <ContextMenuItem
                        disabled={!jumpToMessage}
                        onSelect={() => goToSource(artifact.messageId)}
                      >
                        <CornerUpLeftIcon className="size-4" />
                        {tArtifacts("dock.goToSource")}
                      </ContextMenuItem>
                    </>
                  ) : null}
                  {page && sessionId ? (
                    <>
                      {page.engine === "embedded" ? (
                        isLocalChromiumInstalled() ? (
                          <ContextMenuItem
                            onSelect={() => setDockPageEngine(sessionId, page.id, "auto")}
                          >
                            <GlobeIcon className="size-4" />
                            {t("openInChromium")}
                          </ContextMenuItem>
                        ) : null
                      ) : (
                        <ContextMenuItem
                          onSelect={() => setDockPageEngine(sessionId, page.id, "embedded")}
                        >
                          <FeatherIcon className="size-4" />
                          {t("openInLightweight")}
                        </ContextMenuItem>
                      )}
                      <ContextMenuItem
                        disabled={!/^https?:/i.test(page.url)}
                        onSelect={() => void openExternal(page.url)}
                      >
                        <ExternalLinkIcon className="size-4" />
                        {t("openInDefaultBrowser")}
                      </ContextMenuItem>
                    </>
                  ) : null}
                  <ContextMenuItem disabled={index === 0} onSelect={() => moveBy(key, -1)}>
                    <ArrowLeftIcon className="size-4" />
                    {t("moveLeft")}
                    <ContextMenuShortcut>{formatKeybinding("alt+shift+←")}</ContextMenuShortcut>
                  </ContextMenuItem>
                  <ContextMenuItem
                    disabled={index === keys.length - 1}
                    onSelect={() => moveBy(key, 1)}
                  >
                    <ArrowRightIcon className="size-4" />
                    {t("moveRight")}
                    <ContextMenuShortcut>{formatKeybinding("alt+shift+→")}</ContextMenuShortcut>
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    disabled={closedTabCount === 0}
                    onSelect={() => {
                      reopenAfterMenuRef.current = true
                    }}
                  >
                    <RotateCcwIcon className="size-4" />
                    {t("reopenClosed")}
                    <ContextMenuShortcut>{formatKeybinding("ctrl+shift+t")}</ContextMenuShortcut>
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => close(key)}>
                    <XIcon className="size-4" />
                    {tArtifacts("dock.closeTabMenuItem")}
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            )
          })}
        </div>
        {/* Fade the clipped edge so a scrolled strip reads as "more this way". */}
        {overflow.start ? (
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 left-0 w-6 bg-linear-to-r from-background to-transparent"
          />
        ) : null}
        {overflow.end ? (
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-linear-to-l from-background to-transparent"
          />
        ) : null}
      </div>
      {overflow.start || overflow.end ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="shrink-0"
              aria-label={t("allTabs")}
              data-testid="dock-tab-all"
            >
              <ChevronDownIcon className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-80 w-60 overflow-y-auto">
            {keys.map((key) => {
              const { label, icon } = describe(key)
              return (
                <DropdownMenuItem
                  key={key}
                  onSelect={() => activate(key)}
                  className={cn(key === activeKey && "bg-accent/60")}
                >
                  {icon}
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                </DropdownMenuItem>
              )
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {canOpenNewTab ? (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="shrink-0"
          aria-label={t("newTab")}
          title={t("newTab")}
          data-testid="dock-tab-new"
          onClick={() => openDockNewTab(sessionId, sessionScopeKey)}
        >
          <PlusIcon className="size-4" />
        </Button>
      ) : null}
    </div>
  )
}
