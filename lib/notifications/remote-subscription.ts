/**
 * Remote-host notification ingest (ADR-0042 + spec
 * `docs/superpowers/specs/2026-08-16-scheduler-host-neutral-design.md`, E).
 *
 * A headless cognia-server has no toast, no OS notification and no push
 * fan-out of its own; when its brain calls `notify()` the interruptive
 * channels are collapsed into `remote_notification_publish`, which broadcasts a
 * `notification://remote` frame on the events plane. This module is the
 * receiving half: any client whose transport reaches that host — a paired
 * phone, a cloud-companion browser, or a desktop currently driving the remote
 * host (ADR-0082) — subscribes to the channel and files each frame into its
 * OWN Notification Center through the normal `notify()` pipeline, so local
 * preferences, DND, dedupe and the toast/OS channels all apply as if the
 * event had happened locally.
 *
 * Idempotent per transport: frames are keyed by `remote:<host>:<id>` so a
 * replayed frame after a reconnect coalesces onto the same record.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import {
  NOTIFICATION_SOURCES,
  type NotificationLevel,
  type NotificationSource,
} from "@/types/notifications"
import { COALESCE_UNTIL_ARCHIVED } from "./dedup"
import { notify } from "./runtime"
import { isResyncNotice, remoteEventResyncCoordinator } from "@/lib/tauri/resync-coordinator"
import * as transportInstance from "@/lib/tauri/transport-instance"
import type { Transport } from "@/lib/tauri/transport-types"
import {
  getActiveRemoteTransport,
  subscribeActiveRemoteTransport,
} from "@/lib/tauri/transport-routing"
import { detectHostProfile } from "@/lib/platform/capabilities"

export const REMOTE_NOTIFICATION_CHANNEL = "notification://remote"

const KNOWN_SOURCES: ReadonlySet<string> = new Set<string>(NOTIFICATION_SOURCES)
const KNOWN_LEVELS: ReadonlySet<string> = new Set<NotificationLevel>([
  "info",
  "success",
  "warning",
  "error",
  "critical",
])

const transportHostKeys = new WeakMap<object, string>()
let nextTransportHostSeq = 0

/**
 * Derive a stable, Host-specific dedupe namespace for a remote `Transport` so
 * switching between two remote Hosts never collides on one shared key (N04).
 */
export function deriveRemoteHostKey(target: unknown, fallbackPrefix = "remote-host"): string {
  if (!target || typeof target !== "object") return fallbackPrefix
  const candidate = target as {
    hostKey?: unknown
    getHostId?: () => string | null | undefined
    getBaseUrl?: () => string | null | undefined
  }
  if (typeof candidate.hostKey === "string" && candidate.hostKey.trim().length > 0) {
    return candidate.hostKey.trim()
  }
  const hostId = typeof candidate.getHostId === "function" ? candidate.getHostId() : null
  if (typeof hostId === "string" && hostId.trim().length > 0) {
    return `${fallbackPrefix}:${hostId.trim()}`
  }
  const baseUrl = typeof candidate.getBaseUrl === "function" ? candidate.getBaseUrl() : null
  if (typeof baseUrl === "string" && baseUrl.trim().length > 0) {
    return `${fallbackPrefix}:${baseUrl.trim()}`
  }
  let assigned = transportHostKeys.get(target)
  if (!assigned) {
    nextTransportHostSeq += 1
    assigned = `${fallbackPrefix}-${nextTransportHostSeq}`
    transportHostKeys.set(target, assigned)
  }
  return assigned
}

export interface RemoteNotificationFrame {
  id: string
  title: string
  body?: string
  level?: string
  href?: string | null
  source?: string | null
  createdAt?: number
}

/** Runtime validation of an inbound frame; returns null for junk. */
export function parseRemoteNotificationFrame(raw: unknown): RemoteNotificationFrame | null {
  if (!raw || typeof raw !== "object") return null
  const frame = raw as Record<string, unknown>
  if (typeof frame.id !== "string" || frame.id.length === 0) return null
  if (typeof frame.title !== "string" || frame.title.trim().length === 0) return null
  return {
    id: frame.id,
    title: frame.title,
    body: typeof frame.body === "string" ? frame.body : undefined,
    level: typeof frame.level === "string" ? frame.level : undefined,
    href: typeof frame.href === "string" ? frame.href : null,
    source: typeof frame.source === "string" ? frame.source : null,
    createdAt: typeof frame.createdAt === "number" ? frame.createdAt : undefined,
  }
}

