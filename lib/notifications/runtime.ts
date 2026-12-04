// Notification runtime (ADR-0042) — wires the pure `notify()` core to the real
// host: Dexie persistence, the reactive store (badge/panel), sonner toasts,
// host OS notifications, preference loading, and desktop-to-companion push
// fan-out. This is the single public `notify()` every subsystem calls; mobile
// push reception is installed once by the companion boot provider.

import {
  assertPersonalSink,
  personalSinkContextForRun,
  withPersonalSinkAttempt,
} from "@/lib/execution/personal-sink"
import { createElement } from "react"
import { toast } from "sonner"
import { isLiveVoiceFocusActive } from "@/lib/runtime/audio-focus"
import type { NotificationInput, NotificationRecord } from "@/types/notifications"
import { captureNotificationStore, type ScopedNotificationStore } from "@/lib/db/notifications"
import { notify as notifyCore, type NotifyDeps, type NotifyHostOptions } from "./notify"
import { createImDeliver } from "./im-deliver"
import { resolveScheduledNoticeI18n } from "@/lib/connectors/scheduled-notice-i18n"
import { resolvePreferences } from "./preferences"
import {
  dispatchNotificationCommand,
  notificationActionFailureMessageKey,
  type NotificationActionContext,
} from "./action-registry"
import { FunctionalToastCard } from "./functional-toast/card"
import { resolveFunctionalToastFactory } from "./functional-toast/registry"
import { useNotificationStore } from "@/stores/notifications/notification-store"
import { useSettingsStore } from "@/stores/settings"
import { resolveUserTimeZone } from "@/lib/profile/timezone"
import { checkNotificationPermission, notify as tauriNotify } from "@/lib/tauri/notification"
import {
  SILENT_CHANNEL_ID,
  checkPermission,
  schedule,
  subscribeNotificationPermissionGranted,
} from "@/lib/capacitor/local-notifications"
import { subscribeResume } from "@/lib/capacitor/app"
import { detectPlatform } from "@/lib/platform/detect"
import { transport } from "@/lib/tauri/transport-instance"
import { callHostAdmin } from "@/lib/tauri/host-admin-target"

// OS permission is cached — `ensureNotificationPermission` is idempotent but we
// avoid a round-trip per notification. The permission hook calls
// `refreshOsPermission()` after a (re)request, and returning to the foreground
// drops the cache too: the permission is most often changed in the system's
// own settings while the app is in the background, and a cache that survived
// that round trip kept scheduling after a revoke and kept refusing after a
// grant until the next launch.
let permCache: Promise<boolean> | null = null
let permissionCacheInvalidationInstalled = false
function installPermissionCacheInvalidation(): void {
  if (permissionCacheInvalidationInstalled) return
  const platform = detectPlatform()
  if (platform !== "mobile" && platform !== "tauri") return
  permissionCacheInvalidationInstalled = true
  subscribeNotificationPermissionGranted(refreshOsPermission)
  // Capacitor `resume` on the phone; `visibilitychange` where there is no App
  // plugin (the desktop shell).
  void subscribeResume(refreshOsPermission).catch(() => undefined)
  // A desktop window stays visible while System Settings is in front of it, so
  // coming back to it is a focus change, not a visibility change.
  if (typeof window !== "undefined") window.addEventListener("focus", refreshOsPermission)
}

async function checkHostNotificationPermission(): Promise<boolean> {
  const platform = detectPlatform()
  if (platform === "mobile") {
    const outcome = await checkPermission()
    return outcome.kind === "ok" && outcome.value === "granted"
  }
  if (platform === "tauri") {
    return (await checkNotificationPermission()) === "granted"
  }
  return false
}

function osPermitted(): Promise<boolean> {
  installPermissionCacheInvalidation()
  if (!permCache) permCache = checkHostNotificationPermission()
  return permCache
}
export function refreshOsPermission(): void {
  permCache = null
}

let nextLocalNotificationId = Math.floor(Date.now() % 2_000_000_000)
function allocateLocalNotificationId(): number {
  nextLocalNotificationId =
    nextLocalNotificationId >= 2_147_483_646 ? 1 : nextLocalNotificationId + 1
  return nextLocalNotificationId
}

async function hostNotify(opts: {
  title: string
  body?: string
  href?: string
  silent?: boolean
}): Promise<void> {
  if (detectPlatform() !== "mobile") {
    await tauriNotify({
      title: opts.title,
      body: opts.body,
      ...(opts.href ? { extra: { route: opts.href } } : {}),
      ...(opts.silent ? { sound: "" } : {}),
    })
    return
  }

  const outcome = await schedule([
    {
      id: allocateLocalNotificationId(),
      title: opts.title,
      body: opts.body ?? "",
      ...(opts.silent ? { channelId: SILENT_CHANNEL_ID || "cognia-silent", sound: "" } : {}),
      extra: opts.href ? { route: opts.href } : undefined,
    },
  ])
  if (outcome.kind !== "ok") {
    throw new Error(
      outcome.kind === "error" ? outcome.message : "local notifications are unavailable"
    )
  }
}

