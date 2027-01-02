/**
 * Renderer-facing client for the desktop automation Tauri command surface.
 *
 * Every call delegates to `transport.call(...)` so the same module works in:
 *   - Tauri desktop (the only place automation actually runs)
 *   - Capacitor mobile (companion HTTP — server-side mirrors the same names)
 *   - Plain web (`WebStubTransport` rejects with UNSUPPORTED_PLATFORM)
 *
 * The `CallContext` argument tags every call with the consumer surface, the
 * plugin id (for plugin-surface calls), and target metadata used by the Rust
 * permission gate. Untagged calls default to `surface: "workflow"` on the
 * Rust side.
 */

import { safeUnlisten } from "@/lib/tauri/safe-unlisten"
import { transport } from "@/lib/tauri"
import { DEFAULT_CONSENT_TIMEOUT_MS } from "./consent-durations"
import type { ActionOutcome } from "./action-outcome"
import { supportsAppSessions } from "./app-sessions"
import { supportsBackgroundWindow } from "./background-window"
export * from "./background-window"

import type {
  ActionRequest,
  ActionResult,
  AppLocator,
  Capabilities,
  ElementInfo,
  ElementHandle,
  ElementRef,
  ExpandedElements,
  EventFilter,
  HostGetAppStateOptions,
  Locator,
  Point,
  Rect,
  RunningApplication,
  Screenshot,
  ScreenshotOpts,
  TreeOpts,
  UiStateRevision,
  UiTreeNode,
  ZoomedRegion,
} from "./types"
import type { OnlyWindow } from "./desktop-window"
import type {
  CallContext as PluginCallContext,
  Surface,
  UiaEventPayload,
} from "@cognia/plugin-contract/lib/automation/client"
export type { Surface, UiaEventPayload } from "@cognia/plugin-contract/lib/automation/client"

export interface CallContext extends PluginCallContext {
  /**
   * The one window the conversation may use. The host refuses any call that
   * reaches out of it. Stamped by the app from the conversation, never by a
   * plugin.
   */
  onlyWindow?: OnlyWindow
}

export type SessionEngineId = "native" | "agentDesktop"
export interface SessionEngineStatus {
  configGeneration: string
  configurationError: boolean
  recoveryToken: string | null
  revision: number
  desiredEngine: SessionEngineId
  effectiveEngine: SessionEngineId
  needsRestart: boolean
  agentDesktopAvailable: boolean
  candidateHealth: string
  health: string
  reasonCode: string | null
  binaryVersion: string | null
  profile: string | null
}

/** Tauri event name carrying live UI events from the Rust watcher threads. */
export const UIA_EVENT_NAME = "automation:uia-event"

/**
 * Listen for live UI events. Returns the unlisten fn. Kept out of the
 * `desktop` transport object because event listening is Tauri-only (the
 * companion HTTP transport has no event channel).
 */
export async function listenUiaEvents(
  handler: (payload: UiaEventPayload) => void
): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event")
  const off = await listen<UiaEventPayload>(UIA_EVENT_NAME, (event) => handler(event.payload))
  return () => safeUnlisten(off)
}

/**
 * Health snapshot for the screen-off virtual display. Mirrors Rust
 * `automation::virtual_display::VirtualDisplayHealth` (serde camelCase).
 */
export interface VirtualDisplayHealth {
  available: boolean
  installed: boolean
  backend: string
  driverVersion: string
  activeMonitor: string
  lastError: string
}

/** Result of the settings "Test screen-off capture" probe. */
export interface VirtualDisplayProbeResult {
  width: number
  height: number
  nonBlack: boolean
  monitor: string
}

/** Mirror of `types.rs::FrontmostWindowCapture` (ADR-0194 §8). */
export interface FrontmostWindowCapture {
  screenshot: Screenshot
  appName: string
  bundleId: string | null
  windowTitle: string | null
  processId: number
  /** The captured window, in global logical points. */
  logicalBounds: Rect
  /** Pixels per logical point in `screenshot`. */
  scaleFactor: number
  /** A credential window was focused and the frame was blanked. */
  redacted: boolean
  /** The element focused when the shortcut fired (usually the composer). */
  focusBounds: Rect | null
  focusRole: string | null
}

/**
 * Stable `PermissionDenied` reasons the capture returns
 * (`worker.rs::CHAT_COPILOT_*`); anything else is a policy or backend refusal.
 */
