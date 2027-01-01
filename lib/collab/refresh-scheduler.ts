"use client"

import { captureDatabaseScope } from "@/lib/db/schema"

import {
  refreshCollabPlaneQuietly,
  type CollabRefreshLeg,
  type RefreshCollabPlaneResult,
} from "./refresh"

export const COLLAB_REFRESH_INTERVAL_MS = 60_000
export const COLLAB_REFRESH_MAX_BACKOFF_MS = 15 * 60_000
export const COLLAB_REFRESH_STALE_AFTER_MS = 5 * 60_000

export interface CollabRefreshState {
  lastSuccessAt: number | null
  /**
   * Which success the answer is from, larger for every later one. Two pulls can
   * finish in the same millisecond, so `lastSuccessAt` cannot tell them apart.
   */
  successSequence: number
  lastAttemptAt: number | null
  failures: number
  inFlight: boolean
}

export interface CollabRefreshScope {
  orgId?: string | null
  workspaceId?: string | null
  leg?: CollabRefreshLeg
}

interface ScopeProgress {
  // A failed first read has no organization yet. Preserve those failures
  // until each leg actually succeeds under the first resolved organization.
  orgId?: string
  legs: Map<CollabRefreshLeg, CollabRefreshState>
  rosters: Map<string, CollabRefreshState>
  failedBeforeListing?: CollabRefreshState
}

const progress = new Map<string, ScopeProgress>()
const states = new Map<string, CollabRefreshState>()
const inFlight = new Map<string, Promise<RefreshCollabPlaneResult | null>>()
const listeners = new Set<() => void>()
const EMPTY_REFRESH_STATE: CollabRefreshState = {
  lastSuccessAt: null,
  successSequence: 0,
  lastAttemptAt: null,
  failures: 0,
  inFlight: false,
}

function setRefreshState(localAccountId: string, state: CollabRefreshState): void {
  states.set(localAccountId, state)
  for (const listener of listeners) listener()
}