async function pushToCompanions(record: NotificationRecord): Promise<void> {
  // Native push resolves the notification id to content outside this Host
  // boundary. Its descriptor cannot be a disclosure hash for those bytes.
  await assertPersonalSink(
    personalSinkContextForRun(
      record.personalContext ?? {},
      "companion notification source unavailable"
    ),
    { kind: "unknown", label: "offline companion readers" },
    undefined,
    { sink: "companion-notification", channel: "push" }
  )
  // This Host's own paired devices, whichever remote Host is selected for
  // work: the routed transport refuses a host-admin command while one is, and
  // the desktop's notifications then never reached its phones.
  const result = await callHostAdmin<{ sent?: unknown }>("self", "companion_push_notification", {
    notificationId: record.id,
    source: record.source,
    level: record.level,
    href: record.href,
  })
  if (typeof result?.sent !== "number" || result.sent < 1) {
    throw new Error("no offline companion accepted the push notification")
  }
}

const utf8Encoder = new TextEncoder()

/**
 * Truncate `input` cleanly on codepoint boundaries so its UTF-8 byte length is
 * at most `maxBytes` (matching Rust `remote_notification_publish`'s `.len()`
 * byte limits — N05).
 */
export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (utf8Encoder.encode(input).byteLength <= maxBytes) return input
  let out = ""
  let used = 0
  for (const ch of input) {
    const bytes = utf8Encoder.encode(ch).byteLength
    if (used + bytes > maxBytes) break
    out += ch
    used += bytes
  }
  return out
}

function sanitizePrintableUtf8(input: string, maxBytes: number): string {
  const cleaned = input.replace(/[\p{Cc}]/gu, " ").trim()
  return truncateUtf8Bytes(cleaned, maxBytes)
}

const recentlyPublished = new Set<string>()

/**
 * Headless push channel: cognia-server has no Tauri push fan-out
 * (`companion_push_notification` is desktop-only), but it exposes
 * `remote_notification_publish`, which broadcasts a `notification://remote`
 * frame on the events plane. Every connected companion (phone, browser, a
 * desktop driving this host) ingests it into its own Notification Center —
 * see `lib/notifications/remote-subscription.ts`. The `critical` level is
 * mapped down to `error` because the wire contract only knows four levels;
 * the client re-derives urgency from its own preferences.
 */
export async function publishRemoteNotification(record: NotificationRecord): Promise<void> {
  // A record can resolve to both `toast` and `push` on headless (both map
  // here); publish once per occurrence (`id:count`) so companions do not see
  // one call twice, while coalesced subsequent occurrences (`count = 2, 3, ...`)
  // still reach paired companions.
  const occurrenceKey = `${record.id}:${record.count ?? 1}`
  if (recentlyPublished.has(occurrenceKey)) return
  const safeId = sanitizePrintableUtf8(record.id, 128)
  const safeTitle = sanitizePrintableUtf8(record.title, 160) || "Notification"
  const rawBody = record.body && record.body.trim().length > 0 ? record.body : safeTitle
  const safeBody = truncateUtf8Bytes(rawBody, 2_000) || safeTitle
  const safeHref =
    record.href &&
    record.href.startsWith("/") &&
    !record.href.startsWith("//") &&
    utf8Encoder.encode(record.href).byteLength <= 512
      ? record.href
      : undefined
  const payload = {
    id: safeId,
    title: safeTitle,
    body: safeBody,
    level: record.level === "critical" ? "error" : record.level,
    href: safeHref,
    source: record.source,
  }
  await assertPersonalSink(
    personalSinkContextForRun(
      record.personalContext ?? {},
      "remote notification source unavailable"
    ),
    { kind: "unknown", label: "remote companion readers" },
    payload,
    { sink: "companion-notification", channel: "remote" }
  )
  await transport.call("remote_notification_publish", payload)
  recentlyPublished.add(occurrenceKey)
  if (recentlyPublished.size > 256) {
    const first = recentlyPublished.values().next().value
    if (first !== undefined) recentlyPublished.delete(first)
  }
}

/**
 * The card tier of the toast channel gets a longer dwell than sonner's
 * default — a timeline and two actions need more reading time than a title +
 * description, and a swipe still dismisses early.
 */
const FUNCTIONAL_TOAST_DURATION_MS = 8_000

function playNotificationChime(): void {
  if (typeof window === "undefined") return
  if (isLiveVoiceFocusActive()) return
  const prefs = resolvePreferences(useSettingsStore.getState().settings?.notificationPreferences)
  if (!prefs.sound) return
  try {
    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    const ctx = new AudioCtx()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = "sine"
    osc.frequency.value = 880
    gain.gain.value = 0.04
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.08)
    setTimeout(() => {
      void ctx.close?.()
    }, 150)
  } catch {
    /* WebAudio blocked or unavailable — non-fatal */
  }
}

/**
 * Run a toast's action and say when it took no effect, the way the center
 * does: a click that met an approval already decided elsewhere, or one past
 * its deadline, must not vanish as if it had decided anything.
 */
