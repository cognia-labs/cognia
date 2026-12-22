"use client"

/**
 * The client half of the workspace change feed (ADR-0206).
 *
 * The server pushes invalidations (`{entity, id, workspaceId, revision}`), never
 * rows. Each one names a refresh leg; frames are coalesced for
 * {@link FEED_COALESCE_MS} and then drive `refreshCollabPlane` for just those
 * legs, through `requestCollabRefresh` so the stale badge and failure backoff
 * see it like any other refresh. The mirrors keep their single write path.
 *
 * While the socket is open the timed poll stands down (`setCollabFeedLive`).
 * When it closes the poll resumes and the socket reconnects with capped backoff.
 * Every successful (re)connect refreshes all legs: whatever changed before the
 * server subscribed this socket was announced to nobody, and the poll that would
 * have found it has just stood down. The refresh runs after the open and not at
 * the close, because a refresh taken during the outage cannot see what changes
 * later in it. A server without the feed answers 404 on the ticket mint; the
 * client then keeps polling and does not ask again until the next install.
 *
 * `notification` frames (ADR-0207) name no leg. They carry no content either,
 * only "this person has something new or newly read", so the feed hands them
 * to the notification sync (`lib/collab/notifications-sync.ts`) through
 * {@link subscribeCollabNotificationSignals}, which pulls. A
 * `file_sharing_policy` frame (ADR-0222) names no leg either: it drops the
 * cached org policy (`./file-sharing-policy.ts`), whose readers ask again. Every successful
 * (re)connect is a signal too: frames sent while the socket was down reached
 * nobody.
 */

import { loggers } from "@cognia/logging"

import type { PlatformWebSocket } from "@/lib/network/platform-websocket"

import { CollabError, type CollabClient } from "./client"
import { invalidateOrgFileSharingPolicy } from "./file-sharing-policy"
import {
  ALL_COLLAB_REFRESH_LEGS,
  refreshCollabPlaneQuietly,
  resolveCollabClient,
  type CollabRefreshLeg,
  type CollabRowScope,
  type RefreshCollabPlaneDeps,
  type RefreshCollabPlaneResult,
} from "./refresh"
import { collabRefreshInFlight, requestCollabRefresh, setCollabFeedLive } from "./refresh-scheduler"

const log = loggers.shell

export const FEED_COALESCE_MS = 250
export const FEED_RECONNECT_BASE_MS = 1_000
export const FEED_RECONNECT_MAX_MS = 60_000

export type FeedEntity =
  /** A request to join a workspace was made, decided or withdrawn. */
  | "access_request"
  /** Access was reviewed and kept, or the review period changed. */
  | "access_review"
  /** Access to one of the reader's runs, or offered to them, changed. */
  | "run_grant"
  /** An invitation was minted or pulled back. */
  | "invitation"
  | "issue"
  | "issue_event"
  | "plan"
  | "run"
  | "workspace"
  | "membership"
  | "file_sharing_policy"

export type FeedFrame =
  | {
      kind: "invalidate"
      entity: FeedEntity
      id: string
      workspaceId?: string
      revision?: number
      userId?: string
    }
  | { kind: "notification"; recipientUserId: string; seq: number }
  | { kind: "resync" }

/**
 * Which legs a frame invalidates. A membership change can reveal or hide rows
 * in every leg, so it refreshes all of them; `null` means the frame refreshes
 * no mirror leg (a `notification` frame goes to the notification sync instead,
 * and an unknown kind goes nowhere).
 */
export function legsForFrame(frame: FeedFrame): readonly CollabRefreshLeg[] | null {
  if (frame.kind === "resync") return ALL_COLLAB_REFRESH_LEGS
  if (frame.kind !== "invalidate") return null
  switch (frame.entity) {
    case "issue":
    case "issue_event":
      return ["issues"]
    case "plan":
    case "run":
      return ["activity"]
    case "workspace":
      return ["workspaces"]
    case "membership":
      return ALL_COLLAB_REFRESH_LEGS
    // An `access_request`, `access_review`, `run_grant` or `invitation` is mirrored nowhere: its
    // readers hear the access signal.
    default:
      return null
  }
}

