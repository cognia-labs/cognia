"use client"

/**
 * The chat dock's per-task memory (ADR-0214, D6 / D9): the order of the one
 * tab strip, and whether the dock was open, for each conversation.
 *
 * Deliberately not a second copy of the tabs. The strip mixes kinds that
 * already have owners, and each owner already remembers them per conversation:
 *
 * - **artifact tabs** — `artifactStore.openArtifactIdsBySession` and the
 *   active one in `activeArtifactIdBySession`;
 * - **panel tabs** (the session surface's side chat, workspace, browser, task
 *   overview, the New Tab page …) — the session scope's `activatedPanelIds`
 *   and `activePanelId` in `contextWorkbenchStore` (R6: the workbench keeps
 *   mount and lifecycle, the dock drives it through `navigatePanel` /
 *   `closePanelTab`).
 *
 * A third list of the same tabs would drift from both the first time something
 * outside the strip opened one — and almost everything does: an artifact
 * arriving, a reveal from the chat, the command palette. What none of them can
 * say is how the user arranged those tabs *across* kinds, or whether this
 * conversation had the dock open. That lives here.
 *
 * Page tabs are the exception: nothing else owns them. A page tab is an address
 * the task has open (ADR-0214, D8 / D10) — its URL, title and engine — and it
 * outlives the Chromium page behind it, which closes when the task goes to the
 * background and is opened again from the URL here when the tab is next shown.
 * Which runtime page stands behind a tab right now is not remembered: it is
 * live state of the shared browser session (`lib/browser/shared-local-browser`).
 *
 * Width stays global (`artifactDockLayoutStore.dockSize`) on purpose.
 */

import { create } from "zustand"
import { persist } from "zustand/middleware"

import {
  keepSavedState,
  persistCoalescedLocalStorage,
  restoreFields,
} from "@/stores/persist-storage"
import { pruneByLastUsed } from "@/stores/context-workbench/context-workbench-store"
import { isBrowserErrorUrl } from "@/lib/browser/protocol"
import { isSandboxPreviewBootstrapUrl } from "@/lib/security/redact-credentials"
import type { BrowserOpenUrlRequest } from "@/lib/browser/open-url-request"
import type { WorkspaceRevealRequest } from "@/stores/artifact/artifact-dock-layout-store"
import { readDockDocumentTab, type DockDocumentTab } from "@/stores/artifact/dock-documents-store"

export type DockBrowserRequest = Omit<BrowserOpenUrlRequest, "claimed" | "chatSessionId"> & {
  id: string
}
/**
 * Where the Conversation changes tab was sent last: kept across the tab's cold
 * unmount so it reopens on the same turn and file. Runtime-only.
 */
export type DockChangesDestination = Extract<WorkspaceRevealRequest, { kind: "changes" }>

/**
 * Where the Source Control tab was sent last, with the working-tree side that
 * held the named file's change. Runtime-only.
 */
export type DockGitDestination = Extract<WorkspaceRevealRequest, { kind: "git" }> & {
  focus?: { path: string; staged: boolean } | null
}

/** A tab's identity across kinds: `panel:<panelId>`, `artifact:<artifactId>` or `page:<tabId>`. */
export type DockTabKey =
  `panel:${string}` | `artifact:${string}` | `page:${string}` | `doc:${string}`

export function documentTabKey(docTabId: string): DockTabKey {
  return `doc:${docTabId}`
}

export function panelTabKey(panelId: string): DockTabKey {
  return `panel:${panelId}`
}

export function artifactTabKey(artifactId: string): DockTabKey {
  return `artifact:${artifactId}`
}

export function pageTabKey(tabId: string): DockTabKey {
  return `page:${tabId}`
}

export function parseDockTabKey(
  key: DockTabKey
):
  | { kind: "panel"; panelId: string }
  | { kind: "artifact"; artifactId: string }
  | { kind: "doc"; docTabId: string }
  | { kind: "page"; tabId: string } {
  if (key.startsWith("panel:")) return { kind: "panel", panelId: key.slice("panel:".length) }
  if (key.startsWith("page:")) return { kind: "page", tabId: key.slice("page:".length) }
  if (key.startsWith("doc:")) return { kind: "doc", docTabId: key.slice("doc:".length) }
  return { kind: "artifact", artifactId: key.slice("artifact:".length) }
}