async function dispatchToastAction(ctx: NotificationActionContext): Promise<void> {
  const result = await dispatchNotificationCommand(ctx)
  if (result.ok) return
  const key = notificationActionFailureMessageKey(result)
  const { getRuntimeTranslator } = await import("@/lib/i18n/runtime-translator")
  const t = await getRuntimeTranslator("notificationCenter.center")
  if (key === "actionFailed") toast.error(t(key))
  else toast.info(t(key))
}

/** Map a record to a sonner toast, wiring its first action button. */
function showToast(rec: NotificationRecord): void {
  playNotificationChime()
  // Functional toasts claim their producers through the registry; everything
  // else keeps the plain title + description treatment below.
  if (resolveFunctionalToastFactory(rec)) {
    toast.custom(
      (id) =>
        createElement(FunctionalToastCard, {
          rec,
          onAction: (action) => {
            if (action.notificationAction) {
              void dispatchToastAction({
                notificationId: rec.id,
                command: action.notificationAction.command,
                args: action.notificationAction.args,
              })
            }
            toast.dismiss(id)
          },
          onDismiss: () => toast.dismiss(id),
        }),
      { unstyled: true, duration: FUNCTIONAL_TOAST_DURATION_MS }
    )
    return
  }
  const fn =
    rec.level === "success"
      ? toast.success
      : rec.level === "warning"
        ? toast.warning
        : rec.level === "error" || rec.level === "critical"
          ? toast.error
          : toast.info
  const first = rec.actions?.[0]
  fn(rec.title, {
    description: rec.body,
    action: first
      ? {
          label: first.label,
          onClick: () =>
            void dispatchToastAction({
              notificationId: rec.id,
              command: first.command,
              args: first.args,
            }),
        }
      : undefined,
  })
}

function buildDeps(store: ScopedNotificationStore): NotifyDeps {
  const platform = detectPlatform()
  // The headless brain has no webview: no toast to draw, no OS notification
  // permission (checkHostNotificationPermission → false), and its "push" is
  // the events-plane broadcast that connected companions ingest.
  const headless = platform === "headless"
  return {
    now: () => Date.now(),
    loadPrefs: () =>
      resolvePreferences(useSettingsStore.getState().settings?.notificationPreferences),
    // DND quiet-hours are wall-clock in the user's own zone. Without this,
    // resolveChannels defaults to the *device* zone — wrong on a companion
    // phone in another timezone. Resolve from the (cross-device synced) profile.
    tz: resolveUserTimeZone(useSettingsStore.getState().settings?.profile),
    // Pinned to the partition active when this notification began: every
    // later await (preferences, the personal-sink projection, the workspace
    // lookup, a channel) can outlive an account or target switch.
    db: store,
    // Headless: a task that asked for a toast wants a human to notice; the
    // only human is on a companion device, so the toast becomes the remote
    // broadcast (published once per record even if `push` is also resolved).
    toast: headless ? publishRemoteNotification : showToast,
    osNotify: hostNotify,
    isOsPermitted: osPermitted,
    push:
      platform === "tauri" ? pushToCompanions : headless ? publishRemoteNotification : undefined,
    imDeliver: imDeliverFn,
    // Lazy so the notification runtime keeps no static Dexie import; a failure
    // here only costs the workspace label on the row.
    resolveSessionWorkspace: async (sessionId: string) => {
      const { getDb } = await import("@/lib/db/schema")
      store.assertCurrent()
      const session = await getDb().sessions.get(sessionId)
      store.assertCurrent()
      return session?.projectId
    },
    onRecord: (rec) => useNotificationStore.getState().ingest(rec),
    onPruned: (ids) => useNotificationStore.getState().evict(ids),
  }
}

// IM proactive-push delivery (control-plane notifications). Built once with the
// default Dexie/PII deps; routes records whose channels include `"im"` to the
// bound conversation (opt-in + PII gated).
const imDeliverFn = createImDeliver()

/** The single notification entry point for the whole app. */
export async function notify(input: NotificationInput, host: NotifyHostOptions): Promise<string> {
  return notifyCore(
    input,
    {
      ...buildDeps(captureNotificationStore()),
      projectLocal: async (record) => {
        if (!record.personalContext) return record
        let allowed = false
        try {
          const { checkPersonalSink } = await import("@/lib/execution/personal-sink")
          allowed =
            (
              await checkPersonalSink(
                record.personalContext,
                { kind: "host-local" },
                {
                  title: record.title,
                  body: record.body,
                  href: record.href,
                  actions: record.actions,
                  icon: record.icon,
                  meta: record.meta,
                },
                "host-notification"
              )
            ).outcome === "allow"
        } catch {
          /* An unavailable receipt or identity cannot release local content. */
        }
        if (allowed) return record
        const notice = resolveScheduledNoticeI18n(
          useSettingsStore.getState().settings?.language
        ).personalDelivery(false)
        return {
          ...record,
          title: notice,
          body: notice,
          href: undefined,
          actions: undefined,
          icon: undefined,
          meta: undefined,
        }
      },
    },
    { personalContext: withPersonalSinkAttempt(host.personalContext) }
  )
}
