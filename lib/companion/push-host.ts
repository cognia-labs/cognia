"use client"

import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"
import type { NotificationRecord } from "@/types/notifications"
import type { CompanionCredentialBook, CompanionHostRecord } from "./credential-book/types"

/**
 * Which paired Host a tapped push belongs to.
 *
 * A phone paired with several Hosts gets pushes from each of them, but only one
 * Host is selected at a time. Every delivery carries, under
 * {@link PUSH_DEVICE_ID_KEY}, the device id the sending Host issued this phone
 * at pairing (stamped Host-side by `PushTokenRegistry::dispatch_to_device`,
 * `crates/cognia-companion-bus/src/push.rs`). The phone keeps one such id per
 * pairing (`CompanionHostRecord.deviceId`), so a tap can be matched to its Host:
 * opened as is on the selected Host, opened after switching to another paired
 * Host, or refused when no pairing of this account carries that id any more,
 * instead of opening the session id or link on a Host that never had it.
 *
 * A push without the key (a Host from before it was stamped) opens as before.
 */

/** The push data key naming the device the push was delivered to. */
export const PUSH_DEVICE_ID_KEY = "deviceId"

/** How long a tap that arrived while the account was locked waits for the unlock. */
export const PUSH_TAP_UNLOCK_WAIT_MS = 2 * 60_000

/** The device id a push was addressed to, when it names one. */
export function pushDeviceIdOf(data: Record<string, unknown> | undefined): string | null {
  const value = data?.[PUSH_DEVICE_ID_KEY]
  return typeof value === "string" && value.length > 0 ? value : null
}

export type PushHostMatch =
  /** The selected Host issued that device id. */
  | { kind: "current" }
  /** Another Host this account paired issued it. */
  | { kind: "other"; host: CompanionHostRecord }
  /** No pairing of this account carries it: the Host was removed, or it belongs to another account. */
  | { kind: "unpaired" }
  /** Several non-selected pairings carry it, so the tap cannot say which one is meant. */
  | { kind: "ambiguous" }

/** Match a device id against the pairings of one local account. */
export async function matchPushHost(
  deviceId: string,
  localAccountId: string,
  book: Pick<CompanionCredentialBook, "list" | "getActive">
): Promise<PushHostMatch> {
  const [hosts, active] = await Promise.all([
    book.list(localAccountId),
    book.getActive(localAccountId),
  ])
  if (active?.deviceId === deviceId) return { kind: "current" }
  const matches = hosts.filter((host) => host.deviceId === deviceId)
  if (matches.length === 0) return { kind: "unpaired" }
  if (matches.length > 1) return { kind: "ambiguous" }
  return { kind: "other", host: matches[0] }
}

export interface PushHostTapDeps {
  /** The local account whose pairings the phone uses; null while it is locked. */
  localAccountId(): string | null
  /** Called on every account profile change (an unlock among them); returns an unsubscribe. */
  subscribeAccount(listener: () => void): () => void
  book: Pick<CompanionCredentialBook, "list" | "getActive">
  /**
   * Settles once the boot's own Host start has. A switch started while the boot
   * is still starting the previously selected Host would share its restart and
   * end up bound to that Host.
   */
  bootSettled: Promise<void>
  switchHost(input: { localAccountId: string; hostId: string }): Promise<unknown>
  /** Aborted when the tap no longer matters: a newer tap, or the app's lifecycle ended. */
  signal: AbortSignal
  unlockWaitMs?: number
}

export type PushHostTapOutcome =
  /** Already on the Host that sent it: open the target. */
  | { kind: "open" }
  /** Switched to the Host that sent it: open the target there. */
  | { kind: "switched"; label: string }
  | { kind: "unpaired" }
  | { kind: "ambiguous" }
  /** The pairings could not be read, or the switch failed; the target stays closed. */
  | { kind: "failed"; label?: string; error: unknown }
  /** Superseded, or the account stayed locked: nothing to do and nothing to say. */
  | { kind: "dropped" }