export const CHAT_COPILOT_CAPTURE_REASONS = {
  selfWindow: "chat_copilot_self_window",
  screenRecordingRequired: "chat_copilot_screen_recording_required",
  noFrontmostApp: "chat_copilot_no_frontmost_app",
} as const

// Backend operations are fixed for this Host process. Keep live monitor data
// out of the cache and let a failed startup probe be tried again next turn.
const appSessionTools = new Set([
  "list_apps",
  "get_app_state",
  "query_elements",
  "expand_element",
  "perform_action",
  "zoom",
])
let localToolSupport: Promise<(name: string) => boolean> | undefined

export function localComputerUseToolSupport(): Promise<(name: string) => boolean> {
  return (localToolSupport ??= desktop.capabilities().then(
    (caps) => {
      const { hasScreenshot, hasInputSim } = caps
      const sessions = supportsAppSessions(caps)
      return (name: string) => {
        if (name.startsWith("desktop_window_")) return supportsBackgroundWindow(caps)
        if (appSessionTools.has(name)) return sessions
        // Both read the frame of a revision, which only a session has. A plugin
        // that has no revision calls `ctx.automation.findText` without one.
        if (name === "find_text") return sessions && hasScreenshot
        if (name === "click_text") return sessions && hasScreenshot && hasInputSim
        return true
      }
    },
    (error) => {
      localToolSupport = undefined
      throw error
    }
  ))
}

/**
 * A call that aborting `signal` stops in the Host: one that still waits for
 * consent or its turn does not run, and its prompt is taken back; one that is
 * under way stops at its next step. The promise then settles with what really
 * happened.
 */
