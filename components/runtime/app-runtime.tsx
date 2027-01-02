"use client"

import { Suspense } from "react"
import dynamic from "next/dynamic"
import { AppToaster } from "@/components/appearance/app-toaster"
import { TooltipProvider } from "@/components/ui/tooltip"
import { LocaleGate, FullLocaleGate } from "@/components/providers/locale-gate"
import { LightweightProviders } from "@/components/providers/lightweight-providers"
import { SettingsHydrator } from "@/components/providers/settings-hydrator"
import { SettingsSyncProvider } from "@/components/providers/settings-sync-provider"
import { MobileSystemChromeSync } from "@/components/providers/mobile-system-chrome-sync"
import { AutoModeInitializer } from "@/components/providers/initializers/auto-mode-initializer"
import { TauriProvider } from "@/components/providers/tauri-provider"
import { LoggerProvider } from "@/components/providers/logger-provider"
import { RecoveryBootGate } from "@/components/providers/recovery-boot-gate"
import { OnboardingGate } from "@/components/providers/onboarding-gate"
import { AccountAutoLock } from "@/components/account/account-auto-lock"
import { AccountGate } from "@/components/account/account-gate"
import { CloudSignInGate } from "@/components/account/cloud-sign-in-gate"
import { AccountStoreInitializer } from "@/components/providers/initializers/account-store-initializer"
import { SubscriptionInitializer } from "@/components/providers/initializers/subscription-initializer"
import { PluginRuntimeInitializer } from "@/components/providers/initializers/plugin-runtime-initializer"
import { PluginCogsetInitializer } from "@/components/providers/initializers/plugin-cogset-initializer"
import { ChatMiddlewareFlagInitializer } from "@/components/providers/initializers/chat-middleware-flag-initializer"
import { DeveloperModeInitializer } from "@/components/providers/initializers/developer-mode-initializer"
import { TelemetrySessionInitializer } from "@/components/providers/initializers/telemetry-session-initializer"
import { ApprovalJournalInitializer } from "@/components/providers/initializers/approval-journal-initializer"
import { AuditRetentionInitializer } from "@/components/providers/initializers/audit-retention-initializer"
import { StorageRetentionInitializer } from "@/components/providers/initializers/storage-retention-initializer"
import { ModuleRuntimeHost } from "@/components/providers/initializers/module-runtime-host"
import { StoragePersistenceInitializer } from "@/components/providers/initializers/storage-persistence-initializer"
import { ProjectStoreInitializer } from "@/components/providers/initializers/project-store-initializer"
import { PromptOverridesInitializer } from "@/components/providers/initializers/prompt-overrides-initializer"
import { IssueTrackerInitializer } from "@/components/providers/initializers/issue-tracker-initializer"
import { PlanNotificationInitializer } from "@/components/providers/initializers/plan-notification-initializer"
import { ImNotifyInitializer } from "@/components/providers/initializers/im-notify-initializer"
import { WindowTitleInitializer } from "@/components/providers/initializers/window-title-initializer"
import { ContextKeysInitializer } from "@/components/providers/initializers/context-keys-initializer"
import { SessionFocusInitializer } from "@/components/providers/initializers/session-focus-initializer"
import { DockPagesLifecycleInitializer } from "@/components/providers/initializers/dock-pages-lifecycle-initializer"
import { AppShortcutDispatcher } from "@/components/providers/app-shortcut-dispatcher"
import { BootCapabilityRouteActivator } from "@/components/providers/initializers/boot-capability-route-activator"
import { BootProfileStartupProbe } from "@/components/providers/initializers/boot-profile-startup-probe"
import { WindowLivenessInitializers } from "@/components/providers/initializers/window-liveness-initializers"
import { PwaLifecycleInitializer } from "@/components/providers/initializers/pwa-lifecycle-initializer"
import { PwaBadgeInitializer } from "@/components/providers/initializers/pwa-badge-initializer"
import { RendererPerfInitializer } from "@/components/providers/initializers/renderer-perf-initializer"
import {
  MobileNativeSplashInitializer,
  MobileOnlyInitializers,
} from "@/components/providers/initializers/mobile-only-initializers"
import { PlatformDesktopInitializers } from "@/components/runtime/platform-desktop-initializers"
import { PlatformDesktopSources } from "@/components/runtime/platform-desktop-sources"
import { AllowedRootsSyncProvider } from "@/components/providers/allowed-roots-sync-provider"
import { A2UIDispatchProvider } from "@/components/providers/a2ui-dispatch-provider"
import { A2UIBuiltInActionsProvider } from "@/components/providers/a2ui-built-in-actions-provider"
import { PluginToolDispatchProvider } from "@/components/providers/plugin-tool-dispatch-provider"
import { PluginModalRoot } from "@/components/plugins/dialogs/plugin-modal-root"
import { PluginConsentOverlay } from "@/components/plugins/dialogs/plugin-consent-overlay"
import { ProcessApprovalDialog } from "@/components/plugins/dialogs/process-approval-dialog"
import { EndpointRequestDialog } from "@/components/plugins/endpoints/endpoint-request-dialog"
import "@/components/plugins/processes/provide-process-view"
import { PluginPermissionRequestHost } from "@/components/plugins/plugin-permission-request-host"
import { PluginDataSnapshotSpaceHost } from "@/components/plugins/plugin-data-snapshot-space-host"
import { PythonPreparePromptHost } from "@/components/plugins/python/python-prepare-prompt-host"
import { PluginConnectionPromptHost } from "@/components/plugins/auth/plugin-connection-prompt-host"
import { PluginUpdateToaster } from "@/components/plugins/plugin-update-toaster"
import { PluginEnableFailureToaster } from "@/components/plugins/plugin-enable-failure-toaster"
import { PluginErrorToaster } from "@/components/plugins/plugin-error-toaster"
import { SettingsLoadFailedBanner } from "@/components/error/settings-load-failed-banner"
import { DbUpgradeBlockedDialog } from "@/components/error/db-upgrade-blocked-dialog"
import { DiagnosticNotifier } from "@/components/error/diagnostic-notifier"
import { AccountSyncHost } from "@/components/account/sync/account-sync-host"
import { ComposerReferenceHost } from "@/components/chat/composer-reference-host"
import { HostConsentPrompt } from "@/components/host-consent/host-consent-prompt"
import { OrchestrationDispatchProvider } from "@/components/providers/orchestration-dispatch-provider"
import { SubscriptionUsageProvider } from "@/components/providers/subscription-usage-provider"
import { McpLogProvider } from "@/components/providers/mcp-log-provider"
import { SidecarSpanProvider } from "@/components/providers/sidecar-span-provider"
import {
  BackgroundApplier,
  ComponentStyleApplier,
  CursorApplier,
  DensityApplier,
  MotionApplier,
  RadiusApplier,
  StylePackApplier,
  TypographyApplier,
} from "@/lib/appearance"
import { CustomThemeApplier } from "@/lib/appearance/custom-theme-applier"
import { PluginThemeApplier } from "@/lib/appearance/plugin-theme-applier"
import { DataAdapterProvider } from "@/lib/data-hooks/context"
import { AgentExecutionHandleProvider } from "@/components/providers/agent-execution-handle-provider"
import { AgentChatRuntimeProvider } from "@/hooks/chat/use-agent-chat"
import { dexieAdapter } from "@/lib/data-hooks/dexie-adapter"
import { ExposeTestGlobals } from "@/lib/dev/expose-test-globals"
import { ModuleEffectsHost } from "@/components/providers/initializers/module-effects-host"
import {
  LightweightRouteShell,
  RuntimeThemeProvider,
} from "@/components/runtime/lightweight-route-shell"
import {
  GlobalErrorCaptureInitializer,
  RuntimeInitializerBoundary,
} from "@/components/runtime/runtime-initializer-boundary"

