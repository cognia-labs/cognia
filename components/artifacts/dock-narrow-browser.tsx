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

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { GlobeIcon, PlusIcon, XIcon } from "lucide-react"

import { BrowserPreviewPane } from "@/components/browser/browser-preview-pane"
import { Button } from "@/components/ui/button"
import {
  activateDockPageTab,
  closeDockPageTab,
  dockSessionScopeKey,
  openDockPage,
  setDockPageEngine,
} from "@/lib/artifacts/dock-pages"
import { chatPageOwner } from "@/lib/browser/shared-local-browser"
import { cn } from "@/lib/utils"
import {
  selectActivePageTab,
  selectPageTabs,
  useDockTabsStore,
  type DockPageEngine,
  type DockPageTab,
} from "@/stores/artifact/dock-tabs-store"
import { useSessionMessages } from "@/stores/chat"
import { useContextWorkbenchStore } from "@/stores/context-workbench/context-workbench-store"

import { DockNewTabPage } from "./dock-new-tab-page"
import { DOCK_SESSION_PANEL_META } from "./dock-panel-meta"
import { pageTabLabel } from "./dock-tab-strip"

export interface NarrowDockBrowserProps {
  sessionId: string | null
  /** Whether the panel is on screen; only then does it settle which tab is in front. */
  active: boolean
}

export function NarrowDockBrowser({ sessionId, active }: NarrowDockBrowserProps) {
  const tTabs = useTranslations("contextWorkbench.dockTabs")
  const pages = useDockTabsStore((state) => selectPageTabs(state, sessionId))
  const activeTab = useDockTabsStore((state) => selectActivePageTab(state, sessionId))
  const lastTab = pages.at(-1) ?? null
  const tab = activeTab ?? lastTab
  const tabId = tab?.id ?? null
  const [creatingNewTab, setCreatingNewTab] = useState(false)
  const [prevSessionId, setPrevSessionId] = useState(sessionId)
  if (sessionId !== prevSessionId) {
    setPrevSessionId(sessionId)
    if (creatingNewTab) setCreatingNewTab(false)
  }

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
  const handleSelectPage = useCallback(
    (id: string) => {
      if (!sessionId) return
      setCreatingNewTab(false)
      activateDockPageTab(sessionId, id)
    },
    [sessionId]
  )
  const handleClosePage = useCallback(
    (page: DockPageTab, index: number) => {
      if (!sessionId) return
      if (page.url) {
        useDockTabsStore.getState().rememberClosedTab(sessionId, {
          kind: "page",
          url: page.url,
          title: page.title,
          engine: page.engine,
          index,
        })
      }
      closeDockPageTab(sessionId, page.id)
    },
    [sessionId]
  )

  if (!sessionId) return null
  if (!tab) return <NarrowDockStartPage sessionId={sessionId} />
  return (
    <div className="flex h-full min-h-0 flex-col">
      {pages.length > 0 ? (
        <div
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-b bg-muted/30 px-2 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
          aria-label={tTabs("label")}
          data-testid="narrow-dock-page-tabs"
        >
          {pages.map((page, index) => {
            const label = pageTabLabel(page)
            const selected = !creatingNewTab && page.id === tab.id
            return (
              <div
                key={page.id}
                data-testid={`narrow-dock-page-tab-${page.id}`}
                data-active={selected || undefined}
                className={cn(
                  "flex h-7 min-w-24 max-w-44 shrink-0 items-center rounded-md border",
                  selected
                    ? "bg-background shadow-2xs"
                    : "border-transparent bg-muted/40 hover:bg-accent/50"
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  title={page.url}
                  className="flex h-full min-w-0 flex-1 items-center gap-1.5 pl-2 text-left text-xs"
                  onClick={() => handleSelectPage(page.id)}
                >
                  <GlobeIcon className="size-3 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate">{label}</span>
                </button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={tTabs("close", { name: label })}
                  className="mr-0.5 size-5 shrink-0"
                  onClick={() => handleClosePage(page, index)}
                >
                  <XIcon className="size-3" />
                </Button>
              </div>
            )
          })}
          <Button
            type="button"
            variant={creatingNewTab ? "secondary" : "ghost"}
            size="icon"
            aria-label={tTabs("newTab")}
            data-testid="narrow-dock-new-page"
            className="size-6 shrink-0"
            onClick={() => setCreatingNewTab(true)}
          >
            <PlusIcon className="size-3.5" />
          </Button>
        </div>
      ) : null}
      <div className="min-h-0 flex-1">
        {creatingNewTab ? (
          <NarrowDockStartPage
            sessionId={sessionId}
            onOpenedPage={() => setCreatingNewTab(false)}
          />
        ) : (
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
        )}
      </div>
    </div>
  )
}

/** The New Tab page, standing in for a browser with no page tab yet. */
function NarrowDockStartPage({
  sessionId,
  onOpenedPage,
}: {
  sessionId: string
  onOpenedPage?: () => void
}) {
  const messages = useSessionMessages(sessionId)
  const openPage = useCallback(
    (url: string) => {
      onOpenedPage?.()
      void openDockPage(sessionId, url)
    },
    [onOpenedPage, sessionId]
  )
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