async function stoppable<T>(
  ctx: CallContext,
  signal: AbortSignal | undefined,
  call: (ctx: CallContext) => Promise<T>
): Promise<T> {
  if (!signal) return call(ctx)
  signal.throwIfAborted()
  const operationId = crypto.randomUUID()
  const cancel = () =>
    void transport.call<void>("desktop_cancel_operation", { operationId }).catch(() => undefined)
  signal.addEventListener("abort", cancel, { once: true })
  try {
    return await call({ ...ctx, operationId })
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}

/** Calls that take a `signal` are {@link stoppable}. */
export const desktop = {
  capabilities(): Promise<Capabilities> {
    return transport.call<Capabilities>("desktop_capabilities", {})
  },

  getFocus(ctx?: CallContext): Promise<ElementInfo> {
    return transport.call<ElementInfo>("desktop_get_focus", { ctx })
  },

  listApps(ctx: CallContext = {}, signal?: AbortSignal): Promise<RunningApplication[]> {
    return stoppable(ctx, signal, (ctx) =>
      transport.call<RunningApplication[]>("desktop_list_apps", { ctx })
    )
  },

  getAppState(
    sessionId: string,
    locator: AppLocator,
    options: HostGetAppStateOptions = {},
    ctx: CallContext = {},
    signal?: AbortSignal
  ): Promise<UiStateRevision> {
    return stoppable(ctx, signal, (ctx) =>
      transport.call<UiStateRevision>("desktop_get_app_state", {
        args: { sessionId, locator, options, ctx },
      })
    )
  },

  /**
   * Crop the current revision's frame to one region, at the resolution it was
   * captured. Grounding on a high-resolution screen collapses when the whole
   * desktop is squeezed into a vision budget; looking again at just the region
   * of interest is the cheapest known remedy.
   */
  zoom(
    state: Pick<UiStateRevision, "sessionId" | "lineageId" | "revision">,
    region: Rect,
    ctx: CallContext = {},
    signal?: AbortSignal
  ): Promise<ZoomedRegion> {
    return stoppable(ctx, signal, (ctx) =>
      transport.call<ZoomedRegion>("desktop_zoom", {
        args: {
          sessionId: state.sessionId,
          lineageId: state.lineageId,
          revision: state.revision,
          region,
          ctx,
        },
      })
    )
  },

  queryElements(
    state: Pick<UiStateRevision, "sessionId" | "lineageId" | "revision">,
    locator: Locator,
    limit = 100,
    ctx: CallContext = {},
    signal?: AbortSignal
  ): Promise<UiTreeNode[]> {
    return stoppable(ctx, signal, (ctx) =>
      transport.call<UiTreeNode[]>("desktop_query_elements", {
        args: { ...state, locator, limit, ctx },
      })
    )
  },

  expandElement(
    handle: ElementHandle,
    continuationToken: string | null = null,
    limit = 250,
    ctx: CallContext = {},
    signal?: AbortSignal
  ): Promise<ExpandedElements> {
    return stoppable(ctx, signal, (ctx) =>
      transport.call<ExpandedElements>("desktop_expand_element", {
        args: { handle, continuationToken, limit, ctx },
      })
    )
  },

  performAction(
    request: ActionRequest,
    ctx: CallContext = {},
    signal?: AbortSignal
  ): Promise<ActionResult> {
    return stoppable(ctx, signal, (ctx) =>
      transport.call<ActionResult>("desktop_perform_action", { args: { request, ctx } })
    )
  },

  readTree(
    root: ElementRef | null,
    opts: TreeOpts = {},
    ctx: CallContext = {}
  ): Promise<ElementInfo[]> {
    return transport.call<ElementInfo[]>("desktop_read_tree", {
      args: { root, opts, ctx },
    })
  },

  screenshot(
    opts: ScreenshotOpts = {},
    ctx: CallContext = {},
    signal?: AbortSignal
  ): Promise<Screenshot> {
    return stoppable(ctx, signal, (ctx) =>
      transport.call<Screenshot>("desktop_screenshot", {
        args: { opts, ctx },
      })
    )
  },

  /**
   * ADR-0194 §8 — one read-only capture of the frontmost app window for the
   * desktop chat copilot. Gated on the dedicated `chatCopilot` surface (asks
   * every time unless that app is on the surface's own allow-list), refuses
   * Cognia's windows and password managers, and pins the target before the
   * prompt so answering it cannot change what is captured. Takes no context:
   * the surface is fixed host-side, so a caller cannot re-label the call.
   */
  captureFrontmostWindow(): Promise<FrontmostWindowCapture> {
    return transport.call<FrontmostWindowCapture>("desktop_capture_frontmost_window", {})
  },

  /**
   * Read the current cursor position in screen coordinates. Read-only call —
   * does not trigger a consent prompt regardless of tier.
   */
  cursorPosition(ctx?: CallContext): Promise<Point> {
    return transport.call<Point>("desktop_cursor_position", { ctx })
  },

  /**
   * Subscribe to live UI events (v1: `focus-changed` on Windows). Read-only
   * observing call. Events arrive on the `automation:uia-event` Tauri event
   * (see {@link UIA_EVENT_NAME} / {@link UiaEventPayload}); the returned
   * subscription id pairs with {@link desktop.unsubscribeEvents}.
   */
  subscribeEvents(filter: EventFilter = {}, ctx: CallContext = {}): Promise<number> {
    return transport.call<number>("desktop_subscribe_events", { filter, ctx })
  },

  /** Stop a live UI-event subscription started by {@link desktop.subscribeEvents}. */
  unsubscribeEvents(sub: number, ctx: CallContext = {}): Promise<void> {
    return transport.call<void>("desktop_unsubscribe", { sub, ctx })
  },

  /**
   * Resolve the topmost UI element at the given screen coordinates.
   * Read-only. Its reference is a locator, which may be saved and used later.
   */
  pickAtPoint(point: Point, ctx: CallContext = {}): Promise<ElementInfo> {
    return transport.call<ElementInfo>("desktop_pick_at_point", {
      args: { point, ctx },
    })
  },

  /** Pending broker prompts with their remaining time; does not answer them. */
  consentPending(): Promise<ConsentRequestEvent[]> {
    return transport.call<ConsentRequestEvent[]>("automation_consent_pending", {})
  },

  /**
   * Reply to a consent-request event raised by `automation:consent-request`.
   * `persist == true` means "always allow this kind of call for the rest of
   * the session". The `prompt` field MUST match the one received in the
   * event payload so the broker can register the session grant against the
   * same tuple.
   */
  consentRespond(args: {
    id: string
    allow: boolean
    persist?: boolean
    prompt?: ConsentPromptPayload
    /**
     * How long a `persist` grant should live, in ms. Ignored unless
     * `allow && persist`. Omitted = the broker's default window. The broker
     * also clamps the ceiling, so this is a request rather than a mandate —
     * see `lib/automation/consent-durations.ts`.
     */
    grantDurationMs?: number
  }): Promise<void> {
    return transport.call<void>("automation_consent_respond", { args })
  },

  /**
   * The host's in-memory audit ring, oldest first: the newest `limit` rows, or
   * all of them without it.
   */
  auditSnapshot(limit?: number): Promise<AuditEntry[]> {
    return transport.call<AuditEntry[]>(
      "automation_audit_snapshot",
      limit === undefined ? {} : { limit }
    )
  },

  /** Read the persisted permission settings. */
  settingsGet(): Promise<AutomationSettings> {
    return transport.call<AutomationSettings>("automation_settings_get", {})
  },

  sessionEngineGet(): Promise<SessionEngineStatus> {
    return transport.call<SessionEngineStatus>("automation_session_engine_get", {})
  },

  sessionEngineSet(
    expectedRevision: number,
    desiredEngine: SessionEngineId,
    expectedGeneration: string,
    recoveryToken?: string
  ): Promise<SessionEngineStatus> {
    return transport.call<SessionEngineStatus>("automation_session_engine_set", {
      expectedRevision,
      expectedGeneration,
      desiredEngine,
      ...(recoveryToken === undefined ? {} : { recoveryToken }),
    })
  },

  sessionEngineProbe(): Promise<SessionEngineStatus> {
    return transport.call<SessionEngineStatus>("automation_session_engine_probe", {})
  },

  /**
   * Change the fields in `patch` and nothing else, so two panels that save at
   * the same time both keep their change. The on/off switch is not a setting:
   * see `setEnabled`.
   */
  settingsSet(patch: AutomationSettingsPatch): Promise<AutomationSettingsChange> {
    return transport.call<AutomationSettingsChange>("automation_settings_set", { patch })
  },

  /**
   * The operator's on/off switch. On is the deliberate resume that ends an
   * emergency stop.
   *
   * Pass `haltsSeen` (`haltStatus().halts` as the operator's screen had it) and
   * a stop that happened since keeps automation off: the answer then says
   * `enabled: false`.
   */
  setEnabled(enabled: boolean, haltsSeen?: number): Promise<AutomationSettingsChange> {
    return transport.call<AutomationSettingsChange>(
      "automation_set_enabled",
      haltsSeen === undefined ? { enabled } : { enabled, haltsSeen }
    )
  },

  /** What automation has let go of since it was stopped or turned off. */
  haltStatus(): Promise<AutomationHaltStatus> {
    return transport.call<AutomationHaltStatus>("automation_halt_status", {})
  },

  /** Whether the runtime emergency kill switch is currently engaged. */
  killSwitchEngaged(): Promise<boolean> {
    return transport.call<boolean>("automation_kill_switch_engaged", {})
  },

  /**
   * Revoke local execution; the stop event reports whether cleanup has settled.
   * `saveError` says that the stop is in force but will not outlast a restart.
   */
  killSwitch(): Promise<{ saveError?: string } | null> {
    return transport.call<{ saveError?: string } | null>("automation_kill_switch", {})
  },

  /**
   * Screen-off (virtual display) — read-only health snapshot for the Settings
   * card status badge. Cheap; safe to poll.
   */
  virtualDisplayHealthProbe(): Promise<VirtualDisplayHealth> {
    return transport.call<VirtualDisplayHealth>("virtual_display_health_probe", {})
  },

  /** Trigger the UAC-elevated bundled virtual-display driver install. */
  virtualDisplaySetup(): Promise<void> {
    return transport.call<void>("virtual_display_setup", {})
  },

  /**
   * One-shot capture probe through the virtual display ("Test screen-off
   * capture" button): acquires, screenshots, checks non-black, releases.
   * Returns a summary — not the image bytes.
   */
  virtualDisplayProbe(): Promise<VirtualDisplayProbeResult> {
    return transport.call<VirtualDisplayProbeResult>("virtual_display_probe", {})
  },

  /**
   * A chat session was deleted: take down the virtual display if that session
   * was the one using it.
   */
  virtualDisplayRelease(sessionId: string): Promise<void> {
    return transport.call<void>("virtual_display_release", { args: { sessionId } })
  },
}

// --- Types mirrored from `src-tauri/src/automation/{audit,permission}.rs` ---
// Defined here rather than in types.ts because they're consumer-side only
// (Tauri command return shapes, not part of the core element/locator model).

/**
 * Payload of the `automation:consent-request` Tauri event. The renderer-side
 * overlay receives this and renders a Allow once / Always allow / Reject
 * floating card. The same `prompt` body must be echoed back to
 * `desktop.consentRespond` so the broker can register a session grant.
 */
export interface ConsentPromptPayload {
  command: string
  surface: Surface
  pluginId: string | null
  processName: string | null
  windowTitle: string | null
  /**
   * What the call will actually do — the shell command for `bash`, a
   * `create <path>` summary for `text_editor`. Present only for shell-class
   * actions; lets the overlay show the operator the real command instead of a
   * bare verb. Absent (`null`/`undefined`) for self-describing actions.
   */
  commandDetail?: string | null
  /**
   * Chat session this call belongs to. Part of the session-grant key, so a
   * grant created in one conversation never covers another. Absent for calls
   * with no chat context (workflow steps, the headless MCP proxy).
   */
  sessionKey?: string | null
}

/**
 * Full event payload — includes the broker id the renderer must pass back
 * to `desktop.consentRespond`, plus the timeout the broker honors.
 */
/**
 * Screen thumbnail attached to a consent request so a remote approver isn't
 * deciding blind. Display-only: it never affects the decision, the session
 * grant, or the audit row, and it rides the authenticated `/ws/events`
 * frame only — never a push payload.
 */
export interface ConsentThumbnail {
  /** Base64-encoded PNG (no `data:` prefix). */
  bytes: string
  width: number
  height: number
  /**
   * The capture was blanked because the host's foreground window is a
   * credential prompt. Surfaces render an explicit note so a black frame reads
   * as "it is touching a password box" rather than a broken image.
   */
  redacted: boolean
}

export interface ConsentRequestEvent extends ConsentPromptPayload {
  id: string
  timeoutMs: number
  /**
   * An approval covers this call only, so "don't ask again" is not offered.
   * Absent from hosts that do not say; they still refuse to store the grant.
   */
  oneShot?: boolean
  /** The action runs in a sandbox desktop, not on the host computer. */
  remote?: boolean
  /** What would be done, to which control. Absent for calls that say it all. */
  action?: ConsentAction | null
  /**
   * Absent when capture failed or nothing fit the transport's frame budget —
   * consumers degrade to the text-only rendering.
   */
  thumbnail?: ConsentThumbnail | null
}

export type ActionVerb =
  | "focus"
  | "click"
  | "doubleClick"
  | "rightClick"
  | "middleClick"
  | "drag"
  | "scroll"
  | "pressKey"
  | "typeText"
  | "setValue"
  | "selectText"
  | "secondaryAction"

/** Mirrors `consent/action.rs`. Text to be entered is only ever a length here. */
export interface ConsentAction {
  verb: ActionVerb
  app: string
  windowTitle?: string
  target?: {
    /** The platform's own role name, such as `AXButton`. */
    role?: string
    name?: string
    within?: string
    /** Set when several controls share this role and name. */
    position?: { index: number; total: number }
  }
  point?: Point
  textLength?: number
  keys?: string
  controlAction?: string
}

/** Payload of `automation:consent-settled`: the prompt can be closed everywhere. */
export interface ConsentSettledEvent {
  id: string
  outcome: "answered" | "expired" | "withdrawn"
}

export type AuditDecision = "allow" | "deny" | "consent"

export interface AuditEntry {
  id: string
  ts: number
  surface: Surface
  pluginId: string | null
  command: string
  processName: string | null
  windowTitle: string | null
  decision: AuditDecision
  reason: string | null
  durationMs: number
  error: string | null
  /**
   * The desktop action behind a `perform_action` row. `decision` says whether
   * the call was let through; `outcome` says whether anything was sent.
   */
  action?: {
    verb?: ActionVerb
    /** Absent when the call was refused or failed before it had a result. */
    outcome?: ActionOutcome
    detail?: string
  }
}

export type Tier = "off" | "whitelist" | "perCall"

export interface Whitelist {
  processNames: string[]
  windowTitlePatterns: string[]
}

export interface SurfacePolicy {
  tier: Tier
  whitelist?: Whitelist
}

export interface PluginSurfacePolicy extends SurfacePolicy {
  perPluginOverrides: Record<string, SurfacePolicy>
}

export interface PerSurfacePolicies {
  workflow: SurfacePolicy
  computerUse: SurfacePolicy
  mcp: SurfacePolicy
  plugin: PluginSurfacePolicy
  /**
   * ADR-0194 §8 — the desktop screen-chat copilot's single read-only capture.
   * Independent of the automation master switch and of Computer Use: `off` and
   * `perCall` both ask on every capture, `whitelist` skips the prompt only for
   * matching chat apps. It never escalates to input.
   */
  chatCopilot: SurfacePolicy
}

export interface AuditSettings {
  retentionDays: number
  exportEnabled: boolean
}

/**
 * Screenshot down-scaling applied Rust-side before frames reach vision
 * models. Disabled by default; 1280×800 (WXGA) is the Anthropic-recommended
 * sweet spot for computer-use click accuracy vs token cost.
 */
export interface ScreenshotScalingSettings {
  enabled: boolean
  maxWidth: number
  maxHeight: number
}

export interface AutomationSettings {
  enabled: boolean
  defaultTier: Tier
  whitelist: Whitelist
  perSurface: PerSurfacePolicies
  audit: AuditSettings
  redactScreenshots: boolean
  screenshotScaling: ScreenshotScalingSettings
  /**
   * `get_app_state` withholds a frame that is byte-identical to the one the
   * same app session last showed, sending `screenshotUnchanged` + a short
   * `screenshotNote` in its place. Default ON — a computer-use turn re-reads
   * state before and after every action, so a still window would otherwise
   * inline the same image twice per step.
   *
   * Applied in Rust (`automation::screenshot_dedup`) beside redaction and
   * scaling, and only for model-facing surfaces: the Settings → Automation
   * Inspector reads app state over `surface: "workflow"` and renders the frame
   * to a person, who must keep seeing it.
   */
  screenshotDedup: boolean
  /** Suppress the thread-scoped Computer Use picture-in-picture surface. */
  alwaysHidePictureInPicture: boolean
  /**
   * How long a Per-Call consent prompt waits for an answer before
   * fail-closing (rejecting). Default 90s — long enough for a push to reach a
   * backgrounded phone, be unlocked, and answered. The host clamps this to
   * `[MIN_CONSENT_TIMEOUT_MS, MAX_CONSENT_TIMEOUT_MS]`
   * (`lib/automation/consent-durations.ts`).
   */
  consentTimeoutMs: number
}

type DeepPatch<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPatch<T[K]> | (string extends K ? null : never) }
    : T

