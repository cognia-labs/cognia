/**
 * Recent searches + recently opened items (ADR-0129).
 *
 * The empty dialog is where people land most often, so it shows what they did
 * last: the queries they typed and the items they opened. Both live in
 * `localStorage`, capped, newest first, and are the only search state that
 * survives a reload. Items are stored as a serialisable projection — no icons,
 * no callbacks — and rehydrated by the dialog with the kind's default icon.
 */

import { registerAccountStorageLifecycle } from "@/lib/accounts/account-storage-registry"
import type {
  GlobalSearchAction,
  GlobalSearchContext,
  GlobalSearchItem,
  GlobalSearchKind,
} from "./types"

export const RECENT_QUERIES_KEY = "cognia.globalSearch.recentQueries"
export const RECENT_ITEMS_KEY = "cognia.globalSearch.recentItems"
export const MAX_RECENT_QUERIES = 8
export const MAX_RECENT_ITEMS = 12

type AccountScopeState =
  { kind: "uninitialized" } | { kind: "active"; localAccountId: string } | { kind: "cleared" }

let accountScope: AccountScopeState = { kind: "uninitialized" }

function accountQueriesKey(localAccountId: string): string {
  return `cognia-account-${localAccountId}:globalSearch.recentQueries`
}

function accountItemsKey(localAccountId: string): string {
  return `cognia-account-${localAccountId}:globalSearch.recentItems`
}

function activeQueriesKey(): string | null {
  if (accountScope.kind === "cleared") return null
  if (accountScope.kind === "active") return accountQueriesKey(accountScope.localAccountId)
  return RECENT_QUERIES_KEY
}

function activeItemsKey(): string | null {
  if (accountScope.kind === "cleared") return null
  if (accountScope.kind === "active") return accountItemsKey(accountScope.localAccountId)
  return RECENT_ITEMS_KEY
}

function removeLegacyUnscopedKeys(): void {
  const store = storage()
  if (!store) return
  try {
    store.removeItem(RECENT_QUERIES_KEY)
    store.removeItem(RECENT_ITEMS_KEY)
  } catch {
    // Best effort hygiene.
  }
}

/** Actions that can round-trip through JSON. `callback` cannot; `quick-action` is stored by id. */
export type StoredRecentAction =
  | Exclude<GlobalSearchAction, { type: "callback" } | { type: "quick-action" }>
  | { type: "quick-action-ref"; fullId: string }

export interface RecentItem {
  id: string
  kind: GlobalSearchKind
  title: string
  subtitle?: string
  meta?: string
  action: StoredRecentAction
  openedAt: number
}

const listeners = new Set<() => void>()
let revision = 0

function storage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null
    return window.localStorage
  } catch {
    return null
  }
}

function readJson<T>(key: string, fallback: T): T {
  const store = storage()
  if (!store) return fallback
  try {
    const raw = store.getItem(key)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as unknown
    return (parsed as T) ?? fallback
  } catch {
    return fallback
  }
}

function writeJson(key: string, value: unknown): void {
  const store = storage()
  if (!store) return
  try {
    store.setItem(key, JSON.stringify(value))
  } catch {
    // Quota / private mode: recents are a nicety, never an error.
  }
}

function notify(): void {
  revision += 1
  for (const listener of listeners) listener()
}

