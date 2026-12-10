import type { RecoveryStateV1, RecoverySubsystem } from "@cognia/logging"
import { RECOVERY_ORDER } from "@cognia/logging"
import { APP_TIMING_MEASURES, measureSpan, perfNow } from "@/lib/perf/app-timing"

/**
 * Read-only health probes for the six recovery groups (ADR-0102 §4).
 *
 * Every probe here must be **side-effect free**. That is not a style
 * preference: these run while the app is already suspected of being broken, in
 * the order the groups get re-enabled, and a probe that starts a sidecar or
 * activates a plugin would be doing the very thing recovery is trying to avoid
 * until the group is cleared. Read state, decide, return.
 *
 * Each probe answers one question: *would enabling this group fail?* — not "is
 * this group perfect". A `reasonCode` is a stable identifier the operator UI
 * localizes; never a sentence.
 */

export interface RecoveryProbeResult {
  ok: boolean
  /** Stable identifier, e.g. `plugins.manifest_invalid`. Absent when ok. */
  reasonCode?: string
}

export type RecoveryProbe = () => Promise<RecoveryProbeResult>

export type RecoveryProbeSet = Record<RecoverySubsystem, RecoveryProbe>

const OK: RecoveryProbeResult = { ok: true }

function failed(reasonCode: string): RecoveryProbeResult {
  return { ok: false, reasonCode }
}

/**
 * Run a probe without letting it throw. A probe that blows up *is* a failed
 * probe — losing that to an unhandled rejection would silently mark the group
 * healthy.
 */
export async function runProbe(
  probe: RecoveryProbe,
  fallbackReasonCode: string
): Promise<RecoveryProbeResult> {
  try {
    return await probe()
  } catch {
    // The thrown value is deliberately not read: a probe error can carry a
    // file path or a connection string, and this result is persisted.
    return failed(fallbackReasonCode)
  }
}

/** Dependencies each default probe needs, injected so tests need no app graph. */
/** Startup-policy holds that keep user plugins from loading on this boot. */
export interface PluginStartupHoldFilter {
  /** True when every non-built-in plugin is skipped (safe boot, one-shot skip, minimal). */
  skipUserPlugins: boolean
  /** Specific plugin ids skipped or quarantined by the startup policy. */
  heldPluginIds: ReadonlySet<string>
}

export interface RecoveryProbeDeps {
  /** Opens the Dexie database and returns a row count from a core table. */
  countPluginRows: () => Promise<number>
  /** Installed plugin rows, for manifest validation. */
  listPluginManifests: () => Promise<{ id: string; manifest: unknown; path?: string }[]>
  /**
   * The manifests this build ships for its `builtin://` plugins, keyed by
   * plugin id. A built-in's stored row is a cache of this manifest that
   * discovery rewrites on every launch, so it is what discovery will load.
   */
  loadShippedBuiltinManifests: () => Promise<ReadonlyMap<string, unknown>>
  validateManifest: (manifest: unknown) => { valid: boolean }
  /**
   * Optional startup-policy holds for this boot (ADR-0260 §4). Held user
   * plugins will not load, so their manifests should not fail the check.
   */
  getPluginStartupHolds?: () => Promise<PluginStartupHoldFilter>
  /** Sidecar readiness query — a status read, never a spawn. */
  getSidecarStatus: () => Promise<{ ready: boolean }>
  /** Connector adapter ids the build knows about. */
  listConnectorAdapterIds: () => readonly string[]
  /** Adapter ids referenced by persisted connector state. */
  listReferencedConnectorAdapterIds: () => Promise<string[]>
  /** Stored workflow rows. */
  listWorkflowIds: () => Promise<string[]>
  /** Registered external agents. */
  listExternalAgentIds: () => Promise<string[]>
}

/**
 * Build the probe set from injected dependencies.
 *
 * Split from the wiring below so a test can exercise every branch — including
 * the failure branches, which are the ones that matter — without a database, a
 * sidecar, or a Tauri host.
 */
