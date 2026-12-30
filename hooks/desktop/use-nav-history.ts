"use client"

/**
 * In-memory navigation history for the desktop title bar's VSCode-style
 * back / forward arrows.
 *
 * Next's App Router exposes `router.back()` / `router.forward()` but gives no
 * way to know whether either is possible (no `canGoBack`). To drive the arrows'
 * disabled state we keep our own linear history of visited locations plus a
 * cursor. A location is the path with its query and hash: a settings section, a
 * selected task or a filter lives there, and a bare path would come back to the
 * page's default instead.
 *
 * The title bar is mounted once for the whole desktop shell, so one
 * `NavHistoryRecorder` there observes every change. We navigate via
 * `router.push(entries[i])` (rather than `router.back()`) so the cursor and the
 * actual location stay in lock-step — `arriving` tells `recordNavigation` that
 * the change it sees is the one our own arrows made.
 *
 * State is module-level (not persisted) and shared through
 * `useSyncExternalStore`.
 */

import { useSyncExternalStore } from "react"
import type { AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime"

interface NavHistoryState {
  entries: string[]
  index: number
  /** The browser history entry the current location was recorded on. */
  key: string | null
}

export interface NavHistorySnapshot {
  canBack: boolean
  canForward: boolean
}

let state: NavHistoryState = { entries: [], index: -1, key: null }
// The path a back/forward push is on its way to, so the location it lands on
// joins the entry it came from instead of starting a new one.
let arriving: string | null = null
const listeners = new Set<() => void>()

// useSyncExternalStore requires a referentially-stable snapshot between
// emits, so we cache the object and only rebuild it when state changes.
let snapshot: NavHistorySnapshot = { canBack: false, canForward: false }

function recompute(): void {
  snapshot = {
    canBack: state.index > 0,
    canForward: state.index < state.entries.length - 1,
  }
}

function emit(): void {
  recompute()
  for (const listener of listeners) listener()
}

function pathOf(location: string): string {
  return location.split(/[?#]/, 1)[0]
}

/**
 * The browser's own entry for the current location, which a `replace` keeps and
 * a `push` leaves. `null` where the Navigation API is missing.
 */
function browserEntryKey(): string | null {
  if (typeof window === "undefined") return null
  const { navigation } = window as { navigation?: { currentEntry?: { key?: string } | null } }
  return navigation?.currentEntry?.key ?? null
}

/** Rewrite the current entry; one that now repeats its neighbour goes away. */
function replaceCurrent(location: string, key: string | null): void {
  const entries = [...state.entries]
  let { index } = state
  entries[index] = location
  if (entries[index + 1] === location) entries.splice(index + 1, 1)
  if (entries[index - 1] === location) entries.splice(index--, 1)
  state = { entries, index, key }
  emit()
}

/**
 * Record a visited location. Called from the title bar whenever the path or the
 * query changes. Pushes a new entry (truncating any forward branch), unless the
 * move is our own back/forward arriving, or the page rewrote its own address:
 * settings, filters and one-shot parameters `replace` the query of the page they
 * are on, and that is still the same visit. A push onto the same path (Help →
 * About while in Settings) is a new one; without the Navigation API the two look
 * alike and the location is only updated.
 */
export function recordNavigation(location: string, key: string | null = browserEntryKey()): void {
  const current = state.entries[state.index]
  const samePath = current !== undefined && pathOf(current) === pathOf(location)
  if (arriving !== null) {
    const landed = arriving === pathOf(location)
    arriving = null
    if (landed && samePath) {
      replaceCurrent(location, key)
      return
    }
  }
  if (current === location) return
  if (samePath && key === state.key) {
    replaceCurrent(location, key)
    return
  }
  const entries = state.entries.slice(0, state.index + 1)
  entries.push(location)
  state = { entries, index: entries.length - 1, key }
  emit()
}

function navigateTo(router: AppRouterInstance, index: number): void {
  // The hash is not something the router reports, so take it on the way out.
  const here = currentLocation()
  if (here !== null && pathOf(here) === pathOf(state.entries[state.index])) {
    const entries = [...state.entries]
    entries[state.index] = here
    state = { ...state, entries }
  }
  const target = state.entries[index]
  arriving = pathOf(target)
  state = { ...state, index }
  emit()
  router.push(target)
}

/** Move one entry back and navigate there. No-op at the start of history. */
export function navigateBack(router: AppRouterInstance): void {
  if (state.index <= 0) return
  navigateTo(router, state.index - 1)
}

/** Move one entry forward and navigate there. No-op at the end of history. */
export function navigateForward(router: AppRouterInstance): void {
  if (state.index >= state.entries.length - 1) return
  navigateTo(router, state.index + 1)
}

/** Path, query and hash of the page on screen; `null` outside a browser. */
export function currentLocation(): string | null {
  if (typeof window === "undefined") return null
  const { pathname, search, hash } = window.location
  return `${pathname}${search}${hash}`
}

/** Reset the whole history. Primarily for tests. */
export function resetNavHistory(): void {
  state = { entries: [], index: -1, key: null }
  arriving = null
  emit()
}

/** Current snapshot without subscribing — for tests and imperative reads. */
export function getNavHistorySnapshot(): NavHistorySnapshot {
  return snapshot
}

function subscribe(callback: () => void): () => void {
  listeners.add(callback)
  return () => {
    listeners.delete(callback)
  }
}

function getSnapshot(): NavHistorySnapshot {
  return snapshot
}

/** Reactive `{ canBack, canForward }` for the back/forward arrow buttons. */
export function useNavHistory(): NavHistorySnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