export interface RemoteNotificationIngestOptions {
  /** Stable label of the host the frame came from (dedupe scope). */
  hostKey: string
  /** Import quietly to Notification Center only (used on initial backlog seed). */
  quiet?: boolean
  notifyFn?: typeof notify
  storage?: Pick<Storage, "getItem" | "setItem"> | null
}

const REMOTE_CURSOR_STORAGE_PREFIX = "cognia:remote-notifications:cursor:"
const MAX_CATCH_UP_PAGES = 10
const CATCH_UP_PAGE_SIZE = 100

function defaultCursorStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    if (typeof localStorage !== "undefined" && typeof localStorage.getItem === "function") {
      return localStorage
    }
  } catch {
    // Restricted storage environment.
  }
  return null
}

export function loadRemoteNotificationCursor(
  hostKey: string,
  storage: Pick<Storage, "getItem"> | null = defaultCursorStorage()
): number | undefined {
  if (!storage) return undefined
  try {
    const raw = storage.getItem(`${REMOTE_CURSOR_STORAGE_PREFIX}${hostKey}`)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as { sinceCreatedAt?: unknown }
    return typeof parsed?.sinceCreatedAt === "number" &&
      Number.isFinite(parsed.sinceCreatedAt) &&
      parsed.sinceCreatedAt >= 0
      ? Math.floor(parsed.sinceCreatedAt)
      : undefined
  } catch {
    return undefined
  }
}

export function advanceRemoteNotificationCursor(
  hostKey: string,
  createdAt: number | undefined,
  storage: Pick<Storage, "getItem" | "setItem"> | null = defaultCursorStorage()
): void {
  if (!storage || typeof createdAt !== "number" || !Number.isFinite(createdAt) || createdAt < 0) {
    return
  }
  const next = Math.floor(createdAt)
  const prev = loadRemoteNotificationCursor(hostKey, storage)
  if (prev !== undefined && next <= prev) return
  try {
    storage.setItem(
      `${REMOTE_CURSOR_STORAGE_PREFIX}${hostKey}`,
      JSON.stringify({ sinceCreatedAt: next })
    )
  } catch {
    // Storage quota or private-mode refusal is non-fatal.
  }
}

/** Missed notifications are read from the saved cursor, so the stream need not wait for them. */
const KEEPS_OWN_CURSOR = { optional: true } as const

function isResyncNoticeForNotifications(raw: unknown): boolean {
  if (!isResyncNotice(raw)) return false
  if (!Array.isArray(raw.domains) || raw.domains.length === 0) return true
  return raw.domains.some((d) => d === "*" || d === "notification")
}

interface RemoteNotificationListPage {
  items?: unknown[]
  nextPageToken?: unknown
}

export interface PullRemoteNotificationsOptions {
  transport: Partial<Pick<Transport, "call">>
  hostKey: string
  notifyFn?: typeof notify
  storage?: Pick<Storage, "getItem" | "setItem"> | null
  signal?: AbortSignal
  /** When true and no prior cursor exists, file backlog into Center without toast/OS banners. */
  quietIfUnseeded?: boolean
}

const catchUpInFlight = new Map<string, Promise<number>>()

/**
 * Catch up retained `notification://remote` frames via `remote_notification_list`
 * when an offline gap exceeds the 24h / 10,000-frame EventBus replay window or
 * a Host restarts (`resync_required`, N12).
 */
