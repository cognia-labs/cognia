"use client"

/**
 * Device-local layout and filter preferences for the `/logs` workspace.
 *
 * The workspace exposes five channels — **logs / traces / diagnostics /
 * incidents / service** — defaulting to `logs`. Live transport health,
 * native-log readiness, and queue depth are configured in Settings → Logs →
 * Overview. Incidents carrying a receipt code are filtered via a boolean
 * toggle on the `incidents` channel rather than a separate view.
 *
 * The Traces channel also carries an `explore` / `dashboard` sub-view switch.
 * Only that switch lives here — the time range, filters, refresh cadence,
 * thresholds, and panel layout shared across both sub-views stay in
 * `stores/observability` so deep links and imported dashboard configs share
 * a single source of truth.
 */

import { create } from "zustand"
import { persist } from "zustand/middleware"

import { INCIDENT_CLIENT_STATES, type IncidentClientState } from "@/lib/diagnostic-service/types"
import {
  keepSavedState,
  oneOf,
  persistCoalescedLocalStorage,
  restoreFields,
} from "@/stores/persist-storage"
import { useObservabilityStore } from "@/stores/observability/observability-store"
import type { CrashLogLevelFilter, CrashLogSourceFilter } from "@/types/logging"

/**
 * The channels run local → remote:
 *
 * - `diagnostics` (labelled "Errors") is this machine's error-level logger
 *   entries — the in-memory recent-error buffer plus stored error/fatal (and
 *   diagnostic-origin warn) entries — and the native diagnostic snapshot
 *   taken with them. They are *logged* failures, not process crashes; the id
 *   stays `diagnostics` because `?channel=diagnostics` links already exist.
 * - `incidents` (labelled "Crash reports") is the native crash reports this
 *   device captured — Rust panics and minidumps on the desktop, the crash
 *   plugin's reports on mobile — with their consent and submission state.
 * - `service` is the diagnostic service's triage console (ADR-0102). It reads
 *   a remote host rather than local state, which is why it is a channel of its
 *   own rather than a filter on `incidents`: those are the crashes this
 *   machine captured, these are the ones a service accepted from everyone.
 */
export type LogWorkspaceView = "logs" | "traces" | "diagnostics" | "incidents" | "service"

/**
 * The Traces channel's two sub-views. `explore` is the per-trace surface
 * (list → timeline + waterfall → span detail); `dashboard` is the aggregate
 * panel grid. Both share one time range, one filter set, and one Dexie read
 * — see `TraceWorkspace`.
 */
export type TraceSubView = "explore" | "dashboard"

export const TRACE_SUB_VIEWS: readonly TraceSubView[] = ["explore", "dashboard"]

export type LogWorkspaceDensity = "compact" | "comfortable" | "spacious"
export type LogWorkspaceSource = "all" | "desktop" | "mobile"
/**
 * The Crash reports channel's lifecycle filter, using the service's own
 * `incident_state` vocabulary (snake_case, including `packaged`) so filter
 * values match stored incident states directly.
 */
export type IncidentStateFilter = "all" | IncidentClientState

export const INCIDENT_STATE_FILTERS: readonly IncidentStateFilter[] = [
  "all",
  ...INCIDENT_CLIENT_STATES,
]

export const LOG_WORKSPACE_VIEWS: readonly LogWorkspaceView[] = [
  "logs",
  "traces",
  "diagnostics",
  "incidents",
  "service",
]

/**
 * Detail-pane width bounds, shared by every channel with a resizable detail
 * pane (Errors, Crash reports, Service) so a user who widened one meant "detail
 * panes are too narrow", not "this one is".
 */
export const DEFAULT_DETAIL_WIDTH = 384
export const DETAIL_WIDTH_MIN = 280
export const DETAIL_WIDTH_MAX = 640

const DEFAULTS = {
  activeView: "logs" as LogWorkspaceView,
  density: "comfortable" as LogWorkspaceDensity,
  detailWidth: DEFAULT_DETAIL_WIDTH,
  activeSource: "all" as LogWorkspaceSource,
  incidentStateFilter: "all" as IncidentStateFilter,
  /** Filter the incidents channel to entries that carry a receipt code. */
  receiptsOnly: false,
  traceSubView: "explore" as TraceSubView,
  traceErrorsOnly: false,
  /**
   * The Errors channel's filters, stored here so switching channels and back
   * preserves them. Source and level persist across reloads; the search text
   * is session-only (see `partialize`) so a stale query does not make the list
   * appear unexpectedly empty days later.
   */
  crashSource: "all" as CrashLogSourceFilter,
  crashLevel: "all" as CrashLogLevelFilter,
  crashSearch: "",
}

/** The preferences a reload keeps; the crash search is not one of them. */
const { crashSearch: _crashSearch, ...PERSISTED_DEFAULTS } = DEFAULTS

function clamp(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return DEFAULT_DETAIL_WIDTH
  return Math.min(maximum, Math.max(minimum, value))
}

