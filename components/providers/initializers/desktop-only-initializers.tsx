"use client"

import dynamic from "next/dynamic"
import { useEffect, useSyncExternalStore } from "react"
import { useIsClient } from "@/hooks/ui/use-is-client"

import {
  getBootCapabilitySnapshot,
  isBootCapabilityRequested,
  markBootCapabilityReady,
  subscribeBootCapabilities,
} from "@/lib/boot/capabilities"
import { isTauri } from "@/lib/native/utils"
import { getWindowRole, isSecondaryOverlayRole } from "@/lib/platform/window-role"

// Client-mount gate shared via `@/hooks/ui/use-is-client`.

/**
 * Desktop-only boot initializers, consolidated behind a single runtime Tauri
 * gate.
 *
 * Each child below already no-ops on web / Capacitor (it self-gates on
 * `isTauri()` / native bridges and renders `null`), so they were previously
 * mounted unconditionally in `app/layout.tsx` and statically imported. That
 * pulled their entire subsystem module graphs (terminal boot, computer-use
 * kill switch, connector/plugin deep-link routers, CLI bridge, updater, pet
 * window, codex usage, crash/exit dialogs, automation consent) into the root
 * layout's eager graph — which the dev server must compile to render *any*
 * page, a primary driver of `pnpm dev` memory.
 *
 * Here they are `next/dynamic(ssr: false)` imports rendered only when
 * `isTauri()` is true. On the browser dev server the gate is false, so the
 * loaders never fire, so Turbopack never fetches — and therefore never
 * compiles — these chunks. `next build` still statically emits every chunk
 * into `out/`, so the Tauri desktop build loads them at runtime exactly as
 * before. Capacitor (also non-Tauri) keeps skipping them, which is correct —
 * they are desktop-only.
 *
 * The mounted guard makes the first client render match the server (both
 * `null`), so the shared static-export bundle hydrates without divergence
 * whether it boots in the browser, Tauri, or the Capacitor WebView.
 */