export async function pullRemoteNotifications(
  options: PullRemoteNotificationsOptions
): Promise<number> {
  if (typeof options.transport?.call !== "function" || options.signal?.aborted) return 0
  const inFlightKey = options.hostKey
  const existing = catchUpInFlight.get(inFlightKey)
  if (existing) return existing

  const task = (async (): Promise<number> => {
    const storage = options.storage === undefined ? defaultCursorStorage() : options.storage
    const initialCursor = loadRemoteNotificationCursor(options.hostKey, storage)
    const quiet = Boolean(options.quietIfUnseeded && initialCursor === undefined)
    let pageToken: string | undefined
    let delivered = 0
    let maxCreatedAt = initialCursor

    for (let pageIndex = 0; pageIndex < MAX_CATCH_UP_PAGES; pageIndex += 1) {
      if (options.signal?.aborted) return delivered
      let response: RemoteNotificationListPage
      try {
        response = await options.transport.call!<RemoteNotificationListPage>(
          "remote_notification_list",
          {
            ...(initialCursor !== undefined ? { sinceCreatedAt: initialCursor } : {}),
            pageSize: CATCH_UP_PAGE_SIZE,
            ...(pageToken ? { pageToken } : {}),
          }
        )
      } catch {
        // Older Hosts without `remote_notification_list` or transient network errors degrade gracefully.
        return delivered
      }
      if (options.signal?.aborted || !response || !Array.isArray(response.items)) break

      for (const item of response.items) {
        if (options.signal?.aborted) return delivered
        const parsed = parseRemoteNotificationFrame(item)
        if (!parsed) continue
        await ingestRemoteNotification(parsed, {
          hostKey: options.hostKey,
          quiet,
          notifyFn: options.notifyFn,
          storage,
        })
        delivered += 1
        if (parsed.createdAt !== undefined) {
          maxCreatedAt =
            maxCreatedAt === undefined ? parsed.createdAt : Math.max(maxCreatedAt, parsed.createdAt)
        }
      }

      if (typeof response.nextPageToken === "string" && response.nextPageToken.length > 0) {
        pageToken = response.nextPageToken
      } else {
        break
      }
    }

    if (!options.signal?.aborted && maxCreatedAt !== undefined) {
      advanceRemoteNotificationCursor(options.hostKey, maxCreatedAt, storage)
    }
    return delivered
  })().finally(() => {
    if (catchUpInFlight.get(inFlightKey) === task) {
      catchUpInFlight.delete(inFlightKey)
    }
  })

  catchUpInFlight.set(inFlightKey, task)
  return task
}

/** File one remote frame into the local center. Exported for tests. */
export async function ingestRemoteNotification(
  raw: unknown,
  options: RemoteNotificationIngestOptions
): Promise<string | null> {
  const frame = parseRemoteNotificationFrame(raw)
  if (!frame) return null
  const source: NotificationSource = KNOWN_SOURCES.has(frame.source ?? "")
    ? (frame.source as NotificationSource)
    : "system"
  const level: NotificationLevel = KNOWN_LEVELS.has(frame.level ?? "")
    ? (frame.level as NotificationLevel)
    : "info"
  const doNotify = options.notifyFn ?? notify
  const body = frame.body && frame.body !== frame.title ? frame.body : undefined
  const href =
    frame.href && frame.href.startsWith("/") && !frame.href.startsWith("//")
      ? frame.href
      : undefined
  const id = await doNotify(
    {
      source,
      level,
      title: frame.title,
      body,
      href,
      dedupeKey: `remote:${options.hostKey}:${frame.id}`,
      coalesceWindowMs: COALESCE_UNTIL_ARCHIVED,
      operationKey: `remote:${options.hostKey}:${frame.id}:${frame.createdAt ?? ""}:${level}:${frame.title}:${body ?? ""}`,
      groupKey: `remote:${options.hostKey}`,
      // Local fan-out only — never re-publish a remote frame back to a host or IM.
      channels: options.quiet ? ["center"] : ["center", "toast", "os"],
      disallowChannels: options.quiet ? ["toast", "os", "push", "im"] : ["push", "im"],
    },
    {
      personalContext: personalSinkHost.unverifiedPersonalSinkContext(
        "lib/notifications/remote-subscription.ts"
      ),
    }
  )
  const storage = options.storage === undefined ? defaultCursorStorage() : options.storage
  advanceRemoteNotificationCursor(options.hostKey, frame.createdAt, storage)
  return id
}

export interface RemoteNotificationSubscriptionDeps {
  /** Transport to subscribe on; defaults to the process-wide one. */
  transport?: Pick<Transport, "subscribe"> & Partial<Pick<Transport, "call">>
  hostKey?: string
  notifyFn?: typeof notify
  storage?: Pick<Storage, "getItem" | "setItem"> | null
}

/**
 * Subscribe `transport` to `notification://remote` and ingest every frame,
 * catching up via `remote_notification_list` when `resync_required` fires or a
 * persisted cursor shows prior activity before an app restart (N12).
 */