/**
 * Which engine serves a page tab. `auto` follows the user's default (local
 * Chromium once installed); `embedded` is the lightweight preview on the
 * system webview; the rest are explicit picks from the engine switcher.
 */
export type DockPageEngine = "auto" | "local-chromium" | "embedded" | "user-chrome" | "remote"

export interface DockPageTab {
  id: string
  /** Where the tab is — what it reopens on after its page was closed. */
  url: string
  title: string
  engine: DockPageEngine
  /**
   * The plugin that opened it, with the address it opened. It is the plugin's
   * while it shows that site (`lib/artifacts/plugin-page-tabs.ts`). A tab that the
   * user closes and brings back is the user's.
   */
  openedBy?: { pluginId: string; url: string; subject?: string }
}

/**
 * A tab the user closed in one conversation, with what bringing it back needs
 * and where on the strip it was. Descriptors only: a page keeps its address,
 * title and engine, never the Chromium page that showed it (a reopened page is
 * a fresh one); a document keeps its persisted descriptor, never its viewer or
 * the body it had loaded.
 */
export type ClosedDockTab =
  | { kind: "panel"; panelId: string; index: number }
  | { kind: "artifact"; artifactId: string; title: string; index: number }
  | { kind: "page"; url: string; title: string; engine: DockPageEngine; index: number }
  | { kind: "doc"; document: DockDocumentTab; index: number }

/** How many closed tabs a conversation remembers; the oldest falls off first. */
export const CLOSED_DOCK_TABS_LIMIT = 10

const PAGE_ENGINES: readonly DockPageEngine[] = [
  "auto",
  "local-chromium",
  "embedded",
  "user-chrome",
  "remote",
]

/**
 * A closed-tab record read across a persistence boundary, or `null` when it is
 * not one. A document goes through the same whitelist the open documents do,
 * so one that could not be kept as an open tab is not kept as a closed one; a
 * page whose address would not survive storage is dropped the same way.
 */
function readClosedTab(value: unknown): ClosedDockTab | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const index =
    typeof raw.index === "number" && Number.isInteger(raw.index) && raw.index >= 0 ? raw.index : 0
  const text = (field: unknown) => (typeof field === "string" ? field : "")
  switch (raw.kind) {
    case "panel":
      return text(raw.panelId) ? { kind: "panel", panelId: text(raw.panelId), index } : null
    case "artifact":
      return text(raw.artifactId)
        ? { kind: "artifact", artifactId: text(raw.artifactId), title: text(raw.title), index }
        : null
    case "page": {
      const url = text(raw.url)
      if (!url || isBrowserErrorUrl(url) || isSandboxPreviewBootstrapUrl(url)) return null
      const engine = PAGE_ENGINES.includes(raw.engine as DockPageEngine)
        ? (raw.engine as DockPageEngine)
        : "auto"
      return { kind: "page", url, title: text(raw.title), engine, index }
    }
    case "doc": {
      // The open tabs' whitelist, so a closed document persists exactly what an
      // open one would.
      const document = readDockDocumentTab(raw.document)
      return document ? { kind: "doc", document, index } : null
    }
    default:
      return null
  }
}

function readClosedTabs(value: unknown): ClosedDockTab[] {
  if (!Array.isArray(value)) return []
  return value
    .map(readClosedTab)
    .filter((closed): closed is ClosedDockTab => closed !== null)
    .slice(-CLOSED_DOCK_TABS_LIMIT)
}

/**
 * The dock as the user left it in one conversation. `dismissed` is kept apart
 * from `open` because they mean different things on the way back: a dock the
 * user closed stays closed when an artifact is parked there (the toggle only
 * shows the unread dot), while one that was merely idle opens for the next
 * artifact that arrives — the same distinction `userDismissed` draws today.
 */
export interface RememberedDock {
  open: boolean
  dismissed: boolean
}

