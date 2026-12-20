// Notification store (ADR-0042) — the reactive in-memory mirror of the Dexie
// `notifications` table that drives the bell badge + center panel. Not
// persisted (Dexie is the source of truth); `hydrate()` loads the active feed
// and `ingest()` is the `notify()` `onRecord` hook. Read-state cascade is the
// pure `cascadeReadState`; snooze uses `snoozeUntil`.

import { registerAccountStorageLifecycle } from "@/lib/accounts/account-storage-registry"
import { create } from "zustand"
import type { NotificationRecord, NotificationSource } from "@/types/notifications"
import {
  listNotifications,
  getNotification,
  patchNotification,
  patchNotificationsBatch,
  patchUnseenNotifications,
  deleteNotification,
  clearNotifications,
} from "@/lib/db/notifications"
import { activeDatabaseName, onActiveDatabaseChange } from "@/lib/db/schema"
import { cascadeReadState } from "@/lib/notifications/read-state"
import { ensureRecurringNotificationsCompacted } from "@/lib/notifications/recurring-compaction"
import { snoozeUntil, isSnoozed } from "@/lib/notifications/snooze"

const now = () => Date.now()

function safeActiveDatabaseName(): string {
  try {
    return typeof activeDatabaseName === "function" ? activeDatabaseName() : "default"
  } catch {
    return "default"
  }
}

let hydrateGeneration = 0
let snoozeWakeTimer: ReturnType<typeof setTimeout> | null = null
const pendingSnoozeDeadlines = new Map<string, number>()

function clearSnoozeWakeTimer(): void {
  if (snoozeWakeTimer !== null) {
    clearTimeout(snoozeWakeTimer)
    snoozeWakeTimer = null
  }
}

function scheduleNextSnoozeWake(onWake: () => void): void {
  clearSnoozeWakeTimer()
  const currentNow = now()
  let earliest: number | undefined
  for (const [id, until] of pendingSnoozeDeadlines) {
    if (until <= currentNow) {
      pendingSnoozeDeadlines.delete(id)
      earliest = currentNow
    } else if (earliest === undefined || until < earliest) {
      earliest = until
    }
  }
  if (earliest === undefined) return
  const delayMs = Math.min(Math.max(0, earliest - currentNow), 2_147_483_647)
  snoozeWakeTimer = setTimeout(() => {
    snoozeWakeTimer = null
    const wakeAt = now()
    for (const [id, until] of pendingSnoozeDeadlines) {
      if (until <= wakeAt) pendingSnoozeDeadlines.delete(id)
    }
    onWake()
  }, delayMs)
  snoozeWakeTimer.unref?.()
}

/** Pure: badge counts from the active (non-done) feed at `at`. */
export function recomputeCounts(
  items: NotificationRecord[],
  at: number
): { directedUnread: number; ambientUnseen: number } {
  let directedUnread = 0
  let ambientUnseen = 0
  for (const r of items) {
    if (r.readState === "done") continue
    if (r.presentation === "silent") continue
    if (isSnoozed(r, at)) continue
    if (r.directed && (r.readState === "unseen" || r.readState === "seen")) directedUnread += 1
    if (r.readState === "unseen") ambientUnseen += 1
  }
  return { directedUnread, ambientUnseen }
}

function upsert(items: NotificationRecord[], rec: NotificationRecord): NotificationRecord[] {
  const idx = items.findIndex((r) => r.id === rec.id)
  if (idx === -1) return [rec, ...items]
  const next = items.slice()
  next[idx] = rec
  return next
}

export interface NotificationStoreState {
  items: NotificationRecord[]
  directedUnread: number
  ambientUnseen: number
  hydrated: boolean
  /** Source filter for the panel (undefined = all). */
  sourceFilter?: NotificationSource

  hydrate: () => Promise<void>
  /** `notify()` onRecord hook — upsert + recompute. */
  ingest: (rec: NotificationRecord) => void
  /** Retention deleted these rows (`notify()` `onPruned` hook). */
  evict: (ids: readonly string[]) => void
  markVisibleSeen: (ids: readonly string[]) => Promise<void>
  markSeen: (id: string) => Promise<void>
  markRead: (id: string) => Promise<void>
  markDone: (id: string) => Promise<void>
  /** Move an archived record back to the active feed without making it unread. */
  restore: (id: string) => Promise<void>
  markAllRead: () => Promise<void>
  /** Archive every record currently in the active feed (active → done). */
  archiveAll: () => Promise<void>
  snooze: (id: string, durationMs: number) => Promise<void>
  unsnooze: (id: string) => Promise<void>
  remove: (id: string) => Promise<void>
  clearAll: () => Promise<void>
  setSourceFilter: (source?: NotificationSource) => void
}