// Defer heavy post-boot background hosts and idle-null modals out of the root
// layout chunk so initial shell paint and secondary Tauri overlays stay lean.
const BrowserCompanionAgentInitializer = dynamic(
  () =>
    import("@/components/providers/initializers/browser-companion-agent-initializer").then(
      (m) => m.BrowserCompanionAgentInitializer
    ),
  { ssr: false }
)
const DeferredBootInitializers = dynamic(
  () =>
    import("@/components/providers/initializers/deferred-boot-initializers").then(
      (m) => m.DeferredBootInitializers
    ),
  { ssr: false }
)
const BackupSchedulerProvider = dynamic(
  () =>
    import("@/components/providers/backup-scheduler-provider").then(
      (m) => m.BackupSchedulerProvider
    ),
  { ssr: false }
)
const WebDavStartupPromptProvider = dynamic(
  () =>
    import("@/components/providers/webdav-startup-prompt-provider").then(
      (m) => m.WebDavStartupPromptProvider
    ),
  { ssr: false }
)
const CompanionEventBridgeProvider = dynamic(
  () =>
    import("@/components/providers/companion-event-bridge-provider").then(
      (m) => m.CompanionEventBridgeProvider
    ),
  { ssr: false }
)
const CanvasBridgeProvider = dynamic(
  () => import("@/components/providers/canvas-bridge-provider").then((m) => m.CanvasBridgeProvider),
  { ssr: false }
)
const ProjectCoordinatorHost = dynamic(
  () =>
    import("@/components/project-coordinator/project-coordinator-host").then(
      (m) => m.ProjectCoordinatorHost
    ),
  { ssr: false }
)
const OutboundAskDialog = dynamic(
  () => import("@/components/outbound/outbound-ask-dialog").then((m) => m.OutboundAskDialog),
  { ssr: false }
)
const CodeServerRelayGrantPrompt = dynamic(
  () =>
    import("@/components/editor/project/code-server-relay-grant-prompt").then(
      (m) => m.CodeServerRelayGrantPrompt
    ),
  { ssr: false }
)
const ThreadHandoffInboundPromptProvider = dynamic(
  () =>
    import("@/components/thread-handoff/thread-handoff-inbound-prompt").then(
      (m) => m.ThreadHandoffInboundPromptProvider
    ),
  { ssr: false }
)
const WorkflowRunToaster = dynamic(
  () => import("@/components/workflow/runs/workflow-run-toaster").then((m) => m.WorkflowRunToaster),
  { ssr: false }
)
const RunInputsHost = dynamic(
  () => import("@/components/workflow/run-inputs-host").then((m) => m.RunInputsHost),
  { ssr: false }
)
const CursorEffectLayer = dynamic(
  () => import("@/components/appearance/cursor-effect-layer").then((m) => m.CursorEffectLayer),
  { ssr: false }
)
const AmbientEffectLayer = dynamic(
  () => import("@/components/appearance/ambient-effect-layer").then((m) => m.AmbientEffectLayer),
  { ssr: false }
)
const PerfHudMount = dynamic(
  () => import("@/components/providers/initializers/perf-hud-mount").then((m) => m.PerfHudMount),
  { ssr: false }
)
const CaptureMount = dynamic(
  () => import("@/components/capture/capture-mount").then((m) => m.CaptureMount),
  { ssr: false }
)
const SkillRecorderRoot = dynamic(
  () => import("@/components/skills/recorder/recorder-root").then((m) => m.SkillRecorderRoot),
  { ssr: false }
)