export interface SessionDockTabs {
  /** Arrangement the user chose; tabs it does not mention follow, in arrival order. */
  order: DockTabKey[]
  dock: RememberedDock | null
  /** The task's open addresses, in the order they were opened. */
  pages: DockPageTab[]
  /** The page tab the browser panel shows. */
  activePageTabId: string | null
  /**
   * Tabs closed from the strip, most recent last, at most
   * {@link CLOSED_DOCK_TABS_LIMIT}. Pruned with the rest of this entry.
   */
  closedTabs?: ClosedDockTab[]
  /** A narrow host delivers these in order when its conversation is shown. Runtime-only. */
  pendingBrowserRequests?: DockBrowserRequest[]
  /** A proposal arrived in this conversation and has not been seen in its dock. Runtime-only. */
  reviewAttention?: boolean
  /** The Conversation changes tab's consumed reveal, kept across its cold unmount. Runtime-only. */
  changesDestination?: DockChangesDestination | null
  /** The Source Control tab's consumed reveal, kept across its cold unmount. Runtime-only. */
  gitDestination?: DockGitDestination | null
  lastUsedAt: number
}

const EMPTY_ENTRY: Omit<SessionDockTabs, "lastUsedAt"> = {
  order: [],
  dock: null,
  pages: [],
  activePageTabId: null,
}

/** Mint a page tab id. */
export function newPageTabId(): string {
  return `pt-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`
}

/**
 * Lay `present` out in the stored order: tabs the user arranged keep their
 * places, newcomers follow in the order their owners report them, and keys
 * whose tab is gone are dropped.
 */
export function orderDockTabs(
  stored: readonly DockTabKey[] | undefined,
  present: readonly DockTabKey[]
): DockTabKey[] {
  if (!stored?.length) return [...present]
  const presentSet = new Set(present)
  const arranged = stored.filter((key) => presentSet.has(key))
  const arrangedSet = new Set(arranged)
  return [...arranged, ...present.filter((key) => !arrangedSet.has(key))]
}

interface DockTabsState {
  queueBrowserRequest: (sessionId: string, request: Omit<DockBrowserRequest, "id">) => void
  consumeBrowserRequest: (sessionId: string, id: string) => void
  setReviewAttention: (sessionId: string, unread: boolean) => void
  setChangesDestination: (sessionId: string, destination: DockChangesDestination | null) => void
  setGitDestination: (sessionId: string, destination: DockGitDestination | null) => void
  clearReviewState: () => void
  bySession: Record<string, SessionDockTabs>
  /**
   * Move `key` to `toIndex` within `currentOrder` — the strip as it is drawn,
   * so tabs the user never arranged are pinned where they appeared.
   */
  moveTab: (
    sessionId: string,
    currentOrder: readonly DockTabKey[],
    key: DockTabKey,
    toIndex: number
  ) => void
  /**
   * `to` takes `from`'s place in `currentOrder` — a tool opened from the New
   * Tab page lands where that page was, the way a link replaces a browser's
   * start page. When `to` is already on the strip it keeps its own place and
   * `from` simply leaves.
   */
  replaceTab: (
    sessionId: string,
    currentOrder: readonly DockTabKey[],
    from: DockTabKey,
    to: DockTabKey
  ) => void
  /** Record how the dock stands for this conversation. */
  rememberDock: (sessionId: string, dock: RememberedDock) => void
  /** Remember a tab the user just closed, so it can be brought back. */
  rememberClosedTab: (sessionId: string, closed: ClosedDockTab) => void
  /**
   * Take the most recently closed tab off the conversation's stack, or `null`
   * when there is none. Taken, not peeked: a tab that can no longer be shown is
   * reported and gone, rather than blocking the ones beneath it.
   */
  takeClosedTab: (sessionId: string) => ClosedDockTab | null
  /**
   * Add a page tab. `replacing` is the tab it takes the place of on the strip
   * (the New Tab page it was opened from), as `replaceTab` does.
   */
  addPageTab: (
    sessionId: string,
    tab: DockPageTab,
    options?: { activate?: boolean; replacing?: DockTabKey; currentOrder?: readonly DockTabKey[] }
  ) => void
  updatePageTab: (
    sessionId: string,
    tabId: string,
    patch: Partial<Pick<DockPageTab, "url" | "title" | "engine">>
  ) => void
  /** Close a page tab; the browser panel shows the most recently opened one left. */
  removePageTab: (sessionId: string, tabId: string) => void
  setActivePageTab: (sessionId: string, tabId: string | null) => void
}