/** Narrow an untrusted value (deep link, stale persisted state) to a sub-view. */
export function resolveTraceSubView(
  raw: string | null | undefined,
  fallback: TraceSubView = DEFAULTS.traceSubView
): TraceSubView {
  return raw !== null && raw !== undefined && (TRACE_SUB_VIEWS as readonly string[]).includes(raw)
    ? (raw as TraceSubView)
    : fallback
}

/** Narrow an untrusted value (deep link, stale persisted state) to a channel. */
export function resolveLogWorkspaceView(
  raw: string | null | undefined,
  fallback: LogWorkspaceView = DEFAULTS.activeView
): LogWorkspaceView {
  return raw !== null &&
    raw !== undefined &&
    (LOG_WORKSPACE_VIEWS as readonly string[]).includes(raw)
    ? (raw as LogWorkspaceView)
    : fallback
}

interface LogWorkspaceState {
  activeView: LogWorkspaceView
  density: LogWorkspaceDensity
  detailWidth: number
  activeSource: LogWorkspaceSource
  incidentStateFilter: IncidentStateFilter
  receiptsOnly: boolean
  traceSubView: TraceSubView
  traceErrorsOnly: boolean
  crashSource: CrashLogSourceFilter
  crashLevel: CrashLogLevelFilter
  crashSearch: string
  setActiveView: (view: LogWorkspaceView) => void
  setDensity: (density: LogWorkspaceDensity) => void
  setDetailWidth: (width: number) => void
  setActiveSource: (source: LogWorkspaceSource) => void
  setIncidentStateFilter: (state: IncidentStateFilter) => void
  setReceiptsOnly: (receiptsOnly: boolean) => void
  setTraceSubView: (subView: TraceSubView) => void
  setTraceErrorsOnly: (errorsOnly: boolean) => void
  setCrashSource: (source: CrashLogSourceFilter) => void
  setCrashLevel: (level: CrashLogLevelFilter) => void
  setCrashSearch: (search: string) => void
  resetWorkspace: () => void
}

export const useLogWorkspaceStore = create<LogWorkspaceState>()(
  persist(
    (set) => ({
      ...DEFAULTS,
      setActiveView: (activeView) => set({ activeView }),
      setDensity: (density) => set({ density }),
      setDetailWidth: (detailWidth) =>
        set((state) => {
          const clamped = clamp(detailWidth, DETAIL_WIDTH_MIN, DETAIL_WIDTH_MAX)
          return state.detailWidth === clamped ? state : { detailWidth: clamped }
        }),
      setActiveSource: (activeSource) => set({ activeSource }),
      setIncidentStateFilter: (incidentStateFilter) => set({ incidentStateFilter }),
      setReceiptsOnly: (receiptsOnly) => set({ receiptsOnly }),
      setTraceSubView: (traceSubView) => set({ traceSubView }),
      setTraceErrorsOnly: (traceErrorsOnly) => set({ traceErrorsOnly }),
      setCrashSource: (crashSource) => set({ crashSource }),
      setCrashLevel: (crashLevel) => set({ crashLevel }),
      setCrashSearch: (crashSearch) => set({ crashSearch }),
      resetWorkspace: () => {
        set(DEFAULTS)
        // The Traces channel is only half here. Its range, variable filters,
        // refresh cadence, thresholds, panel layout and deep-link params live
        // in `stores/observability`, so a reset that stopped at this store
        // would leave the user in the view they were trying to escape — and
        // "Reset" is reachable from every channel, including ones where
        // `TraceWorkspace` (and its URL sync) is not mounted to notice.
        useObservabilityStore.getState().resetView()
      },
    }),
    {
      name: "cognia-log-workspace-v1",
      version: 4,
      migrate: keepSavedState(),
      merge: restoreFields(PERSISTED_DEFAULTS, {
        activeView: (saved) => resolveLogWorkspaceView(saved),
        density: oneOf(["compact", "comfortable", "spacious"], DEFAULTS.density),
        detailWidth: (saved) => clamp(saved, DETAIL_WIDTH_MIN, DETAIL_WIDTH_MAX),
        activeSource: oneOf(["all", "desktop", "mobile"], DEFAULTS.activeSource),
        incidentStateFilter: oneOf(INCIDENT_STATE_FILTERS, DEFAULTS.incidentStateFilter),
        traceSubView: (saved) => resolveTraceSubView(saved),
        crashSource: oneOf(["all", "recent", "persisted", "diagnostic"], DEFAULTS.crashSource),
        crashLevel: oneOf(
          ["all", "trace", "debug", "info", "warn", "error", "fatal"],
          DEFAULTS.crashLevel
        ),
      }),
      storage: persistCoalescedLocalStorage({
        waitMs: 150,
        maxWaitMs: 500,
        skipShallowEqual: true,
      }),
      // Explicit persisted preference slice (excludes transient `crashSearch` and actions).
      partialize: (state) => ({
        activeView: state.activeView,
        density: state.density,
        detailWidth: state.detailWidth,
        activeSource: state.activeSource,
        incidentStateFilter: state.incidentStateFilter,
        receiptsOnly: state.receiptsOnly,
        traceSubView: state.traceSubView,
        traceErrorsOnly: state.traceErrorsOnly,
        crashSource: state.crashSource,
        crashLevel: state.crashLevel,
      }),
    }
  )
)
