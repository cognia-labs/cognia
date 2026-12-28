"use client"

import { usePathname, useRouter } from "next/navigation"
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useLocale, useTranslations } from "next-intl"
import { useTheme } from "next-themes"
import { toast } from "sonner"

import { dismissTopmostOverlayOnBack } from "@/hooks/ui/use-back-dismiss"
import { usePlatform } from "@/hooks/use-platform"
import { useSettingsStore } from "@/stores/settings"
import { useAccountStore } from "@/stores/account/account-store"
import { getShellColors } from "@/lib/appearance/shell-sync"
import {
  listPluginThemes,
  subscribeThemeRegistry,
  type PluginTheme,
} from "@/lib/theme/theme-registry"
import { minimizeApp, subscribeAppStateChange, subscribeBackButton } from "@/lib/capacitor/app"
import {
  getDeviceInfo,
  isAndroidWebViewOutdated,
  MIN_ANDROID_WEBVIEW_MAJOR,
} from "@/lib/capacitor/device"
import {
  getLaunchRoute,
  subscribe as subscribeDeeplink,
  type DeeplinkRoute,
} from "@/lib/capacitor/deeplink"
import { dispatchRoute, makeRouterNavigators } from "@/lib/capacitor/deeplink-router"
import { buildSessionHref } from "@/lib/chat/message-permalink"
import { messageOfInboxHref } from "@/lib/inbox/conversation-href"
import { isShareFinished } from "@/lib/capacitor/share-intent"
import { nextPendingFileShare, listPendingShares } from "@/lib/capacitor/share-intake"
import { rearmBackupReminder } from "@/lib/data/backup-reminder"
import { isOAuthCallbackAwaited } from "@/lib/oauth/mobile-flow"
import { registerNativePlugins } from "@/lib/capacitor/register-plugins"
import { hide as hideSplash } from "@/lib/capacitor/splash-screen"
import {
  beginMobileBootStage,
  endMobileBootStage,
  getMobileBootSnapshot,
  getServerMobileBootSnapshot,
  markMobileBootSettled,
  skipMobileBootStagesAfter,
  subscribeMobileBoot,
} from "@/lib/boot/mobile-boot-stages"
import { syncWithTheme as syncStatusBar } from "@/lib/capacitor/status-bar"
import { syncWithTheme as syncNavBar } from "@/lib/capacitor/navigation-bar"
import {
  DEFAULT_CHANNEL_ID as NOTIF_CHANNEL_ID,
  SILENT_CHANNEL_ID as SILENT_NOTIF_CHANNEL_ID,
  ensureChannel as ensureNotifChannel,
  onAction as onLocalNotifAction,
  subscribeNotificationPermissionGranted,
  checkPermission,
} from "@/lib/capacitor/local-notifications"
import {
  registerPushNotifications,
  reportPushTokenToDesktop,
  subscribeToPushTokenChanges,
  type PushDelivery,
  type PushRegistration,
} from "@/lib/push/push-notifications"
import {
  installPushNotificationBridge,
  type PushTopicResolver,
} from "@/lib/notifications/inbound-push"
import {
  assertMirrorAnswered,
  installBehindTableRetry,
  installEventDrivenSync,
  installForegroundSync,
  installNetworkSync,
  installResumeSync,
  installWorkflowRunStatusSync,
  recoverMirror,
  runStagedSyncDown,
  runSyncDown,
} from "@/lib/sync/companion-sync"
import type { SyncOutcome } from "@/lib/sync/types"
import { hydrateCompanionConfig } from "@/lib/tauri/transport-companion"
import { DEFAULT_LOCAL_ACCOUNT_ID } from "@/lib/accounts/active-account-id"
import { adoptMobileCompanionHosts } from "@/lib/companion/mobile-host-adoption"
import { activeAccountNamespace, companionCredentialBook } from "@/lib/companion/credential-book"
import { switchCompanionHost } from "@/lib/companion/host-orchestration"
import {
  openOnPushHost,
  pushDeviceIdOf,
  registerPushTapRouter,
  routePushTapToItsHost,
  type PushTapRouter,
} from "@/lib/companion/push-host"
import { classifyWsHost } from "@/lib/connectivity/lan-classify"
import { activateAccountDatabase } from "@/lib/db/schema"
import { settlePendingAccountWrites } from "@/lib/accounts/pending-write-flush"
import { registerCompanionRuntimeTarget } from "@/lib/runtime/account-runtime-target"
import {
  runtimeHostSnapshotFromManifest,
  setRuntimeSnapshot,
  updateRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import {
  setActiveRuntimeTargetContext,
  UNNAMED_PHONE_TARGET_ID,
} from "@/lib/runtime/runtime-target-context"
import { registerRuntimeTargetSubscriptionStopper } from "@/lib/runtime/runtime-target-lifecycle"
import {
  grantScopedConnectionState,
  hostSnapshotGrantsNothing,
} from "@/lib/runtime/operation-availability"
import { remoteEventResyncCoordinator } from "@/lib/tauri/resync-coordinator"
import { transport } from "@/lib/tauri/transport-instance"
import { installCapabilityReporter } from "@/lib/companion/capability-reporter"
import {
  asPlaneHealthSource,
  onHostReachable,
  startHostLink,
  type PlaneHealthSource,
} from "@/lib/companion/host-link"
import { needsInputTapHref } from "@/lib/companion/needs-input-link"
import { workflowPushTapHref, workflowPushTopic } from "@/lib/workflow/runs/workflow-push-tap"
import { installRemoteStepServer } from "@/lib/companion/remote-step-server"
import { loadCompanionConfig } from "@/lib/tauri/transport-companion"
import type { ConnectionState, TransportTier } from "@/lib/tauri/transport-companion"
import { createWakeableSleep, waitForHostManifest } from "@/lib/companion/host-manifest-retry"
import { getSettings } from "@/lib/db/settings"
import { parseHostFeatureManifest } from "@/lib/platform/host-feature-manifest"
import {
  installHostStateSyncForTarget,
  type InstalledHostStateSync,
} from "@/lib/sync/host-state-service"
import { loggers } from "@cognia/logging"
import {
  registerMobileHostBindingController,
  restartMobileHostBindings,
} from "@/lib/companion/mobile-host-binding-lifecycle"

// Onboarding routes where the boot provider must NOT redirect (the chooser /
// pair / oauth flows own navigation there).
// `/onboarding` replaced the standalone `/welcome` mode chooser (ADR-0122):
// the standalone-vs-paired fork is now the first-run flow's welcome step,
// so the boot provider must recognise it as an onboarding surface or it
// would redirect the user straight back out of the flow.
import { ONBOARDING_ROUTE } from "@/lib/onboarding/route"
import { openThreadHandoffReceiver } from "@/lib/thread-handoff/receiver"
import { runApprovalTapHref } from "@/lib/execution/run-approval-tap"

const ONBOARDING_PREFIXES = ["/onboarding", "/pair", "/oauth"]
const EMPTY_PLUGIN_THEMES: PluginTheme[] = []
const getServerPluginThemes = () => EMPTY_PLUGIN_THEMES

const log = loggers.shell

/** What a push is about where its ids say more than the Host's own link. */
const pushTopic: PushTopicResolver = (data) => {
  const workflow = workflowPushTopic(data)
  if (workflow) return workflow
  const href = runApprovalTapHref(data)
  return href ? { href } : null
}

type AccountProfile = Pick<
  ReturnType<typeof useAccountStore.getState>,
  "activeAccountId" | "unlockedAccountId" | "accounts"
>

/**
 * The local account whose pairings the phone uses: the unlocked one, or for a
 * profile from before local accounts the historical namespace. Null while the
 * active account is locked.
 */
function mobileCompanionAccountId(profile: AccountProfile): string | null {
  const legacyMobileProfile = !profile.activeAccountId && profile.accounts.length === 0
  return (
    profile.unlockedAccountId ??
    (legacyMobileProfile ? (activeAccountNamespace() ?? DEFAULT_LOCAL_ACCOUNT_ID) : null)
  )
}

/**
 * Capacitor-only boot orchestrator (M3.4 hydrate + M4.6 push + M4.7 sync).
 *
 * On the phone's first paint, and again when notification permission becomes
 * available after pairing:
 *   1. Hydrate the companion config from SecureStorage.
 *   2. If unpaired and the user isn't already on `/pair`, redirect.
 *   3. If paired:
 *        a. Run an immediate sync-down so the chat list is warm.
 *        b. Install the foreground listener (re-sync on visibilitychange).
 *        c. Subscribe to the desktop's `sync://invalidate` channel so
 *           Dexie deltas fall through automatically.
 *        d. Silently register for APNs/FCM when already authorized, then ship
 *           the device token to the desktop. The contextual CTA owns prompts.
 *        e. Install the unified inbound-push bridge; background taps route
 *           to the relevant session via the `sessionId` payload field.
 *
 * No-op on Tauri (the desktop is the server, not a client) and on plain
 * web (no SecureStorage / native plugins). All side effects torn down on
 * unmount or platform change.
 */
export function CompanionBootProvider({ children }: { children: React.ReactNode }) {
  const platform = usePlatform()
  const router = useRouter()
  const pathname = usePathname()
  const { resolvedTheme } = useTheme()
  const t = useTranslations("mobile.companion")
  // The boot effect below must run exactly once per mobile session. Keeping
  // `pathname` / `router` / `t` in its dep array made the FIRST in-app
  // navigation run the effect's cleanup (tearing down backButton, deeplink,
  // push, and all sync installers) while the `ranRef` guard blocked re-setup —
  // leaving the native lifecycle dead for the rest of the session. The boot
  // closure reads all three through refs instead so the effect never re-fires.
  const pathnameRef = useRef(pathname)
  const routerRef = useRef(router)
  const tRef = useRef(t)
  useEffect(() => {
    pathnameRef.current = pathname
    routerRef.current = router
    tRef.current = t
  }, [pathname, router, t])
  // Flips true once registerNativePlugins() has populated
  // window.Capacitor.Plugins.* — the theme-sync effect below must not fire
  // before that (effects run in declaration order, so its first invocation
  // used to race registration and no-op as `unsupported`, leaving the
  // status/nav bars unpainted until the next theme change).
  const [pluginsReady, setPluginsReady] = useState(platform !== "mobile")
  // While the boot splash overlay covers the app it paints the status / nav
  // bars to its own canvas (see `AppSplash`); the theme sync below stands
  // aside until it starts leaving, then repaints for the app theme.
  const splashOverlayVisible = useSyncExternalStore(
    subscribeMobileBoot,
    () => getMobileBootSnapshot().overlayVisible,
    () => getServerMobileBootSnapshot().overlayVisible
  )
  const reportPushForActiveHostRef = useRef<() => Promise<void>>(async () => undefined)
  // The Host writes the lock-screen text, so it has to hear about a change of
  // the app's language. Nothing to do until a token was reported: that report
  // carries the language of its moment.
  const locale = useLocale()
  const localeRef = useRef(locale)
  const reportPushLanguageRef = useRef<() => void>(() => undefined)
  useEffect(() => {
    localeRef.current = locale
    reportPushLanguageRef.current()
  }, [locale])

  const appearanceColorTheme = useSettingsStore((s) => s.colorTheme)
  const appearanceActiveCustomThemeId = useSettingsStore((s) => s.activeCustomThemeId)
  const appearanceActivePluginThemeId = useSettingsStore((s) => s.activePluginThemeId)
  const appearanceAccentColor = useSettingsStore((s) => s.accentColor)
  const appearanceCustomThemes = useSettingsStore((s) => s.customThemes)
  // High contrast replaces the whole palette; without it the status / nav bars
  // stayed on the normal palette while the app itself repainted.
  const appearanceA11y = useSettingsStore((s) => s.settings?.a11y)
  const pluginThemes = useSyncExternalStore(
    subscribeThemeRegistry,
    listPluginThemes,
    getServerPluginThemes
  )
  const activePluginTheme = appearanceActivePluginThemeId
    ? (pluginThemes.find((t) => t.id === appearanceActivePluginThemeId) ?? null)
    : null

  // Status bar + Android nav bar track the resolved theme on every change.
  // Decoupled from the boot effect because theme can flip after boot
  // (system preference change, manual toggle). The nav-bar wrapper is a
  // no-op on iOS and on devices without the @capgo plugin installed.
  //
  // `getShellColors` derives a token-driven hex pair from the active
  // appearance palette so the chrome paints in lockstep with custom themes,
  // plugin themes, accent, and a11y overrides, not just light/dark.
  useEffect(() => {
    if (platform !== "mobile" || !pluginsReady || splashOverlayVisible) return
    const shellColors = getShellColors(
      {
        colorTheme: appearanceColorTheme,
        activeCustomThemeId: appearanceActiveCustomThemeId,
        customThemes: appearanceCustomThemes,
        accentColor: appearanceAccentColor,
        a11y: appearanceA11y,
        pluginTheme: activePluginTheme,
      },
      resolvedTheme
    )
    void syncStatusBar(resolvedTheme, shellColors.backgroundHex)
    void syncNavBar(resolvedTheme, shellColors.backgroundHex)
  }, [
    platform,
    pluginsReady,
    splashOverlayVisible,
    resolvedTheme,
    appearanceColorTheme,
    appearanceActiveCustomThemeId,
    appearanceAccentColor,
    appearanceCustomThemes,
    appearanceA11y,
    activePluginTheme,
  ])

  useEffect(() => {
    if (platform !== "mobile") return

    let cancelled = false
    const nativeCleanup: Array<() => void | Promise<void>> = []
    const hostCleanup: Array<() => void | Promise<void>> = []
    let hostGeneration = 0
    let pushBridgeReady: Promise<void> | undefined

    const dispose = (fn: () => void | Promise<void>) => {
      try {
        const result = fn()
        if (result && typeof (result as Promise<void>).then === "function") {
          void (result as Promise<void>).catch(() => undefined)
        }
      } catch {
        // Native and subscription teardown is best-effort.
      }
    }

    const addNativeCleanup = (fn: () => void | Promise<void>) => {
      if (cancelled) {
        dispose(fn)
      } else {
        nativeCleanup.push(fn)
      }
    }

    const stopHostBindings = async () => {
      hostGeneration += 1
      reportPushForActiveHostRef.current = async () => undefined
      reportPushLanguageRef.current = () => undefined
      const pending = hostCleanup.splice(0)
      await Promise.allSettled(
        pending.map(async (fn) => {
          await fn()
        })
      )
    }

    const startHostBindings = async () => {
      const generation = ++hostGeneration
      const profile = useAccountStore.getState()
      const syncAbort = new AbortController()
      hostCleanup.push(() => syncAbort.abort())
      const isStale = () => {
        const current = useAccountStore.getState()
        return (
          cancelled ||
          generation !== hostGeneration ||
          current.activeAccountId !== profile.activeAccountId ||
          current.unlockedAccountId !== profile.unlockedAccountId ||
          (current.accounts.length === 0) !== (profile.accounts.length === 0)
        )
      }
      const addHostCleanup = (fn: () => void | Promise<void>) => {
        if (isStale()) dispose(fn)
        else hostCleanup.push(fn)
      }

      let pushRegistered = false
      let pushRegistration: Promise<void> | null = null
      let pendingPush: PushRegistration | null = null
      let reportedPush: { push: PushRegistration; key: string; locale: string } | null = null
      const registerAndReportPush = async (changed?: PushRegistration) => {
        if (isStale()) return
        if (changed) {
          pendingPush = changed
          pushRegistered = false
        }
        if (pushRegistered) return
        if (pushRegistration) return pushRegistration
        const attempt = (async () => {
          // Only push registration depends on its listener. Pairing, sync and
          // navigation must not wait for an optional plugin.
          await pushBridgeReady
          if (isStale()) return
          do {
            let push = pendingPush
            pendingPush = null
            if (!push) {
              const registered = await registerPushNotifications({ requestPermission: false })
              if (isStale()) return
              if (registered.kind !== "registered") {
                log.info("companion: push registration outcome", { kind: registered.kind })
                return
              }
              push = registered
            }
            const key = `${push.provider ?? push.platform}:${push.token}`
            const pushLocale = localeRef.current
            if (key !== reportedPush?.key || pushLocale !== reportedPush.locale) {
              const sent = await reportPushTokenToDesktop(
                push.token,
                push.platform,
                transport,
                push.provider,
                pushLocale
              )
              if (isStale()) return
              if (!sent.ok) {
                // Retain the newest token for the next permission/reconnect
                // attempt. A failed refresh must not leave the old token final.
                pendingPush ??= push
                pushRegistered = false
                log.warn("companion: failed to report push token", { reason: sent.reason })
                // The Host still reaches this phone when only the language of
                // the text could not be updated.
                if (key !== reportedPush?.key) {
                  toast.error(tRef.current("pushTokenFailed", { reason: sent.reason }))
                }
                return
              }
              reportedPush = { push, key, locale: pushLocale }
              // Switched while the report was on its way.
              if (localeRef.current !== pushLocale) pendingPush ??= push
              log.info("companion: push token reported", {
                platform: push.platform,
                provider: push.provider,
              })
            }
            pushRegistered = true
          } while (pendingPush && !isStale())
        })()
        pushRegistration = attempt
        try {
          await attempt
        } finally {
          if (pushRegistration === attempt) pushRegistration = null
        }
      }
      reportPushForActiveHostRef.current = registerAndReportPush
      reportPushLanguageRef.current = () => {
        if (!reportedPush || reportedPush.locale === localeRef.current) return
        void registerAndReportPush(reportedPush.push).catch((error) => {
          log.warn("companion: push language report failed", {
            error: error instanceof Error ? error.message : String(error),
          })
        })
      }

      // A phone that runs on its own keeps its pairing for one thing: taking
      // over a conversation (ADR-0103). It mirrors nothing and stays its own
      // execution target, so none of the bindings below apply to it.
      const receiveHandoffs = async () => {
        const pairing = await hydrateCompanionConfig().catch((error) => {
          log.warn("companion: pairing unreadable; this phone cannot receive handoffs", {
            error: error instanceof Error ? error.message : String(error),
          })
          return null
        })
        if (isStale() || !pairing?.deviceId) return
        addHostCleanup(
          openThreadHandoffReceiver({
            transport,
            planes: asPlaneHealthSource(transport) ?? UNOBSERVED_PLANES,
            deviceId: pairing.deviceId,
          })
        )
      }

      // Boot timeline (`lib/boot/mobile-boot-stages`): the pairing read starts
      // here; every early return below records how it ended so the splash can
      // show the outcome and dismiss on it rather than on a stopwatch.
      beginMobileBootStage("companion")

      const legacyMobileProfile = !profile.activeAccountId && profile.accounts.length === 0
      const localAccountId = mobileCompanionAccountId(profile)
      if (!localAccountId) {
        endMobileBootStage("companion", { status: "failed", detail: "unavailable" })
        skipMobileBootStagesAfter("companion")
        markMobileBootSettled()
        return
      }
      // Pre-account hosts belong to the historical account. Never migrate
      // those secrets or their database while another local profile is active.
      if (localAccountId === DEFAULT_LOCAL_ACCOUNT_ID) await adoptMobileCompanionHosts()
      if (isStale()) return
      // Check standalone mode BEFORE activating any prior paired Host's
      // database or companion snapshot so a phone switched from paired to
      // standalone BYOK never boots against the old Host partition (#11).
      const preHostMode = (await getSettings().catch(() => null))?.mobileRuntimeMode
      if (isStale()) return
      if (preHostMode === "standalone") {
        setRuntimeSnapshot({
          target: { id: "mobile-standalone", kind: "standalone", platform: "mobile" },
          vaultState: "unavailable",
          connectionState: "offline",
        })
        endMobileBootStage("companion", { detail: "standalone" })
        skipMobileBootStagesAfter("companion")
        markMobileBootSettled()
        await receiveHandoffs()
        return
      }

      const activeHost = await companionCredentialBook().getActive(localAccountId)
      if (isStale()) return
      if (activeHost) {
        // Commit pending edits to the database being replaced before switching.
        await settlePendingAccountWrites()
        if (isStale()) return
        activateAccountDatabase(localAccountId, activeHost.hostId)
        setActiveRuntimeTargetContext(localAccountId, activeHost.hostId)
        setRuntimeSnapshot({
          target: {
            id: activeHost.hostId,
            kind: "companion",
            platform: "mobile",
            hostKind:
              classifyWsHost(activeHost.endpoints.baseUrl) === "ws-lan" ? "desktop" : "cloud",
          },
          vaultState: "unlocked",
          connectionState: "connecting",
        })
      }

      if (!activeHost && legacyMobileProfile) {
        setActiveRuntimeTargetContext(localAccountId, UNNAMED_PHONE_TARGET_ID)
      }
      const config = await hydrateCompanionConfig()
      if (isStale()) return
      const mode =
        activeHost && preHostMode === undefined
          ? (await getSettings().catch(() => null))?.mobileRuntimeMode
          : preHostMode
      if (isStale()) return
      if (mode === "standalone") {
        setRuntimeSnapshot({
          target: { id: "mobile-standalone", kind: "standalone", platform: "mobile" },
          vaultState: "unavailable",
          connectionState: "offline",
        })
        endMobileBootStage("companion", { detail: "standalone" })
        skipMobileBootStagesAfter("companion")
        markMobileBootSettled()
        await receiveHandoffs()
        return
      }

      if (!config) {
        endMobileBootStage("companion", { detail: "unpaired" })
        skipMobileBootStagesAfter("companion")
        markMobileBootSettled()
        setRuntimeSnapshot({ target: null, vaultState: "unavailable", connectionState: "offline" })
        const onOnboarding = ONBOARDING_PREFIXES.some((prefix) =>
          pathnameRef.current.startsWith(prefix)
        )
        // A paired phone that lost its config needs re-pairing, not onboarding.
        // An unset mode means the fork was never answered — that is the
        // first-run flow's welcome step now.
        if (!onOnboarding) routerRef.current.replace(mode === "paired" ? "/pair" : ONBOARDING_ROUTE)
        return
      }

      endMobileBootStage("companion", { detail: "paired" })
      beginMobileBootStage("host")
      const registeredTarget = await registerCompanionRuntimeTarget({
        ...config,
        accountId: localAccountId,
        targetId: config.targetId,
      })
      if (isStale()) return
      // Local only (Dexie upsert + a digest), so unlike the manifest below
      // there is no link to wait for here.
      if (!registeredTarget) {
        endMobileBootStage("host", { status: "failed", detail: "offline" })
        skipMobileBootStagesAfter("host")
        markMobileBootSettled()
        updateRuntimeSnapshot({ connectionState: "offline" })
        return
      }
      addHostCleanup(registerRuntimeTargetSubscriptionStopper(stopHostBindings))

      // The splash waits for the host outcome, never for the retry loop below:
      // the first failed manifest settles the boot as offline exactly once, and
      // the retries keep running behind it.
      let hostStageSettled = false
      const settleHostStageOffline = () => {
        if (hostStageSettled) return
        hostStageSettled = true
        endMobileBootStage("host", { status: "failed", detail: "offline" })
        skipMobileBootStagesAfter("host")
        markMobileBootSettled()
      }

      // ADR-0245: the manifest said this device holds no Host capability.
      let manifestGrantsNothing = false
      let hostStateSync: InstalledHostStateSync | null = null
      const loadManifest = async (): Promise<boolean> => {
        const manifestValue = await transport.call("host_feature_manifest", {})
        if (isStale()) return false
        const manifest = parseHostFeatureManifest(manifestValue)
        const host = runtimeHostSnapshotFromManifest(manifestValue, {
          hostStateWriteEnabled: false,
        })
        updateRuntimeSnapshot({ host })
        manifestGrantsNothing = hostSnapshotGrantsNothing(host)
        if (!host.compatible) {
          // Also replaces an earlier `offline` outcome: a Host that answered
          // and needs an update is the more useful thing to show.
          hostStageSettled = true
          endMobileBootStage("host", { status: "failed", detail: "incompatible" })
          skipMobileBootStagesAfter("host")
          markMobileBootSettled()
          updateRuntimeSnapshot({ connectionState: "offline" })
          return false
        }
        // A device that holds no Host capability can read no host-state:
        // every host-state command needs a grant it does not hold.
        if (manifestGrantsNothing) return true
        if (manifest?.features["session.state-sync"]?.version !== 1) return true
        if (hostStateSync) {
          // Read again after the link was lost: a Host that restarted has a new
          // generation, and writes against the old one's are refused.
          await hostStateSync.resync()
          if (isStale()) return false
        } else {
          // See the web provider: the Host owns the host-state namespace and
          // `registeredTarget.id` is only our name for the pairing.
          const hostStateScope = manifest.schemaVersion === 2 ? manifest.hostStateScope : undefined
          const installed = await installHostStateSyncForTarget({
            transport,
            accountId: hostStateScope?.accountId ?? DEFAULT_LOCAL_ACCOUNT_ID,
            runtimeTargetId: hostStateScope?.runtimeTargetId ?? registeredTarget.id,
          })
          if (isStale()) {
            installed.stop()
            return false
          }
          hostStateSync = installed
          addHostCleanup(() => installed.stop())
          addHostCleanup(
            remoteEventResyncCoordinator.register("host-state", () => installed.resync(), {
              owner: transport,
            })
          )
        }
        updateRuntimeSnapshot({ host: runtimeHostSnapshotFromManifest(manifestValue) })
        return true
      }

      // A phone that opens without network fails its first manifest call
      // because no carrier (relay, WebRTC, WS) is up yet. Giving up there left
      // the snapshot "offline" for the rest of the session even after the link
      // came back, since only a pairing change restarts these bindings. Retry
      // on the shared schedule instead, and cut a wait short the moment the
      // transport reports a usable link — the later backoff steps are long.
      const retrySleep = createWakeableSleep()
      const linkWatchers: Array<() => void> = []
      const stopRetryWait = () => {
        retrySleep.dispose()
        for (const detach of linkWatchers.splice(0)) dispose(detach)
      }
      addHostCleanup(stopRetryWait)
      const linkTransport = transport as Partial<LinkObservableTransport>
      if (typeof linkTransport.onTierChange === "function") {
        // Seeded with the current tier, so only a real offline → link
        // transition wakes the wait.
        let previousTier: TransportTier | null = null
        linkWatchers.push(
          linkTransport.onTierChange((tier) => {
            if (previousTier === "offline" && tier !== "offline") retrySleep.wake()
            previousTier = tier
          })
        )
      }
      if (
        typeof linkTransport.onConnectionStateChange === "function" &&
        typeof linkTransport.getConnectionState === "function"
      ) {
        let previousState = linkTransport.getConnectionState()
        linkWatchers.push(
          linkTransport.onConnectionStateChange((state) => {
            if (state === "connected" && previousState !== "connected") retrySleep.wake()
            previousState = state
          })
        )
      }

      // `start()` must not hold for the whole retry loop:
      // `restartMobileHostBindings` shares one in-flight restart, so a pairing
      // change during the wait would join this run instead of replacing it.
      // Resolve once the first attempt has failed and keep linking behind it.
      let reportFirstFailure: () => void = () => undefined
      const firstFailure = new Promise<"retrying">((resolve) => {
        reportFirstFailure = () => resolve("retrying")
      })
      const linkHost = async () => {
        const outcome = await waitForHostManifest({
          load: loadManifest,
          isCancelled: isStale,
          onRetry: ({ error, attempt, delayMs }) => {
            reportFirstFailure()
            settleHostStageOffline()
            // "connecting", not "offline": the banner reads "reconnecting" while
            // the retries run instead of declaring the Host gone.
            updateRuntimeSnapshot({ connectionState: "connecting", host: undefined })
            log.warn("companion: host manifest unavailable", {
              error: error instanceof Error ? error.message : String(error),
              attempt,
              retryInMs: delayMs,
            })
          },
          sleep: (ms) => retrySleep.sleep(ms),
        })
        stopRetryWait()
        if (isStale()) return
        if (outcome.kind === "refused") {
          settleHostStageOffline()
          updateRuntimeSnapshot({
            connectionState: "offline",
            host: { compatible: false, operations: [], grants: [] },
          })
          log.warn("companion: host refused the manifest", {
            code: outcome.refusal.code,
            error: outcome.refusal.message,
          })
          return
        }
        if (outcome.kind !== "loaded" || !outcome.value) return

        if (manifestGrantsNothing) {
          bootGrantScoped()
          return
        }

        const planes = asPlaneHealthSource(transport) ?? UNOBSERVED_PLANES
        addHostCleanup(
          remoteEventResyncCoordinator.register(
            "*",
            () => recoverMirror({ signal: syncAbort.signal }),
            { owner: transport }
          )
        )
        // Listening before the first table is read: the Host sends its
        // invalidations to every subscriber of the stream, and one that came
        // while nothing here listened moved the cursor past itself for good.
        addHostCleanup(installEventDrivenSync())
        addHostCleanup(installWorkflowRunStatusSync())
        addHostCleanup(
          installBehindTableRetry({
            signal: syncAbort.signal,
            canPull: () => planes.getPlaneHealth().rpc === "ready",
          })
        )
        // The host is linked: that is the outcome the splash waits for. The
        // first sync is shown live but never holds the overlay — see `AppSplash`.
        endMobileBootStage("host", { detail: "linked" })

        const reportSync = (outcomes: SyncOutcome[]) => {
          if (isStale()) return
          const failed = outcomes.flatMap((o) => (o.ok ? [] : [o.failure.table]))
          if (failed.length === 0) {
            endMobileBootStage("sync", { detail: "synced" })
            return
          }
          endMobileBootStage("sync", { status: "failed", detail: "syncFailed" })
          toast.error(
            tRef.current("syncStatus.toastSyncAllPartial", {
              failed: failed.length,
              total: outcomes.length,
            }),
            {
              action: {
                label: tRef.current("retryFailedTables"),
                onClick: () => {
                  if (isStale()) return
                  beginMobileBootStage("sync")
                  markMobileBootSettled()
                  void runSyncDown({ only: failed, signal: syncAbort.signal }).then(
                    reportSync,
                    () => {
                      if (!isStale())
                        endMobileBootStage("sync", { status: "failed", detail: "syncFailed" })
                    }
                  )
                },
              },
            }
          )
        }

        /**
         * The phone goes online once the `critical` tables have landed:
         * preferences, characters, the chat list and its per-conversation
         * state. Everything else keeps draining behind them, each stage after
         * an idle wait, so a deep message history or a large memory store no
         * longer holds the first screen.
         */
        const readFirstTables = async () => {
          // After a recovered manifest the sync stage was already skipped, and
          // reopening it un-settles the boot; the outcome is still known.
          markMobileBootSettled()
          beginMobileBootStage("sync")
          markMobileBootSettled()
          try {
            const critical = await runStagedSyncDown({ signal: syncAbort.signal }).critical
            assertMirrorAnswered(critical)
            reportSync(critical)
          } catch (error) {
            if (!isStale()) {
              endMobileBootStage("sync", { status: "failed", detail: "syncFailed" })
              log.warn("companion: initial sync-down failed", {
                error: error instanceof Error ? error.message : String(error),
              })
            }
            throw error
          }
        }

        // `start()` waits for the first round only. A round that keeps failing
        // is retried behind it, like the manifest above.
        await new Promise<void>((settled) => {
          const link = startHostLink({
            planes,
            requiresEvents: false,
            loadManifest,
            // Later rounds have nothing to read: the stream replays what it
            // missed from its cursor, or announces the gap, which
            // `recoverMirror` answers.
            catchUp: ({ first }) => (first ? readFirstTables() : Promise.resolve()),
            publish: (connectionState) => {
              if (!isStale()) updateRuntimeSnapshot({ connectionState })
            },
            onOnline: async ({ first }) => {
              if (first) await installHostServices(planes)
              settled()
            },
            onRefused: (refusal) => {
              log.warn("companion: host refused the manifest", {
                code: refusal.code,
                error: refusal.message,
              })
            },
            onRetry: ({ error, delayMs }) => {
              log.warn("companion: connection recovery failed", {
                error: error instanceof Error ? error.message : String(error),
                retryInMs: delayMs,
              })
              settled()
            },
            onUnauthenticated: settled,
          })
          addHostCleanup(() => {
            link.stop()
            settled()
          })
        })
      }

      /** What the phone offers and asks of a Host it is linked to; installed once. */
      const installHostServices = async (planes: PlaneHealthSource) => {
        if (isStale()) return
        addHostCleanup(installForegroundSync())
        addHostCleanup(await installNetworkSync())
        addHostCleanup(await installResumeSync())

        addHostCleanup(installCapabilityReporter({ call: transport.call.bind(transport), planes }))
        addHostCleanup(
          installRemoteStepServer({
            transport,
            getDeviceId: () => loadCompanionConfig()?.deviceId,
          })
        )
        const retryPush = (registration?: PushRegistration) => {
          void registerAndReportPush(registration).catch((error) => {
            log.warn("companion: push token refresh failed", {
              error: error instanceof Error ? error.message : String(error),
            })
          })
        }
        try {
          addHostCleanup(await subscribeToPushTokenChanges(retryPush))
        } catch (error) {
          log.warn("companion: push token listener unavailable", {
            error: error instanceof Error ? error.message : String(error),
          })
        }
        if (isStale()) return
        addHostCleanup(onHostReachable(planes, () => retryPush()))
        await registerAndReportPush()
      }
      // ADR-0245: a restricted device holds no Host capability. The event
      // socket's ticket needs `host.observe`, every table sync-down reads
      // needs a grant, and the capability report, the remote step server and
      // push registration are Host calls it may not make, so the sync stage
      // and every installer after it are skipped instead of collecting
      // refusals. What it can reach — its granted workspaces, through the
      // workspace file commands — is plain RPC, so it is online whenever the
      // RPC plane is; a phone transport without plane health stays online
      // and each call reports its own failure.
      function bootGrantScoped() {
        hostStageSettled = true
        endMobileBootStage("host", { detail: "linked" })
        skipMobileBootStagesAfter("host")
        markMobileBootSettled()
        const planeTransport = asPlaneHealthSource(transport)
        if (planeTransport) {
          updateRuntimeSnapshot({
            connectionState: grantScopedConnectionState(planeTransport.getPlaneHealth().rpc),
          })
          addHostCleanup(
            planeTransport.onPlaneHealthChange((health) => {
              updateRuntimeSnapshot({ connectionState: grantScopedConnectionState(health.rpc) })
            })
          )
        } else {
          updateRuntimeSnapshot({ connectionState: "online" })
        }
        log.info("companion: device holds no Host capability; booted on its workspace grants")
      }

      const linking = linkHost()
      const first = await Promise.race([linking.then(() => "linked" as const), firstFailure])
      if (first === "retrying") {
        linking.catch((error) => {
          if (isStale()) return
          log.warn("companion: Host bindings failed after the Host came back", {
            error: error instanceof Error ? error.message : String(error),
          })
        })
      }
    }

    const unregisterController = registerMobileHostBindingController({
      start: startHostBindings,
      stop: stopHostBindings,
    })
    addNativeCleanup(unregisterController)

    const onConfigChanged = () => {
      void restartMobileHostBindings().catch((error) => {
        log.warn("companion: failed to restart Host bindings", {
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }
    window.addEventListener("cognia:companion-config-changed", onConfigChanged)
    addNativeCleanup(() =>
      window.removeEventListener("cognia:companion-config-changed", onConfigChanged)
    )

    let permissionGranted = false
    const onPermissionGranted = () => {
      void reportPushForActiveHostRef.current().catch((error) => {
        log.warn("companion: permission-triggered push registration failed", {
          error: error instanceof Error ? error.message : String(error),
        })
      })
      // A mounted permission CTA and the foreground check may observe the same grant.
      if (permissionGranted) return
      permissionGranted = true
      // A restored (or previously refused) backup reminder may be listed as
      // pending with no alarm behind it; arm it now that it can post.
      void rearmBackupReminder().then((outcome) => {
        if (outcome === "failed") {
          permissionGranted = false
          log.warn("companion: backup reminder could not be re-armed")
        }
      })
    }
    addNativeCleanup(subscribeNotificationPermissionGranted(onPermissionGranted))

    // Settles once the boot below has started the selected Host (or stopped
    // trying). A push tap that has to switch Hosts waits for it, so its switch
    // never shares the boot's restart of the previously selected Host.
    let markBootSettled: () => void = () => undefined
    const bootSettled = new Promise<void>((resolve) => {
      markBootSettled = resolve
    })
    // The latest tap that is still being routed to its Host; a newer tap or
    // the end of this lifecycle aborts it.
    let pendingTap: AbortController | null = null
    addNativeCleanup(() => pendingTap?.abort())
    // How a push tap, and a push's Notification Center record, opens on the
    // Host that sent it (`lib/companion/push-host.ts`).
    const routeOnPushHost: PushTapRouter = (deviceId, open) => {
      pendingTap?.abort()
      const tap = new AbortController()
      pendingTap = tap
      void routePushTapToItsHost(deviceId, {
        localAccountId: () => mobileCompanionAccountId(useAccountStore.getState()),
        subscribeAccount: (listener) => useAccountStore.subscribe(listener),
        book: companionCredentialBook(),
        bootSettled,
        switchHost: ({ localAccountId, hostId }) =>
          switchCompanionHost({ accountId: localAccountId, hostId, platform: "mobile" }),
        signal: tap.signal,
      }).then((outcome) => {
        if (pendingTap === tap) pendingTap = null
        if (tap.signal.aborted) return
        switch (outcome.kind) {
          case "open":
            open()
            return
          case "switched":
            toast.success(tRef.current("pushHostSwitched", { name: outcome.label }))
            open()
            return
          case "unpaired":
            toast.error(tRef.current("pushHostUnpaired"))
            return
          case "ambiguous":
            toast.error(tRef.current("pushHostAmbiguous"))
            return
          case "failed":
            log.warn("companion: could not open a push on its Host", {
              error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
            })
            toast.error(
              outcome.label
                ? tRef.current("pushHostSwitchFailed", { name: outcome.label })
                : tRef.current("pushHostUnreadable")
            )
            return
          case "dropped":
            return
        }
      })
    }
    addNativeCleanup(registerPushTapRouter(routeOnPushHost))

    void (async () => {
      // FIRST: create the window.Capacitor.Plugins.* proxies. Capacitor Android
      // injects only the transport bridge — without this every lib/capacitor/*
      // wrapper (splash, haptics, camera, openSettings, …) silently no-ops.
      // Must run before any other native call below. Best-effort + self-logs.
      beginMobileBootStage("bridge")
      const bridge = await registerNativePlugins()
      if (cancelled) return
      endMobileBootStage(
        "bridge",
        bridge.kind === "unavailable"
          ? { status: "failed", detail: "unavailable" }
          : { detail: "registered" }
      )
      // Unblock the theme-sync effect now that the plugin proxies exist
      // (best-effort even when registration reported unavailable — the
      // wrappers degrade to `unsupported` on their own).
      setPluginsReady(true)

      // Hide native splash now that React has painted. Best-effort — if the
      // plugin is missing this is a no-op.
      void hideSplash(300)
      // Ensure the LocalNotifications channel exists so offline-queue
      // backstops (Wave 3) can fire later without permission prompt churn.
      void ensureNotifChannel({
        id: NOTIF_CHANNEL_ID,
        name: "cognia",
        description: "Pairing, sync, and offline-queue notifications",
        importance: 4,
      })
      void ensureNotifChannel({
        id: SILENT_NOTIF_CHANNEL_ID || "cognia-silent",
        name: "cognia (silent)",
        description: "Silent notifications when notification sound is disabled",
        importance: 2,
      })

      // Explicit user navigation always outranks a recovered share, including
      // when the native lookup settles after a tap.
      let navigation = 0
      // Local-notification taps (backup-due / offline-queue reminders).
      // Schedulers stamp `extra.route` with an in-app path; a tap
      // foregrounds the app and this routes it. Without the listener the
      // tap lands on whatever screen was last open.
      const localNotifUnsub = await onLocalNotifAction((action) => {
        const route = action.notification.extra?.route
        if (typeof route === "string" && route.startsWith("/") && !route.startsWith("//")) {
          navigation++
          routerRef.current.push(route)
        }
      })
      if (localNotifUnsub) addNativeCleanup(localNotifUnsub)

      // Subscribe to deeplink routes. OAuth callbacks resolve through their
      // own awaitCallback subscription; the router below handles session,
      // share-target, and pair-qr routes that arrive while the app is
      // foregrounded.
      const navigators = {
        ...makeRouterNavigators(routerRef.current),
        isSignInCallbackAwaited: isOAuthCallbackAwaited,
        reportOrphanSignInCallback: () => toast.info(tRef.current("signInInterrupted")),
      }

      // Subscribe once for the whole mobile session, including welcome/pair
      // screens. Pairing can complete without remounting this provider, so a
      // late permission grant must not depend on another boot or navigation.
      // What a tapped push opens; null for a foreground delivery or one that
      // names nothing to open.
      const tapTarget = (delivery: PushDelivery): (() => void) | null => {
        if (delivery.foreground) return null
        // A needs-input push names the decision itself; the session alone would
        // open the conversation and leave the person to find what is blocked.
        const decisionHref = needsInputTapHref(delivery.data)
        if (decisionHref) return () => routerRef.current.push(decisionHref)
        const workflowHref = workflowPushTapHref(delivery.data)
        if (workflowHref) return () => routerRef.current.push(workflowHref)
        const sessionId =
          typeof delivery.data?.sessionId === "string" ? delivery.data.sessionId : null
        if (sessionId) {
          const messageId =
            typeof delivery.data?.href === "string"
              ? messageOfInboxHref(delivery.data.href)
              : undefined
          return messageId
            ? () => routerRef.current.push(`/${buildSessionHref(sessionId, messageId)}`)
            : () => navigators.pushSession(sessionId)
        }
        // A tapped run-approval push opens the page whose approvals card
        // answers it, and never falls through to an unallowlisted href (ADR-0224 A7).
        if (
          typeof delivery.data?.interruptId === "string" &&
          delivery.data.interruptId.length > 0
        ) {
          const approvalHref = runApprovalTapHref(delivery.data)
          return approvalHref ? () => routerRef.current.push(approvalHref) : null
        }
        // General deep-link navigation for tapped remote pushes carrying `data.href` (F18).
        const rawHref = typeof delivery.data?.href === "string" ? delivery.data.href : null
        if (rawHref && rawHref.startsWith("/") && !rawHref.startsWith("//")) {
          return () => routerRef.current.push(rawHref)
        }
        return null
      }

      pushBridgeReady = installPushNotificationBridge((delivery) => {
        const open = tapTarget(delivery)
        if (!open) return
        navigation++
        // A newer tap supersedes one still being routed to its Host.
        pendingTap?.abort()
        pendingTap = null
        // A push names the device id its Host issued this phone; open it on
        // that Host, never on whichever Host happens to be selected.
        openOnPushHost(pushDeviceIdOf(delivery.data), open)
      }, pushTopic).then(addNativeCleanup, (error: unknown) => {
        if (cancelled) return
        log.warn("companion: push listener unavailable", {
          error: error instanceof Error ? error.message : String(error),
        })
        toast.error(tRef.current("pushUnavailable"))
      })
      if (cancelled) return

      // Warn once per launch when running on an Android System WebView older
      // than Chromium 111 (the baseline for Tailwind v4 `oklch()` tokens).
      void getDeviceInfo()
        .then((outcome) => {
          if (cancelled || outcome.kind !== "ok") return
          if (!isAndroidWebViewOutdated(outcome.value) || !outcome.value.webViewVersion) return
          log.warn("companion: outdated Android WebView detected", {
            webViewVersion: outcome.value.webViewVersion,
            minMajor: MIN_ANDROID_WEBVIEW_MAJOR,
          })
          toast.warning(
            tRef.current("webviewOutdated", {
              version: outcome.value.webViewVersion,
              minMajor: MIN_ANDROID_WEBVIEW_MAJOR,
            })
          )
        })
        .catch(() => {
          // Best-effort diagnostic check; never block boot.
        })

      const dispatchedRaw = new Set<string>()
      // A recreated Android Activity replays the share it was launched with
      // into this new web lifecycle; once the person finished with that share
      // (lib/capacitor/share-intent.ts) it must not open the share screen again.
      const dispatchUnlessFinishedShare = (route: DeeplinkRoute) => {
        if (route.kind === "share_target" && isShareFinished(route.shareId)) return
        navigation++
        dispatchRoute(route, navigators)
      }
      const deeplinkUnsub = await subscribeDeeplink((route) => {
        dispatchedRaw.add(route.raw)
        dispatchUnlessFinishedShare(route)
      })
      addNativeCleanup(deeplinkUnsub)

      // Cold start: when the app is launched BY a deeplink (share sheet,
      // notification tap, pair QR), `appUrlOpen` can fire before the listener
      // above registers — the URL only survives in `App.getLaunchUrl()`.
      // Replay it once, deduped against anything the live listener already
      // handled. No-op on plain launches (getLaunchRoute resolves null).
      const launchRoute = await getLaunchRoute()
      if (launchRoute && !cancelled && !navigation && !dispatchedRaw.has(launchRoute.raw)) {
        dispatchedRaw.add(launchRoute.raw)
        dispatchUnlessFinishedShare(launchRoute)
      }
      if (cancelled) return
      const showRecoveredShare = (shareId: string | null, at: number) => {
        if (!shareId || cancelled || navigation !== at || pathnameRef.current === "/share-target")
          return
        navigation++
        navigators.openShareTarget({ shareId, files: true })
      }
      if (!launchRoute && !navigation) {
        void nextPendingFileShare(isShareFinished)
          .then((shareId) => showRecoveredShare(shareId, 0))
          .catch(() => log.warn("companion-boot: pending shares could not be listed"))
      }

      // Settings can grant notifications while the CTA is unmounted. A share
      // extension can also leave new files without a URL launch on iOS.
      let paused: { since: number; navigation: number } | undefined
      addNativeCleanup(
        await subscribeAppStateChange(({ isActive }) => {
          if (!isActive) {
            paused = { since: Date.now(), navigation }
            return
          }
          void checkPermission().then((permission) => {
            if (cancelled || permission.kind !== "ok") return
            if (permission.value !== "granted") permissionGranted = false
            else if (!permissionGranted) onPermissionGranted()
          })
          const previous = paused
          paused = undefined
          if (
            !previous ||
            navigation !== previous.navigation ||
            pathnameRef.current === "/share-target"
          )
            return
          void listPendingShares().then((shares) => {
            const fresh = shares.findLast(
              ({ shareId, createdAt }) => createdAt >= previous.since && !isShareFinished(shareId)
            )
            showRecoveredShare(fresh?.shareId ?? null, previous.navigation)
          })
        })
      )
      if (cancelled) return

      // Android hardware back. Registering the listener disables the App
      // plugin's default (history back / exit at root), so re-implement it:
      // an open overlay closes first, exactly as the Escape key would close
      // it (most sheets, dialogs and menus push no history marker, so without
      // this the press navigated or backgrounded the app under them); then
      // history back keeps `useBackDismiss` sheets and SPA routes working; at
      // the root, minimize instead of exiting.
      // Must sit BEFORE the standalone/unpaired early-returns — the back
      // button has to work on /welcome and /pair too.
      const backUnsub = await subscribeBackButton(({ canGoBack }) => {
        if (dismissTopmostOverlayOnBack()) return
        if (canGoBack) {
          window.history.back()
        } else {
          void minimizeApp()
        }
      })
      addNativeCleanup(backUnsub)
      await restartMobileHostBindings()
    })().finally(markBootSettled)

    return () => {
      cancelled = true
      void stopHostBindings()
      for (const fn of nativeCleanup.splice(0)) dispose(fn)
    }
  }, [platform])

  return <>{children}</>
}

/** For a transport that reports no plane health: each call reports its own failure. */
const UNOBSERVED_PLANES: PlaneHealthSource = {
  getPlaneHealth: () => ({ rpc: "ready", events: "ready" }),
  onPlaneHealthChange: () => () => undefined,
}

/** The link observers of `CompanionTransport`; absent on other transports. */
interface LinkObservableTransport {
  onTierChange(handler: (tier: TransportTier) => void): () => void
  getConnectionState(): ConnectionState
  onConnectionStateChange(handler: (state: ConnectionState) => void): () => void
}