/** Only the fields to change. `null` removes an entry from a keyed map. */
export type AutomationSettingsPatch = DeepPatch<Omit<AutomationSettings, "enabled">>

export interface AutomationSettingsChange {
  /** What the host holds after the change. */
  settings: AutomationSettings
  /** The change is in force, but could not be saved and ends with a restart. */
  saveError?: string
}

/** Mirrors `kill_switch.rs` `HaltStatus`. The parts end one after the other. */
export interface AutomationHaltStatus {
  /** How often automation was stopped or turned off since the app started. */
  halts: number
  inputSettled: boolean
  /** The private display is still up, so the physical screen may be dark. */
  displayActive: boolean
  displayError?: string
  recording: boolean
}

export function defaultAutomationSettings(): AutomationSettings {
  return {
    enabled: false,
    defaultTier: "off",
    whitelist: { processNames: [], windowTitlePatterns: [] },
    perSurface: {
      workflow: { tier: "off" },
      computerUse: { tier: "off" },
      mcp: { tier: "off" },
      plugin: { tier: "off", perPluginOverrides: {} },
      chatCopilot: { tier: "off" },
    },
    audit: { retentionDays: 30, exportEnabled: true },
    redactScreenshots: false,
    // On by default. An un-scaled Retina frame inlines as several MB of base64
    // into `messages.parts` and a session's worth costs gigabytes of renderer
    // heap (`tests/e2e/mobile/chat-render-perf.baseline.json`). The canonical
    // Rust surface keeps model/source transforms together. Must match
    // `ScreenshotScalingSettings::default()` in the Rust crate — whichever side
    // answers first wins, so a mismatch reads as scaling that depends on boot
    // order.
    screenshotScaling: { enabled: true, maxWidth: 1280, maxHeight: 800 },
    screenshotDedup: true,
    alwaysHidePictureInPicture: false,
    consentTimeoutMs: DEFAULT_CONSENT_TIMEOUT_MS,
  }
}