/** What a frame says about which rows changed; `undefined` when it does not. */
export function rowScopeForFrame(frame: FeedFrame): CollabRowScope | undefined {
  if (frame.kind === "resync") return { full: true }
  if (frame.kind !== "invalidate" || !frame.workspaceId) return undefined
  return frame.entity === "membership" ? undefined : { workspaceIds: [frame.workspaceId] }
}

const isRowLeg = (leg: CollabRefreshLeg) => leg !== "workspaces"

/**
 * The union of what a batch of frames said about changed rows. One frame that
 * cannot name its workspace widens the whole batch, and a known gap outranks
 * both.
 */
class RowScopeCollector {
  private full = false
  private anywhere = false
  private readonly workspaceIds = new Set<string>()

  get empty(): boolean {
    return !this.full && !this.anywhere && this.workspaceIds.size === 0
  }

  add(scope: CollabRowScope | undefined): void {
    if (scope?.full) this.full = true
    else if (scope?.workspaceIds) for (const id of scope.workspaceIds) this.workspaceIds.add(id)
    else this.anywhere = true
  }

  /** The collected scope, `undefined` when nothing narrows it. Starts over. */
  take(): CollabRowScope | undefined {
    const scope: CollabRowScope | undefined = this.full
      ? { full: true }
      : this.anywhere || this.workspaceIds.size === 0
        ? undefined
        : { workspaceIds: [...this.workspaceIds] }
    this.full = false
    this.anywhere = false
    this.workspaceIds.clear()
    return scope
  }
}

/** Parse one text frame; anything malformed or unknown is `null`. */
export function parseFeedFrame(data: string): FeedFrame | null {
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    return null
  }
  if (!value || typeof value !== "object") return null
  const frame = value as Record<string, unknown>
  switch (frame.kind) {
    case "resync":
      return { kind: "resync" }
    case "notification":
      return typeof frame.recipientUserId === "string" && typeof frame.seq === "number"
        ? { kind: "notification", recipientUserId: frame.recipientUserId, seq: frame.seq }
        : null
    case "invalidate":
      return typeof frame.entity === "string" && typeof frame.id === "string"
        ? (frame as unknown as FeedFrame)
        : null
    default:
      return null
  }
}

export function feedReconnectDelay(attempt: number): number {
  return Math.min(FEED_RECONNECT_MAX_MS, FEED_RECONNECT_BASE_MS * 2 ** Math.max(0, attempt))
}

/**
 * What the feed tells the notification sync (ADR-0207): a `notification` frame
 * arrived, or the socket (re)connected and anything sent while it was down has
 * to be pulled.
 */
export type CollabNotificationSignal =
  { reason: "frame"; recipientUserId: string; seq: number } | { reason: "connected" }

/**
 * What the feed tells a page that reads people, seats or access straight from
 * the server and so is not woken by the mirror: who or what changed, or that
 * frames may have been lost and anything may have.
 */
export type CollabAccessSignal =
  | {
      reason: "changed"
      entity:
        "membership" | "workspace" | "access_request" | "access_review" | "run_grant" | "invitation"
      workspaceId?: string
      userId?: string
    }
  | { reason: "gap" }

/**
 * What the feed tells a reader of shared comments, which no mirror holds: one
 * landed on this issue, or frames may have been missed and one may have on any.
 */
export type CollabIssueCommentSignal = { reason: "changed"; issueId: string } | { reason: "gap" }