export function subscribeRemoteNotifications(
  deps: RemoteNotificationSubscriptionDeps = {}
): () => void {
  const activeTransport = deps.transport ?? transportInstance.transport
  const hostKey = deps.hostKey ?? deriveRemoteHostKey(activeTransport, "paired-host")
  if (!activeTransport || typeof activeTransport.subscribe !== "function") return () => undefined
  const abortController = new AbortController()
  const storage = deps.storage === undefined ? defaultCursorStorage() : deps.storage
  const catchUp = (quietIfUnseeded: boolean) => {
    void pullRemoteNotifications({
      transport: activeTransport,
      hostKey,
      notifyFn: deps.notifyFn,
      storage,
      signal: abortController.signal,
      quietIfUnseeded,
    }).catch(() => undefined)
  }

  let unsubscribeStream: (() => void) | null = null
  try {
    unsubscribeStream = activeTransport.subscribe<unknown>(
      REMOTE_NOTIFICATION_CHANNEL,
      (payload) => {
        if (isResyncNoticeForNotifications(payload)) {
          catchUp(true)
          return
        }
        void ingestRemoteNotification(payload, {
          hostKey,
          notifyFn: deps.notifyFn,
          storage,
        }).catch(() => undefined)
      }
    )
  } catch {
    abortController.abort()
    return () => undefined
  }

  // If this client already holds a saved cursor for `hostKey` (e.g. cold app
  // restart after >24h offline where in-memory WS seq reset to 0), catch up missed frames.
  if (
    typeof activeTransport.call === "function" &&
    loadRemoteNotificationCursor(hostKey, storage) !== undefined
  ) {
    catchUp(false)
  }

  return () => {
    abortController.abort()
    unsubscribeStream?.()
  }
}

/**
 * Install the remote-notification listener for this client:
 *
 *   - `cloud-companion` / `mobile-companion` — binds to the process transport
 *     and automatically re-binds when `setTransport(...)` swaps it (N11).
 *   - `desktop` — subscribes to whichever remote host is active
 *     (`transport-routing`) under a per-Host dedupe namespace (N04).
 *   - `web-standalone` / `headless` — nothing to listen to; no-op.
 *
 * Returns a disposer. Idempotent per call site (call once from an initializer).
 */
export function installRemoteNotificationListener(
  deps: { notifyFn?: typeof notify } = {}
): () => void {
  const profile = detectHostProfile()
  if (profile === "cloud-companion" || profile === "mobile-companion") {
    let current: (() => void) | null = null
    let boundTransport: (Pick<Transport, "subscribe"> & Partial<Pick<Transport, "call">>) | null =
      null
    let boundHostKey = ""
    const bindCompanion = () => {
      const latest = transportInstance.transport
      if (current && boundTransport === latest) return
      current?.()
      boundTransport = latest
      boundHostKey = deriveRemoteHostKey(latest, profile)
      current = subscribeRemoteNotifications({
        transport: latest,
        hostKey: boundHostKey,
        notifyFn: deps.notifyFn,
      })
    }
    bindCompanion()
    let unregisterResync: (() => void) | null = null
    try {
      unregisterResync = remoteEventResyncCoordinator.register(
        "notification",
        async () => {
          if (!boundTransport) return
          await pullRemoteNotifications({
            transport: boundTransport,
            hostKey: boundHostKey,
            notifyFn: deps.notifyFn,
            quietIfUnseeded: true,
          })
        },
        KEEPS_OWN_CURSOR
      )
    } catch {
      // Another caller already registered the domain; `{ type: "resync_required" }` on the channel still runs catch-up.
    }
    const unsubscribeChange =
      typeof transportInstance.onTransportChange === "function"
        ? transportInstance.onTransportChange(bindCompanion)
        : () => undefined
    return () => {
      unregisterResync?.()
      unsubscribeChange()
      current?.()
      current = null
      boundTransport = null
    }
  }
  if (profile !== "desktop") return () => undefined

  let current: (() => void) | null = null
  let activeRemoteRef: Transport | null = null
  let activeHostKey = ""
  const bind = (remote: Transport | null) => {
    current?.()
    current = null
    activeRemoteRef = remote
    if (!remote) return
    activeHostKey = deriveRemoteHostKey(remote, "remote-host")
    current = subscribeRemoteNotifications({
      transport: remote,
      hostKey: activeHostKey,
      notifyFn: deps.notifyFn,
    })
  }
  bind(getActiveRemoteTransport())
  let unregisterResync: (() => void) | null = null
  try {
    unregisterResync = remoteEventResyncCoordinator.register(
      "notification",
      async () => {
        if (!activeRemoteRef) return
        await pullRemoteNotifications({
          transport: activeRemoteRef,
          hostKey: activeHostKey,
          notifyFn: deps.notifyFn,
          quietIfUnseeded: true,
        })
      },
      KEEPS_OWN_CURSOR
    )
  } catch {
    // Domain already registered.
  }
  const unsubscribeRouting = subscribeActiveRemoteTransport((next) => bind(next))
  return () => {
    unregisterResync?.()
    unsubscribeRouting()
    current?.()
    current = null
    activeRemoteRef = null
  }
}
