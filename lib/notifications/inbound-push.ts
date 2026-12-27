// Mobile push → Notification Center bridge (ADR-0042). Wires the previously
// dangling `subscribeToPushNotifications` consumer. Inbound push that arrives
// in the BACKGROUND was already shown by the OS, so we only record it to the
// center (no re-fire). FOREGROUND push is presented natively by Capacitor and
// is also recorded here, without a duplicate toast. Deep-links via the server
// `data.href`. No-op on web/desktop (the Capacitor plugin is absent there and
// `subscribeToPushNotifications` returns a no-op disposer).

import * as personalSinkHost from "@/lib/execution/personal-sink"
import { pushDeviceMeta } from "@/lib/companion/push-host"
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import type { PushDelivery } from "@/lib/push/push-notifications"
import { loggers } from "@cognia/logging"
import { subscribeToPushNotifications } from "@/lib/push/push-notifications"
import {
  NOTIFICATION_LEVELS,
  NOTIFICATION_SOURCES,
  type NotificationChannel,
  type NotificationLevel,
  type NotificationSource,
} from "@/types/notifications"
import { notify } from "./runtime"

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined
}

function knownSource(value: unknown): NotificationSource | undefined {
  const raw = str(value)
  return NOTIFICATION_SOURCES.includes(raw as NotificationSource)
    ? (raw as NotificationSource)
    : undefined
}

function appHref(value: unknown): string | undefined {
  const raw = str(value)
  return raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : undefined
}

/**
 * A tap that carries no title of its own but enough data to stand for a real
 * notification. Android hands an FCM tap that arrived in the background to the
 * app as the message id plus the data payload only — the banner's title and
 * body stay with the OS — so without this the tap opened its target and the
 * Notification Center never heard of it.
 */
export function isUntitledTap(delivery: PushDelivery): boolean {
  if (delivery.foreground || str(delivery.title) || str(delivery.body)) return false
  const data = delivery.data ?? {}
  return Boolean(
    str(data.notificationId) ||
    knownSource(data.source) ||
    appHref(data.href) ||
    str(data.sessionId) ||
    str(data.interruptId) ||
    str(data.conversationKey)
  )
}

export function pushToInput(delivery: PushDelivery, options: { fallbackTitle?: string } = {}) {
  const title =
    str(delivery.title) ??
    str(delivery.body) ??
    (options.fallbackTitle && isUntitledTap(delivery) ? options.fallbackTitle : undefined)
  if (!title) return null // nothing meaningful to show
  const conversationKey = str(delivery.data?.conversationKey)
  const notificationId = str(delivery.data?.notificationId)
  const groupingKey = conversationKey ?? notificationId
  const source = knownSource(delivery.data?.source) ?? "connector"
  const rawLevel = str(delivery.data?.level)
  const level = NOTIFICATION_LEVELS.includes(rawLevel as NotificationLevel)
    ? (rawLevel as NotificationLevel)
    : "info"
  // APNs/FCM presents background delivery, while Capacitor presentationOptions
  // presents foreground delivery. Force center-only (`disallowChannels`) so
  // even `critical` inbound pushes never trigger duplicate toasts or OS banners (N03).
  const channels: NotificationChannel[] = ["center"]
  const href = appHref(delivery.data?.href)
  // The record lands in whichever Host's center is open; the device id the
  // push was addressed to lets opening it later go to the Host that sent it.
  const meta = pushDeviceMeta(delivery.data)
  return {
    source,
    level,
    title,
    body: str(delivery.title) ? str(delivery.body) : undefined,
    href,
    ...(meta ? { meta } : {}),
    channels,
    disallowChannels: ["toast", "os", "push", "im"] as const,
    ...(notificationId ? { operationKey: `push:${notificationId}` } : {}),
    dedupeKey: groupingKey,
    groupKey: groupingKey,
    sourceRef: conversationKey ? { kind: "conversation", id: conversationKey } : undefined,
  }
}