function waitForLocalAccount(deps: PushHostTapDeps): Promise<string | null> {
  const now = deps.localAccountId()
  if (now || deps.signal.aborted) return Promise.resolve(now)
  return new Promise((resolve) => {
    let settled = false
    const finish = (localAccountId: string | null) => {
      if (settled) return
      settled = true
      unsubscribe()
      clearTimeout(timer)
      deps.signal.removeEventListener("abort", onAbort)
      resolve(localAccountId)
    }
    const onAbort = () => finish(null)
    const unsubscribe = deps.subscribeAccount(() => {
      const localAccountId = deps.localAccountId()
      if (localAccountId) finish(localAccountId)
    })
    const timer = setTimeout(() => finish(null), deps.unlockWaitMs ?? PUSH_TAP_UNLOCK_WAIT_MS)
    deps.signal.addEventListener("abort", onAbort)
  })
}

/**
 * Bring the phone onto the Host a tapped push came from. The caller opens the
 * push's target only on `open` or `switched`.
 */
export async function routePushTapToItsHost(
  deviceId: string,
  deps: PushHostTapDeps
): Promise<PushHostTapOutcome> {
  const localAccountId = await waitForLocalAccount(deps)
  if (!localAccountId || deps.signal.aborted) return { kind: "dropped" }

  let match: PushHostMatch
  try {
    match = await matchPushHost(deviceId, localAccountId, deps.book)
    if (match.kind === "other") {
      await deps.bootSettled
      if (deps.signal.aborted) return { kind: "dropped" }
      // The boot, or a switch the person made meanwhile, may have selected it already.
      match = await matchPushHost(deviceId, localAccountId, deps.book)
    }
  } catch (error) {
    return deps.signal.aborted ? { kind: "dropped" } : { kind: "failed", error }
  }
  if (deps.signal.aborted || deps.localAccountId() !== localAccountId) return { kind: "dropped" }
  if (match.kind === "current") return { kind: "open" }
  if (match.kind !== "other") return match

  const { host } = match
  try {
    await deps.switchHost({ localAccountId, hostId: host.hostId })
  } catch (error) {
    return deps.signal.aborted ? { kind: "dropped" } : { kind: "failed", label: host.label, error }
  }
  if (deps.signal.aborted || deps.localAccountId() !== localAccountId) return { kind: "dropped" }
  return { kind: "switched", label: host.label }
}

/**
 * Where a push's Notification Center record keeps the device id the push was
 * addressed to (`NotificationRecord.meta`). The record lands in whichever
 * Host's center is open when the push arrives, so opening it later goes
 * through the same check as a tap.
 */
export const PUSH_DEVICE_META_KEY = "pushDeviceId"

/** The `meta` a push's Notification Center record carries; undefined without a device id. */
export function pushDeviceMeta(
  data: Record<string, unknown> | undefined
): { [PUSH_DEVICE_META_KEY]: string } | undefined {
  const deviceId = pushDeviceIdOf(data)
  return deviceId ? { [PUSH_DEVICE_META_KEY]: deviceId } : undefined
}

/** The device id a recorded push names, when it names one. */
export function recordedPushDeviceId(meta: Record<string, unknown> | undefined): string | null {
  const value = meta?.[PUSH_DEVICE_META_KEY]
  return typeof value === "string" && value.length > 0 ? value : null
}

/** Opens `open` on the Host that issued `deviceId` (or reports why it cannot). */
export type PushTapRouter = (deviceId: string, open: () => void) => void

let pushTapRouter: PushTapRouter | null = null

/**
 * Install the shell's tap routing; the phone's boot provider does, with the
 * checks of {@link routePushTapToItsHost}. Returns the uninstall.
 */
export function registerPushTapRouter(router: PushTapRouter): () => void {
  pushTapRouter = router
  return () => {
    if (pushTapRouter === router) pushTapRouter = null
  }
}

/**
 * Open what a push carried on the Host that sent it. Without a device id (an
 * older Host), or where no shell routes taps (the desktop, a browser), it
 * opens at once.
 */
export function openOnPushHost(deviceId: string | null, open: () => void): void {
  if (!deviceId || !pushTapRouter) {
    open()
    return
  }
  pushTapRouter(deviceId, open)
}

/** Route before acknowledging the row. A switch replaces the center's backing
 * database, so the old id must never be marked in the new Host's feed. */
export function openNotificationRecord(
  record: Pick<NotificationRecord, "id" | "href" | "meta">,
  markRead: (id: string) => Promise<void>,
  navigate: (href: string) => void
): void {
  const { id, href, meta } = record
  const owner = getRuntimeTargetScopeKey()
  openOnPushHost(href ? recordedPushDeviceId(meta) : null, () => {
    if (getRuntimeTargetScopeKey() === owner) void markRead(id)
    if (href) navigate(href)
  })
}