import { installVectorRuntimeAdapters } from "@/lib/vector/runtime-adapters"

// Vector capabilities are registered when this module loads: the application
// layout imports it, so it runs on web, Tauri and Capacitor before any
// provider, initializer or page can reach the vector store. Not in
// `instrumentation-client.ts`: the adapters lazily import the chat and plugin
// graphs, which use `next/dynamic`, and Turbopack cannot place a dynamic import
// outside the app's client graph ("Parent client reference not found for
// next/dynamic import" on every route in `next dev`).
installVectorRuntimeAdapters()

/**
 * Compose the existing client runtime inside one RSC boundary. Passing the route
 * as children preserves server rendering without serializing a client-module
 * reference for every provider/initializer into every exported route payload.
 * Account, recovery and lightweight-route gates keep their original order.
 *
 * `shell` is the route inside the platform chrome, built by the application
 * frame (`app/(app)/app-frame.tsx`):
 * the platform shell belongs to the shell layer, which this foundation runtime
 * may not import (ADR-0250 §14). The lightweight branch renders the bare route
 * (`children`); only the full runtime renders `shell`.
 *
 * `companionBoot` is the platform-exclusive companion and sync boot host, built
 * by the same frame for the same reason: its providers are the initializer
 * shell's. Only the full runtime mounts it, where it always stood.
 */