let dispose: (() => Promise<void>) | null = null

export type PushDeliveryObserver = (delivery: PushDelivery) => void

/**
 * What a push is about, read from its ids by whoever owns them. The Host names a
 * source and a page on some channels, the page without the entry on it; what
 * the owner says goes first.
 */
export type PushTopicResolver = (
  data: PushDelivery["data"]
) => { source?: NotificationSource; href?: string } | null

function withTopic(delivery: PushDelivery, topicOf: PushTopicResolver | undefined): PushDelivery {
  const topic = topicOf?.(delivery.data)
  return topic ? { ...delivery, data: { ...delivery.data, ...topic } } : delivery
}

const log = loggers.native

/**
 * Deliveries already handled in this app lifetime, oldest first. A plugin that
 * retains its last event until a listener consumes it, or an intent replayed
 * into the bridge again, would otherwise navigate twice for one tap. Bounded:
 * only a replay close to the original matters.
 */
const recentDeliveries = new Set<string>()
const RECENT_DELIVERY_LIMIT = 200

/**
 * One key per native delivery: its own id, and for a tap the action taken.
 * Receiving a push in the foreground and later tapping it are two deliveries.
 * A delivery with no id at all has nothing stable to compare and is never
 * suppressed.
 */
function deliveryKey(delivery: PushDelivery): string | null {
  const id = str(delivery.id) ?? str(delivery.data?.notificationId)
  if (!id) return null
  return delivery.foreground ? `received:${id}` : `tap:${delivery.actionId ?? "tap"}:${id}`
}

function isRepeatDelivery(delivery: PushDelivery): boolean {
  const key = deliveryKey(delivery)
  if (!key) return false
  if (recentDeliveries.has(key)) return true
  recentDeliveries.add(key)
  if (recentDeliveries.size > RECENT_DELIVERY_LIMIT) {
    const oldest = recentDeliveries.values().next().value
    if (oldest !== undefined) recentDeliveries.delete(oldest)
  }
  return false
}

function record(input: NonNullable<ReturnType<typeof pushToInput>>): Promise<unknown> {
  return notify(input, {
    personalContext: personalSinkHost.unverifiedPersonalSinkContext(
      "lib/notifications/inbound-push.ts"
    ),
  })
}

/** Name an untitled tap after its source, in the language the UI shows. */
async function recordUntitledTap(delivery: PushDelivery): Promise<void> {
  const t = await getRuntimeTranslator("notificationCenter")
  const source = knownSource(delivery.data?.source) ?? "connector"
  const input = pushToInput(delivery, {
    fallbackTitle: t("push.untitledTitle", { source: t(`sources.${source}`) }),
  })
  if (input) await record(input)
}

/** Subscribe inbound push → center (idempotent). Safe to call on any platform. */
export async function installPushNotificationBridge(
  onDelivery?: PushDeliveryObserver,
  topicOf?: PushTopicResolver
): Promise<() => Promise<void>> {
  if (dispose) return async () => {}

  const subscription = await subscribeToPushNotifications((delivery) => {
    if (isRepeatDelivery(delivery)) return
    const described = withTopic(delivery, topicOf)
    const input = pushToInput(described)
    // A record refused because the account changed while it was written, or a
    // store that is unavailable, must not surface as an unhandled rejection;
    // the tap's navigation below does not depend on it.
    const recorded = input
      ? record(input)
      : isUntitledTap(described)
        ? recordUntitledTap(described)
        : null
    void recorded?.catch((error: unknown) => {
      log.warn("push: could not record the delivery in the Notification Center", {
        error: error instanceof Error ? error.message : String(error),
      })
    })
    onDelivery?.(delivery)
  })
  dispose = subscription

  return async () => {
    if (dispose !== subscription) return
    dispose = null
    await subscription()
  }
}

export async function __uninstallPushNotificationBridge(): Promise<void> {
  const subscription = dispose
  dispose = null
  recentDeliveries.clear()
  await subscription?.()
}