// NOTE: WindowShowInitializer + WebviewHeartbeatInitializer used to live here,
// but this whole bundle mounts *below* AccountGate — so on a locked/first-run
// cold boot (the common case) they never ran and the hidden window stayed black
// until the Rust 8s force-show fallback. They now mount in
// `WindowLivenessInitializers`, above the account gate. See that component.
const CodexUsageSchedulerInitializer = dynamic(
  () => import("./codex-usage-scheduler-initializer").then((m) => m.CodexUsageSchedulerInitializer),
  { ssr: false }
)
const AnthropicUsageSchedulerInitializer = dynamic(
  () =>
    import("./anthropic-usage-scheduler-initializer").then(
      (m) => m.AnthropicUsageSchedulerInitializer
    ),
  { ssr: false }
)
const CliSyncInitializer = dynamic(
  () => import("./cli-sync-initializer").then((m) => m.CliSyncInitializer),
  { ssr: false }
)
const ComputerUseKillSwitchInitializer = dynamic(
  () =>
    import("./computer-use-kill-switch-initializer").then(
      (m) => m.ComputerUseKillSwitchInitializer
    ),
  { ssr: false }
)
const DesktopTakeoverInitializer = dynamic(
  () => import("./desktop-takeover-initializer").then((m) => m.DesktopTakeoverInitializer),
  { ssr: false }
)
const WindowChoiceDialog = dynamic(
  () => import("@/components/automation/window-choice-dialog").then((m) => m.WindowChoiceDialog),
  { ssr: false }
)
const TerminalBootInitializer = dynamic(
  () => import("./terminal-boot-initializer").then((m) => m.TerminalBootInitializer),
  { ssr: false }
)
const EditorLspRuntimeInitializer = dynamic(
  () => import("./editor-lsp-runtime-initializer").then((m) => m.EditorLspRuntimeInitializer),
  { ssr: false }
)
const ManagedIdeBrokerInitializer = dynamic(
  () => import("./managed-ide-broker-initializer").then((m) => m.ManagedIdeBrokerInitializer),
  { ssr: false }
)
const LocalCharacterPackInitializer = dynamic(
  () => import("./local-character-pack-initializer").then((m) => m.LocalCharacterPackInitializer),
  { ssr: false }
)
const FleetHistorySinkInitializer = dynamic(
  () => import("./fleet-history-sink-initializer").then((m) => m.FleetHistorySinkInitializer),
  { ssr: false }
)
const WorkerRuntimeInitializer = dynamic(
  () => import("./worker-runtime-initializer").then((m) => m.WorkerRuntimeInitializer),
  { ssr: false }
)
const ExitLeaseReleaseInitializer = dynamic(
  () => import("./exit-lease-release-initializer").then((m) => m.ExitLeaseReleaseInitializer),
  { ssr: false }
)
const HarnessEvolutionInitializer = dynamic(
  () => import("./harness-evolution-initializer").then((m) => m.HarnessEvolutionInitializer),
  { ssr: false }
)
const PluginDeepLinkRouter = dynamic(
  () => import("@/components/plugins/plugin-deep-link-router").then((m) => m.PluginDeepLinkRouter),
  { ssr: false }
)
const ConsentOverlay = dynamic(
  () => import("@/components/automation/consent-overlay").then((m) => m.ConsentOverlay),
  { ssr: false }
)
const CliBridgeEventsBridge = dynamic(
  () => import("@/components/plugins/cli-bridge-events").then((m) => m.CliBridgeEventsBridge),
  { ssr: false }
)
const CrashReportDialog = dynamic(
  () => import("@/components/desktop/crash-report-dialog").then((m) => m.CrashReportDialog),
  { ssr: false }
)
const SelectionToolbarInitializer = dynamic(
  () => import("./selection-toolbar-initializer").then((m) => m.SelectionToolbarInitializer),
  { ssr: false }
)
// Sites recovery reaches the OS keyring and the local execution host, both of
// which only exist here; off the desktop every call throws and no Site
// notification could be produced anyway.
const SitesInitializer = dynamic(
  () => import("./sites-initializer").then((m) => m.SitesInitializer),
  { ssr: false }
)
const TrayPanelInitializer = dynamic(
  () => import("./tray-panel-initializer").then((m) => m.TrayPanelInitializer),
  { ssr: false }
)
// The Capacity Dock's main-window half (ADR-0165). Desktop-only because the
// rail is a native overlay window: there is nothing for it to feed anywhere
// else, and it self-gates on the dock being enabled on top of that.
const UsageDockInitializer = dynamic(
  () => import("./usage-dock-initializer").then((m) => m.UsageDockInitializer),
  { ssr: false }
)
// The task control island's main-window half. Desktop-only for the same reason
// as the Capacity Dock: the island is a native overlay window, and this is the
// only thing that gives it a projection to paint or executes its intents.
const IslandInitializer = dynamic(
  () => import("./island-initializer").then((m) => m.IslandInitializer),
  { ssr: false }
)
// The glance publisher (ADR-0225): builds the snapshot the tray panel window
// renders and runs its requests. Computes nothing until a consumer subscribes.
const GlancePublisherInitializer = dynamic(
  () => import("./glance-publisher-initializer").then((m) => m.GlancePublisherInitializer),
  { ssr: false }
)
// Router + Fusion chat runs are ledgered in this desktop window (ADR-0188); the
// initializer keeps breaker trips across restarts and seals runs a closed
// window left behind. Inert — nothing loaded, no database opened — while off.
const RouterFusionInitializer = dynamic(
  () => import("./router-fusion-initializer").then((m) => m.RouterFusionInitializer),
  { ssr: false }
)
// Provider keys paired devices sealed on this desktop host fill providers it
// has no key for, for work moved here from other devices (ADR-0224).
const HostProviderKeysInitializer = dynamic(
  () => import("./host-provider-keys-initializer").then((m) => m.HostProviderKeysInitializer),
  { ssr: false }
)
// The desktop chat copilot's main-window half (ADR-0194 §8): the capture
// command and the controller behind the `chat-copilot` overlay. Desktop-only
// because reading another app's window needs the native automation engine.
const ChatCopilotInitializer = dynamic(
  () => import("./chat-copilot-initializer").then((m) => m.ChatCopilotInitializer),
  { ssr: false }
)
// The desktop region picker's main-window half: its command, taking each
// confirmed selection into the chat, and saying why a session ended.
// Desktop-only because the picker freezes and reads the native display.
const RegionCaptureInitializer = dynamic(
  () => import("./region-capture-initializer").then((m) => m.RegionCaptureInitializer),
  { ssr: false }
)
const DictationInitializer = dynamic(
  () => import("./dictation-initializer").then((m) => m.DictationInitializer),
  { ssr: false }
)
// The browser's download history (ADR-0201): fed here, not by the pane, so a
// download from a headless agent session still lands in the history.
const BrowserDownloadsInitializer = dynamic(
  () => import("./browser-downloads-initializer").then((m) => m.BrowserDownloadsInitializer),
  { ssr: false }
)
const SessionImportWatchInitializer = dynamic(
  () => import("./session-import-watch-initializer").then((m) => m.SessionImportWatchInitializer),
  { ssr: false }
)
// Opt-in automatic crash-report submission (Settings → Diagnostics, ADR-0102):
// one pass per launch, a toast per receipt. Main window only, like the rest.
const DiagnosticAutoSubmitInitializer = dynamic(
  () =>
    import("./diagnostic-auto-submit-initializer").then((m) => m.DiagnosticAutoSubmitInitializer),
  { ssr: false }
)
// Live file sharing (ADR-0222 §7.5): pushes the effective file-sharing policy
// and the granted conversations' mount tables to this machine's host.
const FileShareHostSyncInitializer = dynamic(
  () => import("./file-share-host-sync-initializer").then((m) => m.FileShareHostSyncInitializer),
  { ssr: false }
)
// Paired viewers can ask for desktops before Settings or desktop tools open.
const DockerDesktopInventoryInitializer = dynamic(
  () =>
    import("@/hooks/automation/use-sandbox-connections").then(
      (m) => m.DockerDesktopInventoryInitializer
    ),
  { ssr: false }
)
export function DesktopOnlyInitializers() {
  const isClient = useIsClient()
  useSyncExternalStore(
    subscribeBootCapabilities,
    getBootCapabilitySnapshot,
    getBootCapabilitySnapshot
  )
  const requested = isBootCapabilityRequested("desktop-tools")
  const tauri = isClient && isTauri()
  const role = isClient ? getWindowRole() : "web"
  const secondary = isSecondaryOverlayRole(role)

  useEffect(() => {
    if (requested && isClient && !secondary) {
      markBootCapabilityReady("desktop-tools")
      // Non-Tauri shells (web/mobile) never mount `SelectionToolbarInitializer`,
      // so settle its dependent capability immediately under eager boot (#14).
      if (!tauri) markBootCapabilityReady("selection-toolbar-host")
    }
  }, [isClient, requested, secondary, tauri])

  if (!isClient) return null
  if (!tauri) return requested ? <EditorLspRuntimeInitializer /> : null

  // The transparent desktop-pet windows (sprite overlay + click popup) load this
  // same root layout, but every initializer bundled here is a MAIN-window boot
  // concern (window show/heartbeat, terminal + CLI bridges, local character-pack
  // disk scan, updater, deep-link routers, crash dialog). Running them in a
  // pet window is wasted work and actively wrong — e.g. the character-pack scan
  // calls `fs.read_dir`, which the least-privilege pet capabilities deny, logging
  // a spurious warning. Skip the whole bundle there; the pet windows start their
  // own cross-window bridge from the pet view, and need nothing here.
  if (secondary) return null

  return (
    <>
      {/* Native tray clicks work on every route, including the main boot
          profile. Their publisher and action listener must already be awake. */}
      <TrayPanelInitializer />
      <GlancePublisherInitializer />
      <DockerDesktopInventoryInitializer />
      {/* Consent must be reachable from chat/workflow calls before a desktop
          tools route is opened. This only subscribes to the gated broker. */}
      <ConsentOverlay />
      {/* A task may work on the desktop whatever page is open. */}
      <DesktopTakeoverInitializer />
      {/* Asked for by a voice call, which may be held in the pet card. */}
      <WindowChoiceDialog />
      {/* The region picker starts from the composer, the selection toolbar
          and a global shortcut on any route, and the host sends its results
          and end notices here alone. Its listener and command must be awake
          in the main boot profile too, or a capture waits undelivered and
          its end notice is lost until a desktop-tools route opens. */}
      <RegionCaptureInitializer />
      <DictationInitializer />
      {requested ? (
        <>
          <CodexUsageSchedulerInitializer />
          <AnthropicUsageSchedulerInitializer />
          <CliSyncInitializer />
          <ComputerUseKillSwitchInitializer />
          <TerminalBootInitializer />
          <EditorLspRuntimeInitializer />
          <ManagedIdeBrokerInitializer />
          <LocalCharacterPackInitializer />
          <FleetHistorySinkInitializer />
          <WorkerRuntimeInitializer />
          <ExitLeaseReleaseInitializer />
          <HarnessEvolutionInitializer />
          <PluginDeepLinkRouter />
          <CliBridgeEventsBridge />
          <CrashReportDialog />
          <DiagnosticAutoSubmitInitializer />
          <SelectionToolbarInitializer />
          <UsageDockInitializer />
          <IslandInitializer />
          <ChatCopilotInitializer />
          <SessionImportWatchInitializer />
          <BrowserDownloadsInitializer />
          <SitesInitializer />
          <FileShareHostSyncInitializer />
          <RouterFusionInitializer />
          <HostProviderKeysInitializer />
        </>
      ) : null}
    </>
  )
}

export default DesktopOnlyInitializers
