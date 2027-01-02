// Resolves which window "role" the current webview is playing. The desktop
// app opens one main window and several least-privilege secondary windows
// (the pet figure, the fleet island, the selection toolbar, the
// tray panel, the usage dock, the chat copilot, the recorder strip). They all
// load the shared root layout, so anything that must run once (a controller,
// boot initializers, the account gate, the wallpaper) gates on the role. The
// pet is the reason it began: its controller mounted in every window awarded
// XP twice.
//
// On the web there is a single browsing context → always "web". Under Tauri we
// read the current webview's label synchronously. `@tauri-apps/api` exposes the
// label only via the async `getCurrentWebviewWindow()` wrapper, but its
// internals read a synchronous global: `getCurrentWebview()` returns
// `window.__TAURI_INTERNALS__.metadata.currentWebview.label` (see
// node_modules/@tauri-apps/api/webview.js:28; the window variant lives at
// metadata.currentWindow.label, window.js:85). We replicate that read here so
// callers can gate render output without awaiting.
//
// A platform fact, so it lives in the foundation layer: every shell, kernel
// member and module may ask it (ADR-0250 §14). The window labels are kept in
// lockstep with the Rust code that opens each window.

import { isTauri } from "@/lib/platform/detect"

export type WindowRole =
  | "main"
  | "overlay"
  | "island"
  | "selection-toolbar"
  | "tray-panel"
  | "usage-dock"
  | "chat-copilot"
  | "recorder-controller"
  | "region-picker"
  | "pet-card"
  | "web"

/** Label given to the desktop-pet overlay window by the Rust `open_pet_window`. */
export const PET_WINDOW_LABEL = "pet"

/**
 * Label given to the fleet agent-monitor island overlay by the Rust
 * `open_island_window`. Kept in lockstep with
 * `fleet/island_window.rs:ISLAND_LABEL`.
 */
export const ISLAND_WINDOW_LABEL = "island"

/** Label for the transient system text-selection toolbar window. */
export const SELECTION_TOOLBAR_WINDOW_LABEL = "selection-toolbar"

/**
 * Label given to the tray quick-panel popover by the Rust `open_tray_panel`.
 * Kept in lockstep with `tray/panel.rs:TRAY_PANEL_LABEL`.
 */
export const TRAY_PANEL_WINDOW_LABEL = "tray-panel"

/**
 * Label given to the Capacity Dock edge rail by the Rust `usage_dock_open`.
 * Kept in lockstep with `usage_dock/mod.rs:USAGE_DOCK_LABEL`.
 */
export const USAGE_DOCK_WINDOW_LABEL = "usage-dock"

/**
 * Label given to the desktop chat copilot overlay by the Rust
 * `chat_copilot_open`. Kept in lockstep with
 * `chat_copilot/mod.rs:CHAT_COPILOT_LABEL`.
 */
export const CHAT_COPILOT_WINDOW_LABEL = "chat-copilot"

/** Label for the skill recorder's always-on-top control strip. */
export const RECORDER_CONTROLLER_WINDOW_LABEL = "recorder-controller"

/**
 * Label given to the desktop region picker's full-display overlay by
 * `capture/region_picker.rs:REGION_PICKER_LABEL`. Kept in lockstep with it.
 */
export const REGION_PICKER_WINDOW_LABEL = "region-picker"

/**
 * Label of the pet card window (ADR-0273 §4, §5): the glass card that shows
 * the pet conversation. It is a view over the main window's runtime and talks
 * to it through the pet card bridge (`lib/pet/card/`). The native window that
 * carries this label is built in plan WP5 (`open_pet_card`); until then no
 * window loads `/pet-card`.
 */
export const PET_CARD_WINDOW_LABEL = "pet-card"

interface TauriInternalsShape {
  metadata?: {
    currentWebview?: { label?: string }
    currentWindow?: { label?: string }
  }
}

/**
 * Read the current webview's label synchronously from the Tauri internals,
 * falling back to the window label, then to "main" when neither is present.
 */
function readWebviewLabel(): string | undefined {
  if (typeof window === "undefined") return undefined
  const internals = (window as unknown as { __TAURI_INTERNALS__?: TauriInternalsShape })
    .__TAURI_INTERNALS__
  const meta = internals?.metadata
  return meta?.currentWebview?.label ?? meta?.currentWindow?.label
}

/**
 * Resolve the current window's role.
 *
 * - Non-Tauri runtime → "web".
 * - Tauri, label "pet" → "overlay".
 * - Tauri, any other label (or missing) → "main".
 *
 * "overlay" is the pet figure's window: it renders presentation only and gets
 * its data from the main window, the one that holds the account database.
 *
 * @param getLabel Optional DI seam for tests; defaults to the synchronous
 *   Tauri internals read.
 */
export function getWindowRole(getLabel: () => string | undefined = readWebviewLabel): WindowRole {
  if (!isTauri()) return "web"
  const label = getLabel()
  if (label === PET_WINDOW_LABEL) return "overlay"
  if (label === ISLAND_WINDOW_LABEL) return "island"
  if (label === SELECTION_TOOLBAR_WINDOW_LABEL) return "selection-toolbar"
  if (label === TRAY_PANEL_WINDOW_LABEL) return "tray-panel"
  if (label === USAGE_DOCK_WINDOW_LABEL) return "usage-dock"
  if (label === CHAT_COPILOT_WINDOW_LABEL) return "chat-copilot"
  if (label === RECORDER_CONTROLLER_WINDOW_LABEL) return "recorder-controller"
  if (label === REGION_PICKER_WINDOW_LABEL) return "region-picker"
  if (label === PET_CARD_WINDOW_LABEL) return "pet-card"
  return "main"
}

/**
 * True for the transparent secondary overlay windows (the pet figure, the
 * fleet island and the other always-on-top strips). These load the shared
 * root layout but must render presentation only: no controllers, no
 * wallpaper, no account gate, no boot-time initializers — they are
 * least-privilege windows whose denied capabilities would otherwise log
 * spurious warnings.
 */
export function isSecondaryOverlayRole(role: WindowRole): boolean {
  return (
    role === "overlay" ||
    role === "island" ||
    role === "selection-toolbar" ||
    role === "tray-panel" ||
    role === "usage-dock" ||
    role === "chat-copilot" ||
    role === "recorder-controller" ||
    role === "region-picker" ||
    role === "pet-card"
  )
}

/**
 * True when the current webview runs the full app runtime — the main desktop
 * window or the browser/Capacitor shell ("main" / "web").
 *
 * The transparent pet figure window loads this same root layout but is
 * least-privilege (see `src-tauri/capabilities/pet.json`): they are granted
 * neither the notification, autostart, store, CLI, deep-link, nor
 * window-set-title permissions. Any boot-time hook that touches those APIs must
 * gate on this so it no-ops in a pet window instead of logging a
 * denied-capability warning. Mirrors the `role === "main" || "web"` gate
 * already used by `SettingsSyncProvider`.
 *
 * @param getLabel Optional DI seam for tests; forwarded to {@link getWindowRole}.
 */
export function isMainAppWindow(getLabel: () => string | undefined = readWebviewLabel): boolean {
  const role = getWindowRole(getLabel)
  return role === "main" || role === "web"
}

export function isBackgroundSmoke(): boolean {
  return (
    typeof window !== "undefined" && Reflect.get(window, "__COGNIA_BACKGROUND_SMOKE__") === true
  )
}