export function subscribeCollabRefreshState(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getCollabRefreshState(
  localAccountId: string,
  scope?: CollabRefreshScope
): CollabRefreshState {
  const all = states.get(localAccountId) ?? EMPTY_REFRESH_STATE
  if (!scope?.workspaceId && !scope?.leg) return all
  const current = progress.get(localAccountId)
  // Before the first settled read, only account-level progress exists.
  if (!current) return all
  if (scope.orgId && current.orgId && scope.orgId !== current.orgId) return EMPTY_REFRESH_STATE
  if (scope.workspaceId)
    return (
      current.rosters.get(scope.workspaceId) ?? current.failedBeforeListing ?? EMPTY_REFRESH_STATE
    )
  return current.legs.get(scope.leg!) ?? EMPTY_REFRESH_STATE
}

let lastSuccessSequence = 0

function completed(
  previous: CollabRefreshState | undefined,
  time: number,
  failed: boolean
): CollabRefreshState {
  return {
    lastSuccessAt: failed ? (previous?.lastSuccessAt ?? null) : time,
    successSequence: failed ? (previous?.successSequence ?? 0) : ++lastSuccessSequence,
    lastAttemptAt: time,
    inFlight: false,
    failures: failed ? (previous?.failures ?? 0) + 1 : 0,
  }
}

function failRosters(current: ScopeProgress, time: number) {
  current.failedBeforeListing = completed(current.failedBeforeListing, time, true)
  for (const [id, prev] of current.rosters) current.rosters.set(id, completed(prev, time, true))
}

function failBeforeScope(account: string, time: number) {
  let current = progress.get(account)
  if (!current) {
    current = { legs: new Map(), rosters: new Map() }
    progress.set(account, current)
  }
  for (const leg of ["workspaces", "issues", "activity"] as const)
    current.legs.set(leg, completed(current.legs.get(leg), time, true))
  failRosters(current, time)
}

function recordProgress(
  localAccountId: string,
  result: Exclude<RefreshCollabPlaneResult, { status: "skipped" }>,
  time: number
) {
  let current = progress.get(localAccountId)
  if (!current || (current.orgId && current.orgId !== result.orgId)) {
    current = { legs: new Map(), rosters: new Map() }
    progress.set(localAccountId, current)
  }
  current.orgId = result.orgId
  for (const leg of result.legs) {
    const failed =
      result.failedLegs?.includes(leg) ?? (leg === "workspaces" && result.status === "partial")
    if (leg === "workspaces" && failed && !result.rosters) failRosters(current, time)
    current.legs.set(leg, completed(current.legs.get(leg), time, failed))
  }
  if (!result.rosters) return
  const { targeted, updated, failed, removed } = result.rosters
  const previous = current.rosters
  if (!targeted) {
    current.rosters = new Map()
    current.failedBeforeListing = undefined
  }
  for (const id of updated) current.rosters.set(id, completed(previous.get(id), time, false))
  for (const id of failed) current.rosters.set(id, completed(previous.get(id), time, true))
  for (const id of removed) current.rosters.delete(id)
}

/**
 * Stale means "the mirror is not known to be current", so a plane that has
 * never refreshed in this session counts as stale the moment an attempt has
 * failed. `lastSuccessAt` is in-memory and resets on every reload, so treating
 * a null as fresh hid the badge exactly when the mirror was oldest. A run that
 * has not attempted anything yet is still reported fresh — there is nothing to
 * warn about before the scheduler's first tick.
 */
export function isCollabRefreshStale(
  localAccountId: string,
  now = Date.now(),
  scope?: CollabRefreshScope
): boolean {
  const { lastSuccessAt, failures } = getCollabRefreshState(localAccountId, scope)
  if (failures > 0) return true
  if (lastSuccessAt === null) return false
  return now - lastSuccessAt > COLLAB_REFRESH_STALE_AFTER_MS
}

export async function requestCollabRefresh(
  localAccountId: string,
  refresh: (localAccountId: string) => Promise<RefreshCollabPlaneResult | null> = (id) =>
    refreshCollabPlaneQuietly({ localAccountId: id }),
  now: () => number = Date.now
): Promise<RefreshCollabPlaneResult | null> {
  const active = inFlight.get(localAccountId)
  if (active) return active
  const previous = getCollabRefreshState(localAccountId)
  setRefreshState(localAccountId, { ...previous, lastAttemptAt: now(), inFlight: true })
  const promise = refresh(localAccountId)
    .then((result) => {
      const current = getCollabRefreshState(localAccountId)
      if (result?.status === "skipped") {
        setRefreshState(localAccountId, { ...current, inFlight: false })
      } else {
        const time = now()
        if (result) recordProgress(localAccountId, result, time)
        else failBeforeScope(localAccountId, time)
        setRefreshState(localAccountId, {
          ...completed(current, time, result?.status !== "refreshed"),
          lastAttemptAt: current.lastAttemptAt,
        })
      }
      return result
    })
    .catch(() => {
      failBeforeScope(localAccountId, now())
      const current = getCollabRefreshState(localAccountId)
      setRefreshState(localAccountId, {
        ...current,
        failures: current.failures + 1,
        inFlight: false,
      })
      return null
    })
    .finally(() => inFlight.delete(localAccountId))
  inFlight.set(localAccountId, promise)
  return promise
}

/** Reads that wait for the one in flight, by the profile and the scope they cover. */
const queued = new Map<string, Promise<RefreshCollabPlaneResult | null>>()

/**
 * A completed write or scope change requires a read that starts after it.
 *
 * Requests for the same `coverage` that arrive while such a read is still
 * waiting to start share it: it starts after all of them, so it answers every
 * one. A read of another coverage says nothing about this one and stays its own.
 */
export function requestFreshCollabRefresh(
  localAccountId: string,
  refresh?: (localAccountId: string) => Promise<RefreshCollabPlaneResult | null>,
  coverage = "all"
): Promise<RefreshCollabPlaneResult | null> {
  if (!inFlight.has(localAccountId)) return requestCollabRefresh(localAccountId, refresh)
  const scope = captureDatabaseScope()
  const key = JSON.stringify([localAccountId, scope.databaseName, scope.databaseEpoch, coverage])
  const waiting = queued.get(key)
  if (waiting) return waiting
  const next = (async (): Promise<RefreshCollabPlaneResult | null> => {
    for (let active = inFlight.get(localAccountId); active; active = inFlight.get(localAccountId)) {
      await active
    }
    queued.delete(key)
    // The profile this was asked for was switched away while it waited.
    if (!scope.isActive()) return { status: "skipped", reason: "profile-changed" }
    return requestCollabRefresh(localAccountId, refresh)
  })()
  queued.set(key, next)
  return next
}

/**
 * The refresh already running for this profile, if any. The change feed waits
 * on it before starting its own: a refresh that began before a frame arrived
 * may not include the change the frame announces.
 */
export function collabRefreshInFlight(
  localAccountId: string
): Promise<RefreshCollabPlaneResult | null> | undefined {
  return inFlight.get(localAccountId)
}

/**
 * Profiles whose change feed is connected (ADR-0206). While it is, the timed
 * poll stands down; focus, online and visibility still refresh, which is what
 * catches up anything missed while the socket was down.
 */
const liveFeeds = new Set<string>()

export function setCollabFeedLive(localAccountId: string, live: boolean): void {
  if (live) liveFeeds.add(localAccountId)
  else liveFeeds.delete(localAccountId)
}

export function isCollabFeedLive(localAccountId: string): boolean {
  return liveFeeds.has(localAccountId)
}

export function collabRefreshDelay(failures: number): number {
  return Math.min(
    COLLAB_REFRESH_MAX_BACKOFF_MS,
    COLLAB_REFRESH_INTERVAL_MS * 2 ** Math.max(0, failures)
  )
}

export function installCollabRefreshScheduler(
  localAccountId: string,
  deps: {
    refresh?: (localAccountId: string) => Promise<RefreshCollabPlaneResult | null>
    window?: Pick<
      Window,
      "addEventListener" | "removeEventListener" | "setTimeout" | "clearTimeout"
    >
    document?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">
    /** Whether a live change feed makes the timed poll redundant. */
    feedLive?: () => boolean
  } = {}
): () => void {
  const windowRef = deps.window ?? (typeof window === "undefined" ? undefined : window)
  const documentRef = deps.document ?? (typeof document === "undefined" ? undefined : document)
  if (!windowRef || !documentRef) return () => {}
  const feedLive = deps.feedLive ?? (() => isCollabFeedLive(localAccountId))
  let stopped = false
  let timer: number | undefined
  const schedule = () => {
    if (stopped) return
    if (timer !== undefined) windowRef.clearTimeout(timer)
    timer = windowRef.setTimeout(
      tick,
      collabRefreshDelay(getCollabRefreshState(localAccountId).failures)
    )
  }
  // The timed poll only. A live feed already says when something changed.
  const tick = () => {
    if (feedLive()) {
      schedule()
      return
    }
    run()
  }
  const run = () => {
    if (stopped || documentRef.visibilityState !== "visible") {
      schedule()
      return
    }
    void requestCollabRefresh(localAccountId, deps.refresh).finally(schedule)
  }
  const onVisible = () => {
    if (documentRef.visibilityState === "visible") run()
  }
  windowRef.addEventListener("focus", run)
  windowRef.addEventListener("online", run)
  documentRef.addEventListener("visibilitychange", onVisible)
  schedule()
  return () => {
    stopped = true
    if (timer !== undefined) windowRef.clearTimeout(timer)
    windowRef.removeEventListener("focus", run)
    windowRef.removeEventListener("online", run)
    documentRef.removeEventListener("visibilitychange", onVisible)
  }
}