/** One signal, by profile. A throwing subscriber never stops the rest. */
function createProfileSignal<T>() {
  const byProfile = new Map<string, Set<(signal: T) => void>>()
  return {
    subscribe(localAccountId: string, listener: (signal: T) => void): () => void {
      let listeners = byProfile.get(localAccountId)
      if (!listeners) {
        listeners = new Set()
        byProfile.set(localAccountId, listeners)
      }
      listeners.add(listener)
      return () => {
        const current = byProfile.get(localAccountId)
        if (!current) return
        current.delete(listener)
        if (current.size === 0) byProfile.delete(localAccountId)
      }
    },
    publish(localAccountId: string, signal: T): void {
      for (const listener of [...(byProfile.get(localAccountId) ?? [])]) {
        try {
          listener(signal)
        } catch (error) {
          log.warn("collab feed: a subscriber threw", { error: String(error) })
        }
      }
    },
  }
}

const notificationSignal = createProfileSignal<CollabNotificationSignal>()
const accessSignal = createProfileSignal<CollabAccessSignal>()
const issueCommentSignal = createProfileSignal<CollabIssueCommentSignal>()

/**
 * Hear this profile's notification signals. The feed and the notification sync
 * are installed independently (each rebinds on its own), so they meet here
 * rather than through a reference one holds to the other.
 */
export const subscribeCollabNotificationSignals = notificationSignal.subscribe
export const publishCollabNotificationSignal = notificationSignal.publish

/** Hear that somebody's access, or a workspace, changed in this profile's org. */
export const subscribeCollabAccessSignals = accessSignal.subscribe
export const publishCollabAccessSignal = accessSignal.publish

/** Hear which shared issue a comment landed on. */
export const subscribeCollabIssueCommentSignals = issueCommentSignal.subscribe
export const publishCollabIssueCommentSignal = issueCommentSignal.publish

interface FeedTarget {
  client: CollabClient
  orgId: string
  userId?: string
}

export interface CollabFeedDeps {
  /** Resolve the client and org; defaults to the refresh's own resolution. */
  resolve?: () => Promise<FeedTarget | null>
  /** Refresh the given legs; defaults to `refreshCollabPlaneQuietly`. */
  refreshLegs?: (
    localAccountId: string,
    legs: readonly CollabRefreshLeg[],
    rosterWorkspaceIds?: string[],
    rows?: CollabRowScope
  ) => Promise<RefreshCollabPlaneResult | null>
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
  refreshDeps?: Omit<RefreshCollabPlaneDeps, "legs" | "localAccountId">
  /**
   * Where notification signals go (ADR-0207); defaults to
   * {@link publishCollabNotificationSignal} for this profile.
   */
  onNotification?: (signal: CollabNotificationSignal) => void
}

/**
 * Keep this profile's change feed connected until the returned function is
 * called. Safe to call when collaboration is not configured: it resolves to
 * nothing and the poll carries on alone.
 */