export function createRecoveryProbes(deps: RecoveryProbeDeps): RecoveryProbeSet {
  return {
    database: async () => {
      const count = await deps.countPluginRows()
      // A negative count is not a number Dexie can return; treating it as a
      // failure means a stubbed or corrupted adapter cannot pass the gate.
      return Number.isFinite(count) && count >= 0 ? OK : failed("database.unreadable")
    },

    plugins: async () => {
      const [rows, holds] = await Promise.all([
        deps.listPluginManifests(),
        deps.getPluginStartupHolds?.().catch(() => null) ?? Promise.resolve(null),
      ])
      const shipped = rows.some(isBuiltinRow) ? await deps.loadShippedBuiltinManifests() : null
      const broken = rows.find((row) => {
        if (!isBuiltinRow(row)) {
          if (holds?.skipUserPlugins || holds?.heldPluginIds.has(row.id)) return false
          return !deps.validateManifest(row.manifest).valid
        }
        // Judge a built-in by the manifest this build ships, never by its
        // stored copy: that copy was written by an older build and is only
        // refreshed by discovery, which runs after this gate. Validating it
        // against a newer validator condemned plugins that were already
        // fixed, and kept the app in safe mode where discovery never runs.
        const manifest = shipped?.get(row.id)
        // A retired built-in is never loaded again (the manager's
        // `isRetiredBuiltin`), so its stale row cannot break a boot.
        if (manifest === undefined) return false
        return !deps.validateManifest(manifest).valid
      })
      return broken ? failed("plugins.manifest_invalid") : OK
    },

    sidecar: async () => {
      const status = await deps.getSidecarStatus()
      return status.ready ? OK : failed("sidecar.not_ready")
    },

    connectors: async () => {
      const known = new Set(deps.listConnectorAdapterIds())
      const referenced = await deps.listReferencedConnectorAdapterIds()
      const orphan = referenced.find((id) => !known.has(id))
      return orphan ? failed("connectors.adapter_missing") : OK
    },

    workflow: async () => {
      const ids = await deps.listWorkflowIds()
      // A row without an id cannot be scheduled or resumed; the workflow
      // runtime would throw on it at boot.
      const broken = ids.some((id) => typeof id !== "string" || id.length === 0)
      return broken ? failed("workflow.definition_unreadable") : OK
    },

    "external-agent": async () => {
      const ids = await deps.listExternalAgentIds()
      const broken = ids.some((id) => typeof id !== "string" || id.length === 0)
      return broken ? failed("external_agent.registry_unreadable") : OK
    },
  }
}

function isBuiltinRow(row: { path?: string }): boolean {
  return row.path?.startsWith("builtin://") === true
}

/** Fallback reason code used when a probe throws. */
export const PROBE_FALLBACK_REASON: Record<RecoverySubsystem, string> = {
  database: "database.probe_threw",
  plugins: "plugins.probe_threw",
  sidecar: "sidecar.probe_threw",
  connectors: "connectors.probe_threw",
  workflow: "workflow.probe_threw",
  "external-agent": "external_agent.probe_threw",
}

export interface RecoverySequenceStep {
  subsystem: RecoverySubsystem
  result: RecoveryProbeResult
}

/**
 * Run the probes in `RECOVERY_ORDER`, stopping at the first failure.
 *
 * Stopping is the contract, not an optimization: later groups depend on
 * earlier ones, so probing `workflow` after `database` failed would report a
 * second failure that is really the first one wearing a different name.
 *
 * `onResult` is awaited between steps so each outcome is persisted by the
 * native controller before the next probe runs — a crash mid-sequence then
 * resumes with the progress it had, instead of starting over.
 */
export async function runRecoverySequence(
  probes: RecoveryProbeSet,
  onResult: (subsystem: RecoverySubsystem, result: RecoveryProbeResult) => Promise<void> | void,
  options: { skip?: readonly RecoverySubsystem[]; startAt?: RecoverySubsystem } = {}
): Promise<RecoverySequenceStep[]> {
  const skip = new Set(options.skip ?? [])
  const startIndex = options.startAt ? RECOVERY_ORDER.indexOf(options.startAt) : 0
  const steps: RecoverySequenceStep[] = []

  for (const subsystem of RECOVERY_ORDER.slice(Math.max(0, startIndex))) {
    if (skip.has(subsystem)) continue
    // Each probe and each checkpoint write is a `boot:` measure: the
    // recovery gate holds the app back until the whole sequence passes, so
    // its steps are part of every desktop start (ADR-0268 §14).
    const probeStartedAt = perfNow()
    const result = await runProbe(probes[subsystem], PROBE_FALLBACK_REASON[subsystem])
    const checkpointStartedAt = perfNow()
    measureSpan(APP_TIMING_MEASURES.recoveryProbe(subsystem), probeStartedAt, checkpointStartedAt)
    steps.push({ subsystem, result })
    await onResult(subsystem, result)
    measureSpan(APP_TIMING_MEASURES.recoveryCheckpoint(subsystem), checkpointStartedAt)
    if (!result.ok) break
  }

  return steps
}