function recount(set: (p: Partial<NotificationStoreState>) => void, items: NotificationRecord[]) {
  set({ items, ...recomputeCounts(items, now()) })
}

export const useNotificationStore = create<NotificationStoreState>()((set, get) => ({
  items: [],
  directedUnread: 0,
  ambientUnseen: 0,
  hydrated: false,
  sourceFilter: undefined,

  hydrate: async () => {
    const gen = ++hydrateGeneration
    const dbAtStart = safeActiveDatabaseName()
    // Once per database partition: fold the unread backlog recurring producers
    // wrote before they coalesced, so the first badge the user sees is honest.
    await ensureRecurringNotificationsCompacted()
    if (gen !== hydrateGeneration || safeActiveDatabaseName() !== dbAtStart) return
    const allActive = await listNotifications()
    if (gen !== hydrateGeneration || safeActiveDatabaseName() !== dbAtStart) return
    const t = now()
    pendingSnoozeDeadlines.clear()
    const items: NotificationRecord[] = []
    for (const row of allActive) {
      if (isSnoozed(row, t) && row.snoozedUntil !== undefined) {
        pendingSnoozeDeadlines.set(row.id, row.snoozedUntil)
      } else {
        items.push(row)
      }
    }
    set({ items, hydrated: true, ...recomputeCounts(items, t) })
    scheduleNextSnoozeWake(() => {
      void get().hydrate()
    })
  },

  ingest: (rec) => {
    if (rec.readState === "done") {
      // Coalesce bump should not resurrect a done row into the active feed.
      const current = get().items
      if (!current.some((r) => r.id === rec.id)) return
      recount(
        set,
        current.filter((r) => r.id !== rec.id)
      )
      return
    }
    recount(set, upsert(get().items, rec))
  },

  evict: (ids) => {
    const gone = new Set(ids)
    const items = get().items
    if (!items.some((r) => gone.has(r.id))) return
    recount(
      set,
      items.filter((r) => !gone.has(r.id))
    )
  },

  markVisibleSeen: async (ids) => {
    const visible = new Set(ids)
    const patches = new Map<string, Partial<NotificationRecord>>()
    const timestamp = now()
    for (const record of get().items) {
      if (record.readState === "unseen" && visible.has(record.id)) {
        patches.set(record.id, cascadeReadState(record, "seen", timestamp))
      }
    }
    if (!patches.size) return
    const owner = safeActiveDatabaseName()
    await patchUnseenNotifications(patches)
    if (owner !== safeActiveDatabaseName()) return
    recount(
      set,
      get().items.map((record) => {
        const patch = patches.get(record.id)
        return patch && record.readState === "unseen" ? { ...record, ...patch } : record
      })
    )
  },

  markSeen: async (id) => {
    const rec = get().items.find((r) => r.id === id)
    if (!rec) return
    const patch = cascadeReadState(rec, "seen", now())
    if (Object.keys(patch).length === 0) return
    const owner = safeActiveDatabaseName()
    await patchNotification(id, patch)
    if (owner !== safeActiveDatabaseName()) return
    recount(
      set,
      get().items.map((r) => (r.id === id ? { ...r, ...patch } : r))
    )
  },

  markRead: async (id) => {
    const rec = get().items.find((r) => r.id === id)
    if (!rec) return
    const patch = cascadeReadState(rec, "read", now())
    if (Object.keys(patch).length === 0) return
    const owner = safeActiveDatabaseName()
    await patchNotification(id, patch)
    if (owner !== safeActiveDatabaseName()) return
    recount(
      set,
      get().items.map((r) => (r.id === id ? { ...r, ...patch } : r))
    )
  },

  markDone: async (id) => {
    const rec = get().items.find((r) => r.id === id)
    if (!rec) return
    // Active-feed rows are never already done, so cascade always yields a patch.
    await patchNotification(id, cascadeReadState(rec, "done", now()))
    // Done leaves the active feed.
    recount(
      set,
      get().items.filter((r) => r.id !== id)
    )
  },

  restore: async (id) => {
    const owner = safeActiveDatabaseName()
    const rec = await getNotification(id)
    if (owner !== safeActiveDatabaseName()) return
    if (!rec || rec.readState !== "done") return
    const patch = { readState: "read" as const, doneAt: undefined }
    await patchNotification(id, patch)
    if (owner !== safeActiveDatabaseName()) return
    recount(set, upsert(get().items, { ...rec, ...patch }))
  },

  markAllRead: async () => {
    const t = now()
    const patchById = new Map<string, Partial<NotificationRecord>>()
    for (const r of get().items) {
      if (r.readState === "unseen" || r.readState === "seen") {
        patchById.set(r.id, cascadeReadState(r, "read", t))
      }
    }
    if (patchById.size === 0) return
    const owner = safeActiveDatabaseName()
    if (typeof patchNotificationsBatch === "function") {
      await patchNotificationsBatch(patchById)
    } else {
      await Promise.all([...patchById.entries()].map(([id, patch]) => patchNotification(id, patch)))
    }
    if (owner !== safeActiveDatabaseName()) return
    recount(
      set,
      get().items.map((r) => (patchById.has(r.id) ? { ...r, ...patchById.get(r.id)! } : r))
    )
  },

  archiveAll: async () => {
    const items = get().items
    if (items.length === 0) return
    const t = now()
    const patchById = new Map<string, Partial<NotificationRecord>>()
    for (const r of items) patchById.set(r.id, cascadeReadState(r, "done", t))
    const owner = safeActiveDatabaseName()
    if (typeof patchNotificationsBatch === "function") {
      await patchNotificationsBatch(patchById)
    } else {
      await Promise.all([...patchById.entries()].map(([id, patch]) => patchNotification(id, patch)))
    }
    if (owner !== safeActiveDatabaseName()) return
    // Every active row moved to "done" → the active feed is empty.
    set({ items: [], directedUnread: 0, ambientUnseen: 0 })
  },

  snooze: async (id, durationMs) => {
    const owner = safeActiveDatabaseName()
    const until = snoozeUntil(now(), durationMs)
    await patchNotification(id, { snoozedUntil: until })
    if (owner !== safeActiveDatabaseName()) return
    pendingSnoozeDeadlines.set(id, until)
    // Snoozed items leave the active feed until their deadline wakes them.
    recount(
      set,
      get().items.filter((r) => r.id !== id)
    )
    scheduleNextSnoozeWake(() => {
      void get().hydrate()
    })
  },

  unsnooze: async (id) => {
    const owner = safeActiveDatabaseName()
    pendingSnoozeDeadlines.delete(id)
    scheduleNextSnoozeWake(() => {
      void get().hydrate()
    })
    await patchNotification(id, { snoozedUntil: undefined })
    if (owner !== safeActiveDatabaseName()) return
    // Snoozed rows left the active feed — re-fetch and re-insert if still active.
    const rec = await getNotification(id)
    if (owner !== safeActiveDatabaseName()) return
    if (rec && rec.readState !== "done") {
      recount(set, upsert(get().items, { ...rec, snoozedUntil: undefined }))
    }
  },

  remove: async (id) => {
    pendingSnoozeDeadlines.delete(id)
    await deleteNotification(id)
    recount(
      set,
      get().items.filter((r) => r.id !== id)
    )
  },

  clearAll: async () => {
    pendingSnoozeDeadlines.clear()
    clearSnoozeWakeTimer()
    await clearNotifications()
    set({ items: [], directedUnread: 0, ambientUnseen: 0 })
  },

  setSourceFilter: (source) => set({ sourceFilter: source }),
}))

/**
 * Reset in-memory notification feed, counts, and snooze wake timers on account
 * or database partition switch so a previous account's items never linger.
 */
export function resetNotificationStoreForAccountChange(): void {
  hydrateGeneration += 1
  pendingSnoozeDeadlines.clear()
  clearSnoozeWakeTimer()
  const state = useNotificationStore.getState()
  if (
    state.items.length === 0 &&
    state.directedUnread === 0 &&
    state.ambientUnseen === 0 &&
    !state.hydrated &&
    state.sourceFilter === undefined
  ) {
    return
  }
  useNotificationStore.setState({
    items: [],
    directedUnread: 0,
    ambientUnseen: 0,
    hydrated: false,
    sourceFilter: undefined,
  })
}

if (typeof onActiveDatabaseChange === "function") {
  onActiveDatabaseChange(() => {
    resetNotificationStoreForAccountChange()
  })
}

export default useNotificationStore

registerAccountStorageLifecycle({
  id: "notification-store",
  clear: resetNotificationStoreForAccountChange,
})