export function subscribeGlobalSearchRecents(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getGlobalSearchRecentsRevision(): number {
  return revision
}

// ---- queries -------------------------------------------------------------

export function listRecentQueries(): string[] {
  const key = activeQueriesKey()
  if (!key) return []
  const rows = readJson<unknown>(key, [])
  if (!Array.isArray(rows)) return []
  return rows.filter((r): r is string => typeof r === "string" && r.length > 0)
}

/** Remember a query (trimmed, ≥ 2 chars). Moves an existing entry to the front. */
export function recordRecentQuery(query: string): void {
  const key = activeQueriesKey()
  if (!key) return
  const q = query.trim()
  if (q.length < 2) return
  const next = [q, ...listRecentQueries().filter((r) => r !== q)].slice(0, MAX_RECENT_QUERIES)
  writeJson(key, next)
  notify()
}

export function removeRecentQuery(query: string): void {
  const key = activeQueriesKey()
  if (!key) return
  const next = listRecentQueries().filter((r) => r !== query)
  writeJson(key, next)
  notify()
}

export function clearRecentQueries(): void {
  const key = activeQueriesKey()
  if (!key) return
  writeJson(key, [])
  notify()
}

// ---- items ---------------------------------------------------------------

/**
 * Kinds whose subtitle is text somebody wrote (a message, a conversation's last
 * line, an issue's description). It is never kept in `localStorage`: it would
 * outlive the record it was copied from (audit A07, W07).
 */
const CONTENT_SUBTITLE_KINDS: ReadonlySet<GlobalSearchKind> = new Set([
  "message",
  "session",
  "issue",
])

function withoutContentSubtitle(item: RecentItem): RecentItem {
  if (item.subtitle === undefined || !CONTENT_SUBTITLE_KINDS.has(item.kind)) return item
  const { subtitle: _content, ...rest } = item
  return rest
}

/** Destructive commands that must never be saved to or replayed from recents (C02). */
const NON_RECENT_COMMAND_IDS: ReadonlySet<string> = new Set(["clear-conversation"])

function isBlockedRecentAction(action: unknown): boolean {
  if (!action || typeof action !== "object") return true
  const candidate = action as { type?: unknown; id?: unknown }
  return (
    candidate.type === "command" &&
    typeof candidate.id === "string" &&
    NON_RECENT_COMMAND_IDS.has(candidate.id)
  )
}

/** Project an item's action into its stored form; `null` when it cannot be stored. */
export function toStoredAction(action: GlobalSearchAction): StoredRecentAction | null {
  switch (action.type) {
    case "callback":
      return null
    case "command":
      return NON_RECENT_COMMAND_IDS.has(action.id) ? null : action
    case "quick-action":
      return { type: "quick-action-ref", fullId: action.entry.fullId }
    default:
      return action
  }
}

export function listRecentItems(): RecentItem[] {
  const key = activeItemsKey()
  if (!key) return []
  const rows = readJson<unknown>(key, [])
  if (!Array.isArray(rows)) return []
  return rows
    .filter(
      (r): r is RecentItem =>
        typeof r === "object" &&
        r !== null &&
        typeof (r as RecentItem).id === "string" &&
        typeof (r as RecentItem).kind === "string" &&
        typeof (r as RecentItem).title === "string" &&
        typeof (r as RecentItem).action === "object" &&
        !isBlockedRecentAction((r as RecentItem).action)
    )
    .map(withoutContentSubtitle)
}

/**
 * The recents as they may be shown now: a conversation or workspace is read
 * from the live lists, so a renamed one shows its current name and preview, and
 * one that was deleted, or that this account cannot see, is not offered at all.
 * Other kinds have no list here and keep what was stored. An empty session list
 * means "not read yet" and hides nothing.
 */
export function visibleRecentItems(
  items: readonly RecentItem[],
  live: Pick<GlobalSearchContext, "sessions" | "workspaces">
): RecentItem[] {
  return items.flatMap((item) => {
    const { action } = item
    if (action.type === "open-session" && live.sessions.length > 0) {
      const session = live.sessions.find((row) => row.id === action.sessionId)
      if (!session) return []
      if (item.kind !== "session") return [item]
      const subtitle = session.lastMessagePreview?.trim()
      return [
        {
          ...item,
          title: session.title?.trim() || item.title,
          ...(subtitle && !action.parentSessionId ? { subtitle } : {}),
        },
      ]
    }
    if (action.type === "switch-workspace") {
      const workspace = live.workspaces.find((row) => row.id === action.projectId)
      return workspace ? [{ ...item, title: workspace.name }] : []
    }
    return [item]
  })
}

/** Remember an opened item. Items with non-serialisable actions are skipped. */
export function recordRecentItem(item: GlobalSearchItem, openedAt: number = Date.now()): void {
  const key = activeItemsKey()
  if (!key) return
  const action = toStoredAction(item.action)
  if (!action) return
  const stored: RecentItem = {
    id: item.id,
    kind: item.kind,
    title: item.title,
    ...(item.subtitle ? { subtitle: item.subtitle } : {}),
    meta: item.meta,
    action,
    openedAt,
  }
  const next = [
    withoutContentSubtitle(stored),
    ...listRecentItems().filter((r) => r.id !== item.id),
  ].slice(0, MAX_RECENT_ITEMS)
  writeJson(key, next)
  notify()
}

export function removeRecentItem(id: string): void {
  const key = activeItemsKey()
  if (!key) return
  writeJson(
    key,
    listRecentItems().filter((r) => r.id !== id)
  )
  notify()
}

export function clearRecentItems(): void {
  const key = activeItemsKey()
  if (!key) return
  writeJson(key, [])
  notify()
}

export function clearAllGlobalSearchRecents(): void {
  const queriesKey = activeQueriesKey()
  const itemsKey = activeItemsKey()
  if (queriesKey) writeJson(queriesKey, [])
  if (itemsKey) writeJson(itemsKey, [])
  removeLegacyUnscopedKeys()
  notify()
}

export function activateGlobalSearchRecentsAccount(localAccountId: string): void {
  accountScope = { kind: "active", localAccountId }
  removeLegacyUnscopedKeys()
  notify()
}

export function clearGlobalSearchRecentsAccount(): void {
  accountScope = { kind: "cleared" }
  removeLegacyUnscopedKeys()
  notify()
}

export function purgeGlobalSearchRecentsAccount(localAccountId: string): void {
  const store = storage()
  if (store) {
    try {
      store.removeItem(accountQueriesKey(localAccountId))
      store.removeItem(accountItemsKey(localAccountId))
      store.removeItem(RECENT_QUERIES_KEY)
      store.removeItem(RECENT_ITEMS_KEY)
    } catch {
      // Best effort.
    }
  }
  if (accountScope.kind === "active" && accountScope.localAccountId === localAccountId) {
    accountScope = { kind: "cleared" }
  }
  notify()
}

/** Test-only helper to restore pre-account-activation state between tests. */
export function __resetGlobalSearchRecentsScopeForTesting(): void {
  accountScope = { kind: "uninitialized" }
}

registerAccountStorageLifecycle({
  id: "global-search-recents",
  activate: activateGlobalSearchRecentsAccount,
  clear: clearGlobalSearchRecentsAccount,
  purge: purgeGlobalSearchRecentsAccount,
})