/** Stable message keys under `safeMode.reasons` for every known probe reason code. */
export type RecoveryReasonKey =
  | "databaseUnreadable"
  | "databaseProbeThrew"
  | "pluginsManifestInvalid"
  | "pluginsProbeThrew"
  | "sidecarNotReady"
  | "sidecarStartFailed"
  | "sidecarProbeThrew"
  | "proxyCredentialUnavailable"
  | "proxyApplyFailed"
  | "connectorsAdapterMissing"
  | "connectorsProbeThrew"
  | "workflowDefinitionUnreadable"
  | "workflowProbeThrew"
  | "externalAgentRegistryUnreadable"
  | "externalAgentProbeThrew"
  | "rendererReloadBudgetExhausted"

export const KNOWN_RECOVERY_REASON_CODES: Readonly<Record<string, RecoveryReasonKey>> = {
  "database.unreadable": "databaseUnreadable",
  "database.probe_threw": "databaseProbeThrew",
  "plugins.manifest_invalid": "pluginsManifestInvalid",
  "plugins.probe_threw": "pluginsProbeThrew",
  "sidecar.not_ready": "sidecarNotReady",
  "sidecar.start_failed": "sidecarStartFailed",
  "sidecar.probe_threw": "sidecarProbeThrew",
  "proxy.credential_unavailable": "proxyCredentialUnavailable",
  "proxy.apply_failed": "proxyApplyFailed",
  "connectors.adapter_missing": "connectorsAdapterMissing",
  "connectors.probe_threw": "connectorsProbeThrew",
  "workflow.definition_unreadable": "workflowDefinitionUnreadable",
  "workflow.probe_threw": "workflowProbeThrew",
  "external_agent.registry_unreadable": "externalAgentRegistryUnreadable",
  "external_agent.probe_threw": "externalAgentProbeThrew",
  "renderer.reload_budget_exhausted": "rendererReloadBudgetExhausted",
}

export type ParsedRecoveryReason =
  | { kind: "known"; key: RecoveryReasonKey; code: string }
  | { kind: "blocked"; blockedBy: RecoverySubsystem; code: string }
  | { kind: "unknown"; code: string }

const RECOVERY_SUBSYSTEM_SET = new Set<string>(RECOVERY_ORDER)

/**
 * Resolve a stable `reasonCode` emitted by the recovery probes or native
 * controller into a structured i18n descriptor so the diagnostics shell renders
 * readable copy instead of raw snake_case identifiers.
 */
export function parseRecoveryReasonCode(
  reasonCode: string | undefined
): ParsedRecoveryReason | null {
  if (!reasonCode) return null
  const known = KNOWN_RECOVERY_REASON_CODES[reasonCode]
  if (known) return { kind: "known", key: known, code: reasonCode }
  if (reasonCode.startsWith("blocked_by.")) {
    const rawTarget = reasonCode.slice("blocked_by.".length)
    const normalized = rawTarget === "external_agent" ? "external-agent" : rawTarget
    if (RECOVERY_SUBSYSTEM_SET.has(normalized)) {
      return { kind: "blocked", blockedBy: normalized as RecoverySubsystem, code: reasonCode }
    }
  }
  return { kind: "unknown", code: reasonCode }
}

/**
 * Build a concise, PII-free plain-text summary of the current recovery state
 * suitable for copying into a bug report. Includes only structural identifiers
 * (build id, mode, failure count, suspect codes, and checkpoint statuses) —
 * never file paths, account names, or raw exception messages.
 */
export function formatRecoverySummary(state: RecoveryStateV1 | null): string {
  if (!state) {
    return "Cognia diagnostics summary\nstatus: unavailable"
  }
  const lines = [
    "Cognia diagnostics summary",
    `build: ${state.buildId}`,
    `mode: ${state.mode}`,
    `unhealthy_starts: ${state.unhealthyStarts.length}`,
  ]
  if (state.suspectSubsystem || state.suspectReasonCode) {
    const parts = [state.suspectSubsystem, state.suspectReasonCode].filter(Boolean)
    lines.push(`suspect: ${parts.join(" / ")}`)
  }
  if (state.disabledSubsystems.length > 0) {
    lines.push(`disabled: ${state.disabledSubsystems.join(", ")}`)
  }
  if (state.checkpoints.length > 0) {
    lines.push("checkpoints:")
    for (const cp of state.checkpoints) {
      const code = cp.reasonCode ? ` (${cp.reasonCode})` : ""
      lines.push(`  - ${cp.subsystem}: ${cp.status}${code}`)
    }
  }
  return lines.join("\n")
}