export function installCollabFeed(localAccountId: string, deps: CollabFeedDeps = {}): () => void {
  const setTimer = deps.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms))
  const clearTimer =
    deps.clearTimeout ??
    ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>))
  const resolve =
    deps.resolve ??
    (async () => {
      const resolved = await resolveCollabClient({ ...deps.refreshDeps, localAccountId })
      return resolved.status === "ready"
        ? {
            client: resolved.client,
            orgId: resolved.binding.orgId,
            userId: resolved.binding.userId,
          }
        : null
    })
  const onNotification =
    deps.onNotification ??
    ((signal: CollabNotificationSignal) => publishCollabNotificationSignal(localAccountId, signal))
  const refreshLegs =
    deps.refreshLegs ??
    ((id, legs, rosterWorkspaceIds, rows) =>
      refreshCollabPlaneQuietly({
        ...deps.refreshDeps,
        localAccountId: id,
        legs: [...legs],
        rosterWorkspaceIds,
        rows,
      }))

  let stopped = false
  let socket: PlatformWebSocket | null = null
  let connectedBefore = false
  let reconnectTimer: unknown = null
  let coalesceTimer: unknown = null
  let retryTimer: unknown = null
  let attempt = 0
  let retryAttempt = 0
  const pending = new Set<CollabRefreshLeg>()
  // A full workspace refresh dominates scoped seat updates in the same batch.
  let rosterScope: Set<string> | null = new Set()
  const rowScope = new RowScopeCollector()
  let draining: Promise<void> | null = null

  // Keep failures out of the live frame queue until their backoff expires.
  const retryLegs = new Set<CollabRefreshLeg>()
  let retryRosters: Set<string> | null = new Set()
  const retryRows = new RowScopeCollector()
  const scheduleFailedLegRetry = (
    failedLegs: readonly CollabRefreshLeg[],
    rosters?: string[],
    rows?: CollabRowScope
  ) => {
    if (stopped || failedLegs.length === 0) return
    for (const leg of failedLegs) retryLegs.add(leg)
    if (failedLegs.some(isRowLeg)) retryRows.add(rows)
    if (failedLegs.includes("workspaces")) {
      if (!rosters) retryRosters = null
      else for (const id of rosters) retryRosters?.add(id)
    }
    if (retryTimer !== null) return
    const delay = feedReconnectDelay(retryAttempt)
    retryAttempt += 1
    retryTimer = setTimer(() => {
      retryTimer = null
      if (stopped) return
      if (retryRosters === null) rosterScope = null
      else for (const id of retryRosters) rosterScope?.add(id)
      for (const leg of retryLegs) pending.add(leg)
      if (!retryRows.empty) rowScope.add(retryRows.take())
      retryLegs.clear()
      retryRosters = new Set()
      invalidate([])
    }, delay)
  }

  const drain = async () => {
    while (pending.size > 0 && !stopped) {
      // A refresh that started before these frames may predate the changes
      // they announce, so wait it out and then run one of our own.
      const running = collabRefreshInFlight(localAccountId)
      if (running) {
        await running.catch(() => null)
        continue
      }
      const legs = [...pending]
      // A retry timer may fire while this unrelated refresh is in flight.
      const waitingForRetry = retryTimer !== null
      const rosters = rosterScope?.size ? [...rosterScope] : undefined
      const rows = rowScope.take()
      rosterScope = new Set()
      pending.clear()
      try {
        const result = await requestCollabRefresh(localAccountId, (id) =>
          rows
            ? refreshLegs(id, legs, rosters, rows)
            : rosters
              ? refreshLegs(id, legs, rosters)
              : refreshLegs(id, legs)
        )
        if (result === null) {
          scheduleFailedLegRetry(legs, rosters, rows)
          break
        }
        if (result.status === "partial" && result.failedLegs && result.failedLegs.length > 0) {
          scheduleFailedLegRetry(result.failedLegs, rosters, rows)
          break
        }
        if (!waitingForRetry) retryAttempt = 0
      } catch {
        scheduleFailedLegRetry(legs, rosters, rows)
        break
      }
    }
  }

  const invalidate = (
    legs: readonly CollabRefreshLeg[],
    peerWorkspace?: string,
    rows?: CollabRowScope
  ) => {
    if (legs.some(isRowLeg)) rowScope.add(rows)
    if (peerWorkspace) rosterScope?.add(peerWorkspace)
    else if (legs.includes("workspaces")) rosterScope = null
    for (const leg of legs) pending.add(leg)
    if (coalesceTimer !== null) return
    coalesceTimer = setTimer(() => {
      coalesceTimer = null
      if (draining) return
      draining = drain().finally(() => {
        draining = null
        // Frames that arrived during the last pass started no timer of their
        // own while `draining` was set; pick them up now.
        if (pending.size > 0 && !stopped) invalidate([])
      })
    }, FEED_COALESCE_MS)
  }

  const scheduleReconnect = () => {
    if (stopped) return
    const delay = feedReconnectDelay(attempt)
    attempt += 1
    reconnectTimer = setTimer(() => {
      reconnectTimer = null
      void connect()
    }, delay)
  }

  const onClosed = () => {
    socket = null
    setCollabFeedLive(localAccountId, false)
    if (stopped) return
    scheduleReconnect()
  }

  const connect = async () => {
    if (stopped) return
    let target: FeedTarget | null
    try {
      target = await resolve()
    } catch (error) {
      log.warn("collab feed: could not resolve the plane", { error: String(error) })
      scheduleReconnect()
      return
    }
    if (!target || stopped) return
    try {
      const opened = await target.client.openWorkspaceFeed(target.orgId, {
        onMessage: (data) => {
          const frame = parseFeedFrame(data)
          if (!frame) return
          if (frame.kind === "notification") {
            onNotification({
              reason: "frame",
              recipientUserId: frame.recipientUserId,
              seq: frame.seq,
            })
            return
          }
          if (frame.kind === "invalidate" && frame.entity === "file_sharing_policy") {
            // No mirror holds it: the policy cache does (ADR-0222).
            invalidateOrgFileSharingPolicy({ localAccountId, orgId: target.orgId }, frame.revision)
            return
          }
          if (frame.kind === "resync") {
            publishCollabAccessSignal(localAccountId, { reason: "gap" })
            publishCollabIssueCommentSignal(localAccountId, { reason: "gap" })
          } else if (frame.entity === "issue_event") {
            publishCollabIssueCommentSignal(localAccountId, {
              reason: "changed",
              issueId: frame.id,
            })
          } else if (
            frame.entity === "membership" ||
            frame.entity === "workspace" ||
            frame.entity === "access_request" ||
            frame.entity === "access_review" ||
            frame.entity === "run_grant" ||
            frame.entity === "invitation"
          ) {
            publishCollabAccessSignal(localAccountId, {
              reason: "changed",
              entity: frame.entity,
              ...(frame.workspaceId ? { workspaceId: frame.workspaceId } : {}),
              ...(frame.userId ? { userId: frame.userId } : {}),
            })
          }
          if (
            frame.kind === "invalidate" &&
            frame.entity === "membership" &&
            frame.workspaceId &&
            frame.userId &&
            target.userId &&
            frame.userId !== target.userId
          ) {
            invalidate(["workspaces"], frame.workspaceId)
            return
          }
          const legs = legsForFrame(frame)
          if (legs) invalidate(legs, undefined, rowScopeForFrame(frame))
        },
        onClose: onClosed,
      })
      if (stopped) {
        void opened.close()
        return
      }
      socket = opened
      attempt = 0
      setCollabFeedLive(localAccountId, true)
      onNotification({ reason: "connected" })
      // A comment posted between a reader's read and this subscription reached
      // nobody, on the first connection as much as on a later one.
      publishCollabIssueCommentSignal(localAccountId, { reason: "gap" })
      if (connectedBefore) publishCollabAccessSignal(localAccountId, { reason: "gap" })
      // The server subscribes the socket before it answers the upgrade, so a
      // refresh that starts now leaves no gap: a change is either in what it
      // reads or in a frame. After a drop, frames are known to be lost.
      invalidate(ALL_COLLAB_REFRESH_LEGS, undefined, connectedBefore ? { full: true } : undefined)
      connectedBefore = true
    } catch (error) {
      if (error instanceof CollabError && error.status === 404) {
        // No feed on this server: poll, and do not ask again this session.
        log.info("collab feed: server has no change feed; polling only")
        return
      }
      log.warn("collab feed: connect failed", { error: String(error) })
      scheduleReconnect()
    }
  }

  void connect()

  return () => {
    stopped = true
    setCollabFeedLive(localAccountId, false)
    if (reconnectTimer !== null) clearTimer(reconnectTimer)
    if (retryTimer !== null) clearTimer(retryTimer)
    if (coalesceTimer !== null) clearTimer(coalesceTimer)
    retryLegs.clear()
    retryRosters?.clear()
    pending.clear()
    const open = socket
    socket = null
    if (open) void open.close()
  }
}
