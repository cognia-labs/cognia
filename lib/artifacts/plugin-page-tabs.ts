/**
 * The `plugin-page-tabs` port over the dock's page tabs. Who opened a tab is
 * kept on the tab, so a plugin finds it again after a reload of the plugin or
 * the app.
 */

import { loggers } from "@cognia/logging"
import type { PluginBrowserTab } from "@cognia/plugin-contract/lib/plugin/api/browser-api"

import { getSession } from "@/lib/db/sessions"
import {
  selectPageTabs,
  useDockTabsStore,
  type DockPageTab,
} from "@/stores/artifact/dock-tabs-store"
import { useChatStore } from "@/stores/chat"
import type { PluginPageTabsPort, PluginTabRequest } from "@/types/modules/ports/plugin-page-tabs"

import { activateDockPageTab, closeDockPageTab, openDockPage, pageSite } from "./dock-pages"

interface OwnTab {
  sessionId: string
  page: DockPageTab
  tab: PluginBrowserTab
}

/** The tabs that `pluginId` opened. `strayed` includes those that show another site now. */
function tabsOf(pluginId: string, strayed = false): OwnTab[] {
  const state = useDockTabsStore.getState()
  return Object.entries(state.bySession).flatMap(([sessionId, entry]) =>
    selectPageTabs(state, sessionId).flatMap((page) => {
      const owner = page.openedBy
      if (owner?.pluginId !== pluginId) return []
      if (!strayed && pageSite(page.url) !== pageSite(owner.url)) return []
      const tab = {
        id: page.id,
        chatSessionId: sessionId,
        url: owner.url,
        active: entry.activePageTabId === page.id,
      }
      return [{ sessionId, page, tab }]
    })
  )
}

const ownTab = (pluginId: string, tabId: string) =>
  tabsOf(pluginId).find(({ tab }) => tab.id === tabId)

/** The tabs that show `subject`: the one on screen first, then the newest. */
function tabsOfSubject(pluginId: string, subject: string): OwnTab[] {
  const tabs = tabsOf(pluginId).filter(({ page }) => page.openedBy?.subject === subject)
  return tabs
    .reverse()
    .sort((a, b) => Number(isOnScreen(b.sessionId)) - Number(isOnScreen(a.sessionId)))
}

const isOnScreen = (sessionId: string) => useChatStore.getState().activeSessionId === sessionId

export const port: PluginPageTabsPort = {
  async open(pluginId, url, { backend, chatSessionId, subject }: PluginTabRequest = {}) {
    if (!pageSite(url)) throw new Error(`"${url}" is not an http or https address`)
    if (typeof window === "undefined") return null
    const sessionId = chatSessionId ?? useChatStore.getState().activeSessionId
    if (!sessionId) return null
    if (!isOnScreen(sessionId) && !(await getSession(sessionId))) return null
    // Looked up and opened without an await in between, so that two calls at
    // once end up in one tab.
    const shown = subject
      ? tabsOfSubject(pluginId, subject).find(
          ({ tab }) => tab.chatSessionId === sessionId && tab.url === url
        )
      : undefined
    if (shown) {
      activateDockPageTab(sessionId, shown.tab.id, { reveal: isOnScreen(sessionId) })
      return { ...shown.tab, active: true }
    }
    const id = openDockPage(sessionId, url, {
      newTab: true,
      openedBy: { pluginId, url, ...(subject ? { subject } : {}) },
      ...(backend ? { backend } : {}),
      // A conversation in the background gets the tab without taking over the
      // one on screen.
      reveal: isOnScreen(sessionId),
    })
    return (id && ownTab(pluginId, id)?.tab) || null
  },
  async list(pluginId) {
    return tabsOf(pluginId).map(({ tab }) => tab)
  },
  async find(pluginId, subject) {
    return tabsOfSubject(pluginId, subject).map(({ tab }) => tab)
  },
  async show(pluginId, tabId) {
    const own = ownTab(pluginId, tabId)
    if (own) activateDockPageTab(own.sessionId, tabId, { reveal: isOnScreen(own.sessionId) })
    return own !== undefined
  },
  async close(pluginId, tabId) {
    const own = ownTab(pluginId, tabId)
    if (own) closeDockPageTab(own.sessionId, tabId)
    return own !== undefined
  },
  onClosed(pluginId, listener) {
    const read = () => new Map(tabsOf(pluginId, true).map(({ tab }) => [tab.id, tab]))
    let open = read()
    return useDockTabsStore.subscribe((state, previous) => {
      if (state.bySession === previous.bySession) return
      const before = open
      open = read()
      for (const [id, tab] of before) {
        if (open.has(id)) continue
        try {
          listener({ ...tab, active: false })
        } catch (error) {
          // The tab is closed all the same, and the others hear of it.
          loggers.plugin.warn("a plugin failed to take note of its closed tab", { pluginId, error })
        }
      }
    })
  },
}
