"use client"

/**
 * The narrow dock's browser (ADR-0214): the phone Sheet's — or any window
 * below the desktop breakpoint's — view onto the SAME page tabs the desktop
 * strip shows.
 *
 * It used to be a pane of its own: the address it showed lived in its React
 * state and in the dock layout's one global request, which a task switch
 * cleared and a remount forgot. Coming back to a task, or narrowing the window
 * on a task that had pages open, showed a blank browser while the task's pages
 * were still listed in `dockTabsStore`. Reading that store instead makes the
 * narrow browser a projection: it shows the task's page tab in front (its last
 * one when none is), bound to the tab exactly as the desktop panel binds it —
 * the same Chromium page, the same remembered address and engine — so a task
 * picks up where it was left at either width.
 *
 * With no page tab yet it shows the New Tab page, as the desktop panel does: an
 * address opens a page tab, which this view then shows.
 */

import { useCallback, useEffect } from "react"

import { BrowserPreviewPane } from "@/components/browser/browser-preview-pane"
import { dockSessionScopeKey, openDockPage, setDockPageEngine } from "@/lib/artifacts/dock-pages"
import { chatPageOwner } from "@/lib/browser/shared-local-browser"
import {
  selectActivePageTab,
  selectPageTabs,
  useDockTabsStore,
  type DockPageEngine,
} from "@/stores/artifact/dock-tabs-store"
import { useSessionMessages } from "@/stores/chat"
import { useContextWorkbenchStore } from "@/stores/context-workbench/context-workbench-store"

import { DockNewTabPage } from "./dock-new-tab-page"
import { DOCK_SESSION_PANEL_META } from "./dock-panel-meta"

export interface NarrowDockBrowserProps {
  sessionId: string | null
  /** Whether the panel is on screen; only then does it settle which tab is in front. */
  active: boolean
}

export function NarrowDockBrowser({ sessionId, active }: NarrowDockBrowserProps) {
  const activeTab = useDockTabsStore((state) => selectActivePageTab(state, sessionId))
  const lastTab = useDockTabsStore((state) => selectPageTabs(state, sessionId).at(-1) ?? null)
  const tab = activeTab ?? lastTab
  const tabId = tab?.id ?? null

  // Shown, so it is the tab in front: the strip highlights it once the window
  // widens, and the agent's first page fills it (`setFocusPageTagResolver`).
  useEffect(() => {
    if (active && sessionId && !activeTab && lastTab) {
      useDockTabsStore.getState().setActivePageTab(sessionId, lastTab.id)
    }
  }, [active, activeTab, lastTab, sessionId])

  const onEngineChange = useCallback(
    (engine: DockPageEngine) => {
      if (sessionId && tabId) setDockPageEngine(sessionId, tabId, engine)
    },
    [sessionId, tabId]
  )
  const onNavigated = useCallback(
    (url: string) => {
      if (sessionId && tabId) useDockTabsStore.getState().updatePageTab(sessionId, tabId, { url })
    },
    [sessionId, tabId]
  )

  if (!sessionId) return null
  if (!tab) return <NarrowDockStartPage sessionId={sessionId} />
  return (
    <BrowserPreviewPane
      key={tab.id}
      sessionId={sessionId}
      initialUrl={tab.url}
      dockPage={{
        owner: chatPageOwner(sessionId),
        tabId: tab.id,
        engine: tab.engine,
        onEngineChange,
        onNavigated,
      }}
    />
  )
}

/** The New Tab page, standing in for a browser with no page tab yet. */
function NarrowDockStartPage({ sessionId }: { sessionId: string }) {
  const messages = useSessionMessages(sessionId)
  const openPage = useCallback((url: string) => void openDockPage(sessionId, url), [sessionId])
  const openPanel = useCallback(
    (panelId: string) => {
      const mode = DOCK_SESSION_PANEL_META[panelId]?.preferredMode ?? "narrow"
      useContextWorkbenchStore
        .getState()
        .navigatePanel(dockSessionScopeKey(sessionId), panelId, mode)
    },
    [sessionId]
  )
  return (
    <DockNewTabPage
      sessionId={sessionId}
      messages={messages}
      onOpenPanel={openPanel}
      onOpenPage={openPage}
    />
  )
}