function touch(
  bySession: Record<string, SessionDockTabs>,
  sessionId: string,
  update: (entry: SessionDockTabs) => SessionDockTabs
): Record<string, SessionDockTabs> {
  const now = Date.now()
  const current = normalizeEntry(bySession[sessionId], now)
  return pruneByLastUsed(
    { ...bySession, [sessionId]: { ...update(current), lastUsedAt: now } },
    now
  )
}

function normalizePage(tab: DockPageTab): DockPageTab {
  // Old builds could persist the error document itself. It contains no way to
  // recover the requested URL, so preserve the tab as an editable New Tab.
  return isBrowserErrorUrl(tab.url) ? { ...tab, url: "", title: "" } : tab
}

/** An entry as stored, filling what an older version of it did not have. */
function normalizeEntry(entry: Partial<SessionDockTabs> | undefined, now: number): SessionDockTabs {
  return {
    ...EMPTY_ENTRY,
    ...entry,
    pages: Array.isArray(entry?.pages) ? entry.pages.map(normalizePage) : [],
    activePageTabId: entry?.activePageTabId ?? null,
    lastUsedAt: entry?.lastUsedAt ?? now,
  }
}

function normalizeAll(
  bySession: Record<string, Partial<SessionDockTabs>> | undefined
): Record<string, SessionDockTabs> {
  const now = Date.now()
  return Object.fromEntries(
    Object.entries(bySession ?? {}).map(([sessionId, entry]) => [
      sessionId,
      {
        ...normalizeEntry(entry, now),
        closedTabs: readClosedTabs(entry?.closedTabs),
        pendingBrowserRequests: undefined,
        reviewAttention: undefined,
        changesDestination: undefined,
        gitDestination: undefined,
      },
    ])
  )
}

interface PersistedDockTabsCache {
  bySession: Record<string, SessionDockTabs>
  entryBySession: Map<
    string,
    {
      order: DockTabKey[]
      dock: RememberedDock | null
      pages: DockPageTab[]
      activePageTabId: string | null
      closedTabs: ClosedDockTab[] | undefined
      lastUsedAt: number
    }
  >
  result: Record<string, SessionDockTabs>
}

let cachedDockTabsPersist: PersistedDockTabsCache | null = null

function memoizedPersistedDockTabs(
  bySession: Record<string, SessionDockTabs>
): Record<string, SessionDockTabs> {
  if (cachedDockTabsPersist) {
    if (cachedDockTabsPersist.bySession === bySession) return cachedDockTabsPersist.result
    const keys = Object.keys(bySession)
    if (keys.length === cachedDockTabsPersist.entryBySession.size) {
      let same = true
      for (const id of keys) {
        const cur = bySession[id]
        const prev = cachedDockTabsPersist.entryBySession.get(id)
        if (
          !prev ||
          prev.order !== cur.order ||
          prev.dock !== cur.dock ||
          prev.pages !== cur.pages ||
          prev.activePageTabId !== cur.activePageTabId ||
          prev.closedTabs !== cur.closedTabs
        ) {
          same = false
          break
        }
      }
      if (same) {
        cachedDockTabsPersist.bySession = bySession
        return cachedDockTabsPersist.result
      }
    }
  }
  const entryBySession: PersistedDockTabsCache["entryBySession"] = new Map()
  const result: Record<string, SessionDockTabs> = {}
  for (const [id, entry] of Object.entries(bySession)) {
    entryBySession.set(id, {
      order: entry.order,
      dock: entry.dock,
      pages: entry.pages,
      activePageTabId: entry.activePageTabId,
      closedTabs: entry.closedTabs,
      lastUsedAt: entry.lastUsedAt,
    })
    result[id] = {
      ...entry,
      pendingBrowserRequests: undefined,
      reviewAttention: undefined,
      changesDestination: undefined,
      gitDestination: undefined,
      pages: entry.pages.map((page) =>
        isSandboxPreviewBootstrapUrl(page.url) ? { ...page, url: "", title: "" } : page
      ),
      closedTabs: readClosedTabs(entry.closedTabs),
    }
  }
  cachedDockTabsPersist = { bySession, entryBySession, result }
  return result
}