export function AppRuntime({
  children,
  shell,
  companionBoot,
  pendingDialogs,
}: {
  children: React.ReactNode
  shell: React.ReactNode
  companionBoot: React.ReactNode
  pendingDialogs: React.ReactNode
}) {
  return (
    <RuntimeThemeProvider>
      {/* The window layout mounts these providers directly. Keep the path
          switch for prototypes, E2E fixtures and native 404 fallbacks. */}
      <LightweightRouteShell
        lightweightShell={<LightweightProviders>{children}</LightweightProviders>}
      >
        <GlobalErrorCaptureInitializer />
        <AccountStoreInitializer />
        <LocaleGate>
          {/* Reveals the hidden Tauri main window on first paint and starts
              the white-screen watchdog heartbeat. Mounted ABOVE AccountGate
              so a locked / first-run cold boot (which never renders the
              gate's children) still shows the themed lock/create screen
              immediately instead of an 8-second black window. Inside
              LocaleGate because the heartbeat consumes i18n. */}
          <WindowLivenessInitializers />
          <MobileNativeSplashInitializer />
          {/* Captures the browser's single-shot `beforeinstallprompt` into
              lib/pwa/install-state. Must sit ABOVE AccountGate: the event
              can fire while a locked vault holds the gate closed, and a
              missed capture strands the About "Install" button until
              reload. Web-only — returns null elsewhere. */}
          <PwaLifecycleInitializer />
          {/* A stuck Dexie schema upgrade hangs boot before AccountGate ever
              renders its children, so this sits ABOVE the gate for the same
              reason WindowLivenessInitializers does — otherwise the one
              screen explaining the freeze would itself be unreachable.
              Inside LocaleGate because it needs i18n. Renders null until
              `getDb()` actually gives up. */}
          <DbUpgradeBlockedDialog />
          {/* E2E transport/fixture seams must mount even when AccountGate is
              waiting on a first-open schema upgrade. The component is a
              production no-op unless NEXT_PUBLIC_E2E=1. */}
          <ExposeTestGlobals />
          <AccountGate>
            <SettingsHydrator />
            <AccountAutoLock />
            <FullLocaleGate waitForSettings>
              <SettingsSyncProvider>
                <TauriProvider>
                  <TooltipProvider>
                    <LoggerProvider>
                      {/* ADR-0102 §4 — the recovery boot gate. Sits here, and
                       * only here: after account unlock, locale, logging and
                       * Tauri IPC (the diagnostics shell needs all four), and
                       * ABOVE every plugin/background initializer below,
                       * because holding those back is what safe mode is.
                       * Renders its children unchanged on a healthy boot and
                       * synchronously on web/mobile, where there is no safe
                       * mode to enter. */}
                      <RecoveryBootGate>
                        {/* Appearance and system chrome appliers sit ABOVE
                         * CloudSignInGate and OnboardingGate so the login and
                         * first-run screens render with the user's live
                         * auto-mode phase, color/custom/plugin theme, style
                         * pack, and native mobile status/nav bars instead of
                         * falling back to an unstyled default theme. */}
                        <AutoModeInitializer />
                        <StylePackApplier />
                        <TypographyApplier />
                        <DensityApplier />
                        <RadiusApplier />
                        <MotionApplier />
                        <CursorApplier />
                        <BackgroundApplier />
                        <ComponentStyleApplier />
                        <CustomThemeApplier />
                        <PluginThemeApplier />
                        <MobileSystemChromeSync />
                        {/* Cloud identity (ADR-0149). BELOW recovery, so a
                         * broken app is repaired before anyone is asked to
                         * sign in, and ABOVE onboarding, because on a shared
                         * deployment the invitation comes first. Without a
                         * multi-tenant deployment it offers the official
                         * Cognia account once per profile (ADR-0215), then
                         * renders its children unchanged. */}
                        <CloudSignInGate>
                          {/* First-run routing (ADR-0122). Sits BELOW
                           * RecoveryBootGate — the app being broken outranks the
                           * question of whether the user is new — and ABOVE the
                           * shells, so a first-run device never paints the chat
                           * workspace behind the flow. It reads the settings row,
                           * so it must stay under SettingsHydrator. Renders its
                           * children unchanged for everyone already onboarded, and
                           * always on `/onboarding` itself so the Settings
                           * "run setup again" entry point works. */}
                          <OnboardingGate>
                            <RuntimeInitializerBoundary name="plugin-runtime">
                              <PluginRuntimeInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="plugin-cogset">
                              <PluginCogsetInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="developer-mode">
                              <DeveloperModeInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="telemetry-session">
                              <TelemetrySessionInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="chat-middleware-flag">
                              <ChatMiddlewareFlagInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="approval-journal">
                              <ApprovalJournalInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="subscription">
                              <SubscriptionInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="platform-desktop-initializers">
                              <PlatformDesktopInitializers />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="audit-retention">
                              <AuditRetentionInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="storage-retention">
                              <StorageRetentionInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="module-runtime-host">
                              <ModuleRuntimeHost />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="storage-persistence">
                              <StoragePersistenceInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="pwa-badge">
                              <PwaBadgeInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="project-store">
                              <ProjectStoreInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="prompt-overrides">
                              <PromptOverridesInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="issue-tracker">
                              <IssueTrackerInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="plan-notification">
                              <PlanNotificationInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="im-notify">
                              <ImNotifyInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="boot-capability-route-activator">
                              <Suspense fallback={null}>
                                <BootCapabilityRouteActivator />
                              </Suspense>
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="boot-profile-startup-probe">
                              <BootProfileStartupProbe />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="deferred-boot">
                              <DeferredBootInitializers />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="context-keys">
                              <ContextKeysInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="session-focus">
                              <SessionFocusInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="dock-pages-lifecycle">
                              <DockPagesLifecycleInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="browser-companion-agent">
                              <BrowserCompanionAgentInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="app-shortcut-dispatcher">
                              <AppShortcutDispatcher />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="window-title">
                              <WindowTitleInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="backup-scheduler">
                              <BackupSchedulerProvider>{null}</BackupSchedulerProvider>
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="webdav-startup-prompt">
                              <WebDavStartupPromptProvider>{null}</WebDavStartupPromptProvider>
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="companion-event-bridge">
                              <CompanionEventBridgeProvider>{null}</CompanionEventBridgeProvider>
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="canvas-bridge">
                              <CanvasBridgeProvider>{null}</CanvasBridgeProvider>
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="companion-boot">
                              {companionBoot}
                            </RuntimeInitializerBoundary>
                            <AllowedRootsSyncProvider>
                              <A2UIDispatchProvider>
                                {/* Global, single-instance built-in A2UI action handling
                                      (calculator/timer/todo/…). Renders null — mounted here
                                      so every route's surfaces are interactive. */}
                                <A2UIBuiltInActionsProvider />
                                <PluginToolDispatchProvider>
                                  <DataAdapterProvider adapter={dexieAdapter}>
                                    <SubscriptionUsageProvider>
                                      <McpLogProvider>
                                        <SidecarSpanProvider>
                                          <PlatformDesktopSources>
                                            {/* id="app" is the scope root for user
                                                  custom CSS when `customCssScope` is
                                                  "app" (see lib/appearance/custom-css/apply).
                                                  display:contents keeps it box-less but
                                                  still a valid @scope (#app) root. */}
                                            <AgentExecutionHandleProvider>
                                              <AgentChatRuntimeProvider>
                                                <ProjectCoordinatorHost />
                                                <div
                                                  id="app"
                                                  data-bg-target="global"
                                                  className="contents"
                                                >
                                                  {shell}
                                                </div>
                                              </AgentChatRuntimeProvider>
                                            </AgentExecutionHandleProvider>
                                          </PlatformDesktopSources>
                                        </SidecarSpanProvider>
                                      </McpLogProvider>
                                    </SubscriptionUsageProvider>
                                  </DataAdapterProvider>
                                </PluginToolDispatchProvider>
                              </A2UIDispatchProvider>
                            </AllowedRootsSyncProvider>
                            <RuntimeInitializerBoundary name="plugin-modal-root">
                              <PluginModalRoot />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="plugin-consent-overlay">
                              <PluginConsentOverlay />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="process-approval-dialog">
                              <ProcessApprovalDialog />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="endpoint-request-dialog">
                              <EndpointRequestDialog />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="plugin-permission-request-host">
                              <PluginPermissionRequestHost />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="plugin-data-snapshot-space-host">
                              <PluginDataSnapshotSpaceHost />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="python-prepare-prompt-host">
                              <PythonPreparePromptHost />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="plugin-connection-prompt-host">
                              <PluginConnectionPromptHost />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="plugin-update-toaster">
                              <PluginUpdateToaster />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="plugin-enable-failure-toaster">
                              <PluginEnableFailureToaster />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="plugin-error-toaster">
                              <PluginErrorToaster />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="diagnostic-notifier">
                              <DiagnosticNotifier />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="pending-dialogs">
                              {pendingDialogs}
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="outbound-ask-dialog">
                              <OutboundAskDialog />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="account-sync-host">
                              <AccountSyncHost />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="composer-reference-host">
                              <ComposerReferenceHost />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="host-consent-prompt">
                              <HostConsentPrompt />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="code-server-relay-grant-prompt">
                              <CodeServerRelayGrantPrompt />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="thread-handoff-inbound-prompt">
                              <ThreadHandoffInboundPromptProvider />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="workflow-run-toaster">
                              <WorkflowRunToaster />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="workflow-run-inputs">
                              <RunInputsHost />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="orchestration-dispatch">
                              <OrchestrationDispatchProvider />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="renderer-perf">
                              <RendererPerfInitializer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="perf-hud">
                              <PerfHudMount />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="module-effects-host">
                              <ModuleEffectsHost />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="cursor-effect-layer">
                              <CursorEffectLayer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="ambient-effect-layer">
                              <AmbientEffectLayer />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="capture-mount">
                              <CaptureMount />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="skill-recorder-root">
                              <SkillRecorderRoot />
                            </RuntimeInitializerBoundary>
                            <RuntimeInitializerBoundary name="settings-load-failed-banner">
                              <SettingsLoadFailedBanner />
                            </RuntimeInitializerBoundary>
                            <AppToaster />
                            <RuntimeInitializerBoundary name="mobile-only-initializers">
                              <MobileOnlyInitializers />
                            </RuntimeInitializerBoundary>
                          </OnboardingGate>
                        </CloudSignInGate>
                      </RecoveryBootGate>
                    </LoggerProvider>
                  </TooltipProvider>
                </TauriProvider>
              </SettingsSyncProvider>
            </FullLocaleGate>
          </AccountGate>
        </LocaleGate>
      </LightweightRouteShell>
    </RuntimeThemeProvider>
  )
}