export const useDockTabsStore = create<DockTabsState>()(
  persist(
    (set, get) => ({
      bySession: {},
      queueBrowserRequest: (sessionId, request) =>
        set((state) => ({
          bySession: touch(state.bySession, sessionId, (entry) => ({
            ...entry,
            pendingBrowserRequests: [
              ...(entry.pendingBrowserRequests ?? []),
              { ...request, id: newPageTabId() },
            ],
          })),
        })),
      consumeBrowserRequest: (sessionId, id) =>
        set((state) =>
          state.bySession[sessionId]?.pendingBrowserRequests?.[0]?.id !== id
            ? state
            : {
                bySession: touch(state.bySession, sessionId, (entry) => ({
                  ...entry,
                  pendingBrowserRequests: entry.pendingBrowserRequests?.slice(1),
                })),
              }
        ),
      setReviewAttention: (sessionId, unread) =>
        set((state) =>
          Boolean(state.bySession[sessionId]?.reviewAttention) === unread
            ? state
            : {
                bySession: touch(state.bySession, sessionId, (entry) => ({
                  ...entry,
                  reviewAttention: unread,
                })),
              }
        ),
      setChangesDestination: (sessionId, destination) =>
        set((state) =>
          (state.bySession[sessionId]?.changesDestination ?? null) === destination
            ? state
            : {
                bySession: touch(state.bySession, sessionId, (entry) => ({
                  ...entry,
                  changesDestination: destination,
                })),
              }
        ),
      setGitDestination: (sessionId, destination) =>
        set((state) =>
          (state.bySession[sessionId]?.gitDestination ?? null) === destination
            ? state
            : {
                bySession: touch(state.bySession, sessionId, (entry) => ({
                  ...entry,
                  gitDestination: destination,
                })),
              }
        ),
      clearReviewState: () =>
        set((state) => {
          let changed = false
          const next: Record<string, SessionDockTabs> = {}
          for (const [id, entry] of Object.entries(state.bySession)) {
            if (
              entry.reviewAttention ||
              (entry.changesDestination ?? null) !== null ||
              (entry.gitDestination ?? null) !== null
            ) {
              changed = true
              next[id] = {
                ...entry,
                reviewAttention: false,
                changesDestination: null,
                gitDestination: null,
              }
            } else {
              next[id] = entry
            }
          }
          return changed ? { bySession: next } : state
        }),
      moveTab: (sessionId, currentOrder, key, toIndex) =>
        set((state) => {
          const from = currentOrder.indexOf(key)
          if (from === -1) return state
          const target = Math.max(0, Math.min(currentOrder.length - 1, toIndex))
          if (target === from) return state
          const order = [...currentOrder]
          order.splice(from, 1)
          order.splice(target, 0, key)
          return { bySession: touch(state.bySession, sessionId, (entry) => ({ ...entry, order })) }
        }),
      replaceTab: (sessionId, currentOrder, from, to) =>
        set((state) => {
          if (!currentOrder.includes(from)) return state
          const order = currentOrder.includes(to)
            ? currentOrder.filter((key) => key !== from)
            : currentOrder.map((key) => (key === from ? to : key))
          return { bySession: touch(state.bySession, sessionId, (entry) => ({ ...entry, order })) }
        }),
      rememberDock: (sessionId, dock) =>
        set((state) => {
          const current = state.bySession[sessionId]?.dock
          if (current && current.open === dock.open && current.dismissed === dock.dismissed) {
            return state
          }
          return {
            bySession: touch(state.bySession, sessionId, (entry) => ({ ...entry, dock })),
          }
        }),
      rememberClosedTab: (sessionId, closed) =>
        set((state) => ({
          bySession: touch(state.bySession, sessionId, (entry) => ({
            ...entry,
            closedTabs: [...(entry.closedTabs ?? []), closed].slice(-CLOSED_DOCK_TABS_LIMIT),
          })),
        })),
      takeClosedTab: (sessionId) => {
        const closed = get().bySession[sessionId]?.closedTabs?.at(-1) ?? null
        if (!closed) return null
        set((state) => ({
          bySession: touch(state.bySession, sessionId, (entry) => ({
            ...entry,
            closedTabs: (entry.closedTabs ?? []).slice(0, -1),
          })),
        }))
        return closed
      },
      addPageTab: (sessionId, tab, options = {}) =>
        set((state) => ({
          bySession: touch(state.bySession, sessionId, (entry) => {
            const key = pageTabKey(tab.id)
            const order =
              options.replacing && options.currentOrder?.includes(options.replacing)
                ? options.currentOrder.map((existing) =>
                    existing === options.replacing ? key : existing
                  )
                : entry.order
            return {
              ...entry,
              order,
              pages: [...entry.pages.filter((page) => page.id !== tab.id), normalizePage(tab)],
              activePageTabId: options.activate ? tab.id : (entry.activePageTabId ?? tab.id),
            }
          }),
        })),
      updatePageTab: (sessionId, tabId, patch) =>
        set((state) => {
          if (patch.url !== undefined && isBrowserErrorUrl(patch.url)) return state
          const page = state.bySession[sessionId]?.pages?.find((entry) => entry.id === tabId)
          if (!page) return state
          if (
            (patch.url === undefined || patch.url === page.url) &&
            (patch.title === undefined || patch.title === page.title) &&
            (patch.engine === undefined || patch.engine === page.engine)
          ) {
            return state
          }
          return {
            bySession: touch(state.bySession, sessionId, (entry) => ({
              ...entry,
              pages: entry.pages.map((existing) =>
                existing.id === tabId ? { ...existing, ...patch } : existing
              ),
            })),
          }
        }),
      removePageTab: (sessionId, tabId) =>
        set((state) => {
          if (!state.bySession[sessionId]?.pages?.some((page) => page.id === tabId)) return state
          return {
            bySession: touch(state.bySession, sessionId, (entry) => {
              const pages = entry.pages.filter((page) => page.id !== tabId)
              return {
                ...entry,
                order: entry.order.filter((key) => key !== pageTabKey(tabId)),
                pages,
                activePageTabId:
                  entry.activePageTabId === tabId
                    ? (pages.at(-1)?.id ?? null)
                    : entry.activePageTabId,
              }
            }),
          }
        }),
      setActivePageTab: (sessionId, tabId) =>
        set((state) => {
          const entry = state.bySession[sessionId]
          if (entry?.activePageTabId === tabId) return state
          if (tabId && !entry?.pages?.some((page) => page.id === tabId)) return state
          return {
            bySession: touch(state.bySession, sessionId, (current) => ({
              ...current,
              activePageTabId: tabId,
            })),
          }
        }),
    }),
    {
      name: "cognia-dock-tabs-v1",
      storage: persistCoalescedLocalStorage({ skipShallowEqual: true }),
      version: 2,
      migrate: keepSavedState(),
      partialize: (state) => ({
        // `touch` and `merge` already enforce `pruneByLastUsed`; memoize by
        // persisted fields so runtime-only review/browser flags never rewrite.
        bySession: memoizedPersistedDockTabs(state.bySession),
      }),
      merge: restoreFields<Pick<DockTabsState, "bySession">>(
        { bySession: {} },
        { bySession: (saved) => pruneByLastUsed(normalizeAll(saved)) }
      ),
    }
  )
)

const EMPTY_PAGES: DockPageTab[] = []

/** A conversation's page tabs. */
export function selectPageTabs(state: DockTabsState, sessionId: string | null): DockPageTab[] {
  return (sessionId ? state.bySession[sessionId]?.pages : undefined) ?? EMPTY_PAGES
}

/** The page tab a conversation's browser panel shows, if it still exists. */
export function selectActivePageTab(
  state: DockTabsState,
  sessionId: string | null
): DockPageTab | null {
  if (!sessionId) return null
  const entry = state.bySession[sessionId]
  return entry?.pages?.find((page) => page.id === entry.activePageTabId) ?? null
}

/** How many closed tabs `sessionId` can bring back. */
export function selectClosedTabCount(state: DockTabsState, sessionId: string | null): number {
  return (sessionId ? state.bySession[sessionId]?.closedTabs?.length : 0) ?? 0
}

/** The remembered dock for `sessionId`, or `null` when the user never set one there. */
export function rememberedDockFor(sessionId: string | null): RememberedDock | null {
  if (!sessionId) return null
  return useDockTabsStore.getState().bySession[sessionId]?.dock ?? null
}
