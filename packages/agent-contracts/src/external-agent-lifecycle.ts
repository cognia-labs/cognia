/**
 * Canonical external-Agent lifecycle contracts (ADR-0090 lifecycle plane).
 *
 * One serializable vocabulary for the whole lifecycle: what a runtime IS
 * (catalog), how the user can install it (install methods), what a saved Agent
 * is bound to (binding), what Cognia knows about the version on this host
 * (assessment), where secrets live (credential refs), and what a Windows user
 * explicitly consented to (consent).
 *
 * Deliberately free of behavior beyond guards and normalizers: desktop, CLI/TUI
 * and the gate all read these shapes, and only the lifecycle service mutates
 * them. Capability profiles remain the authority on what an Agent can DO. A
 * version assessment must never become a second capability authority.
 *
 * @see docs/content/docs/en/adr/0090-unified-agent-execution-and-gateway-compatibility.md
 */

import type { ExternalAgentProtocol, ExternalAgentTransport } from "./external-agent"

// ============================================================================
// Failure codes
// ============================================================================

/**
 * Stable, non-localized lifecycle failure codes.
 *
 * Every lifecycle refusal picks one. UI strings are keyed on the code, so a new
 * code is a user-visible contract change and needs i18n entries in both
 * catalogues.
 */
export const EXTERNAL_AGENT_LIFECYCLE_ERROR_CODES = [
  /** No runtime is installed or discoverable for this binding. */
  "runtime_missing",
  /** The detected version is outside the catalog's supported range. */
  "version_unsupported",
  /** An engine Cognia installed did not pass its check. */
  "integrity_failed",
  /** A required secret has no resolvable keyring entry. */
  "credential_missing",
  /** No protocol adapter is registered (usually a disabled plugin). */
  "adapter_unavailable",
  /** A turn is running on the target. */
  "active_sessions",
  /** A Windows unsandboxed launch needs per-Agent consent that is absent. */
  "consent_required",
  /** This platform cannot host the runtime at all. */
  "platform_unsupported",
  /**
   * The configuration asks for a private state root (ADR-0216) but its runtime
   * has no documented home variable to move, so isolating it is impossible.
   */
  "state_isolation_unsupported",
  /** The configuration already has `maxConcurrentSessions` sessions open. */
  "session_limit_reached",
  /** This device refused to store the change, so nothing was changed. */
  "storage_failed",
] as const

export type ExternalAgentLifecycleErrorCode = (typeof EXTERNAL_AGENT_LIFECYCLE_ERROR_CODES)[number]

export function isExternalAgentLifecycleErrorCode(
  value: unknown
): value is ExternalAgentLifecycleErrorCode {
  return (
    typeof value === "string" &&
    (EXTERNAL_AGENT_LIFECYCLE_ERROR_CODES as readonly string[]).includes(value)
  )
}

/**
 * A lifecycle refusal carrying a stable code plus non-secret detail.
 *
 * `details` is logged and rendered, so callers must never place a resolved
 * secret in it — pass the credential *slot* name instead of its value.
 */
export class ExternalAgentLifecycleError extends Error {
  readonly code: ExternalAgentLifecycleErrorCode
  readonly details?: Readonly<Record<string, string | number | boolean>>

  constructor(
    code: ExternalAgentLifecycleErrorCode,
    message: string,
    details?: Readonly<Record<string, string | number | boolean>>
  ) {
    super(message)
    this.name = "ExternalAgentLifecycleError"
    this.code = code
    this.details = details
  }
}

export function isExternalAgentLifecycleError(
  value: unknown
): value is ExternalAgentLifecycleError {
  return value instanceof ExternalAgentLifecycleError
}

// ============================================================================
// Ownership and installation
// ============================================================================

/**
 * Who owns the bytes that get launched.
 *
 * `managed` — Cognia installs it with an installer written for that runtime,
 *             into a root it checks and may also remove.
 * `system`  — the user installed it; Cognia discovers, certifies and launches
 *             it but never deletes it.
 * `remote`  — nothing local to install; the Agent is reached over the network.
 */
export type ExternalAgentRuntimeOwnership = "managed" | "system" | "remote"

/**
 * One documented way for the user to install a `system` runtime.
 *
 * Cognia shows the command it stands for in full, and runs it when the user
 * says so. What it installs belongs to the user: Cognia keeps no record of it,
 * and never updates or removes it.
 */
export type ExternalAgentInstallMethod =
  /** `npm install -g <package>`; the package may carry a version. */
  | { kind: "npm"; package: string }
  /** `brew install [--cask] <formula>`. */
  | { kind: "brew"; formula: string; cask?: boolean }
  /** `uv tool install [args] <package>`. */
  | { kind: "uv"; package: string; args?: string[] }
  /** The vendor's installer, downloaded and piped into `shell`. POSIX only. */
  | { kind: "script"; url: string; shell: "sh" | "bash"; env?: Record<string, string> }

// ============================================================================
// Catalog
// ============================================================================

/** How a runtime reports its version, and how to read the answer. */
export interface ExternalAgentVersionProbe {
  /**
   * The COMPLETE argument vector for the probe, not an addition to
   * `launchArgs`.
   *
   * Appending to the launch arguments is what the first version of this field
   * described, and it does not work: most runtimes launch with a mode argument
   * (`--acp`, `acp`, `exec`, `--mode rpc`), so `<launchArgs> --version` starts
   * the agent instead of printing a version. A package-runner probe still has
   * to name the package, which is why these vectors are not simply
   * `["--version"]` everywhere; the gate checks that the package probed is the
   * package launched.
   */
  args: string[]
  /**
   * Named parser applied to the probe's stdout. Named rather than inlined as a
   * regex so the same rule is available to Rust and the gate without shipping
   * an executable pattern in JSON.
   */
  parser: ExternalAgentVersionParserId
  /** Hard bound on the probe; an unbounded probe hangs the connect path. */
  timeoutMs: number
}

/**
 * Version-output shapes Cognia knows how to read.
 *
 * `semver-anywhere` finds the first `x.y.z` in the output and covers almost
 * every CLI. The others exist because a runtime prints something a loose scan
 * would misread (a build number, a bundled-package version).
 */
export const EXTERNAL_AGENT_VERSION_PARSERS = [
  "semver-anywhere",
  "semver-first-line",
  "semver-prefixed-v",
  "json-version-field",
  "antigravity-build-label",
] as const

export type ExternalAgentVersionParserId = (typeof EXTERNAL_AGENT_VERSION_PARSERS)[number]

/** Sandbox policy for one runtime. */
export interface ExternalAgentSandboxPolicy {
  /**
   * Whether Cognia requires its sandbox. macOS and Linux are always `true`;
   * this exists so a catalog entry can be inspected without knowing the host.
   */
  required: boolean
  /**
   * Whether a Windows desktop user may consent to running this runtime
   * unsandboxed. Never implies consent — only that consent is offerable.
   */
  windowsExceptionEligible: boolean
}

/** A plugin that must be installed for this runtime's adapter to exist. */
export interface ExternalAgentRuntimePluginRequirement {
  pluginId: string
  /** Semver range the plugin must satisfy. */
  versionRange: string
}

/**
 * The canonical description of one launchable external-Agent runtime.
 *
 * A preset says what to configure; a catalog entry says what may run, how to
 * install it and which versions Cognia has tested.
 */
export interface ExternalAgentRuntimeCatalogEntry {
  /** Stable id, independent of preset naming. */
  runtimeId: string
  /** Preset ids this runtime backs. May be empty for discovery-only runtimes. */
  presetIds: string[]
  displayName: string
  ownership: ExternalAgentRuntimeOwnership
  protocol: ExternalAgentProtocol
  transport: ExternalAgentTransport
  /** Plugin that must supply the protocol adapter, when it is not built in. */
  plugin?: ExternalAgentRuntimePluginRequirement
  /** Node-style platform ids this runtime supports, e.g. `darwin`. */
  platforms: string[]
  /**
   * Launch command for `system` runtimes: the bare binary name resolved on
   * PATH. A managed runtime launches what its own installer put in place, and
   * remote runtimes launch nothing.
   */
  systemCommand?: string
  /** Verified host bundle; never authorizes arbitrary Node scripts. */
  bundledBridgeId?: "codebuff"
  /** Arguments the launch always carries. */
  launchArgs?: string[]
  /** Exact former default launches retained for attribution only, never command rewriting. */
  legacyLaunches?: Array<{ command: string; args: string[] }>
  /** How to read the installed version. Absent for `remote` runtimes. */
  versionProbe?: ExternalAgentVersionProbe
  /** Semver range that may run at all. */
  supportedRange?: string
  /** Exact versions that run without extra consent. */
  certifiedVersions?: string[]
  /**
   * How the user can install a `system` runtime, preferred first. Absent when
   * the vendor documents no command that runs unattended; `docsUrl` is then all
   * there is to offer.
   */
  install?: ExternalAgentInstallMethod[]
  sandbox: ExternalAgentSandboxPolicy
  /** The vendor's own instructions. */
  docsUrl?: string
  /** Reviewer-facing notes (`certification`, …); never read at runtime. */
  notes?: Record<string, string>
}

/**
 * Accounting for runtimes that still launch through a network-resolving package
 * runner (`npx -y <pkg>`).
 *
 * Each entry is a known governance hole with a written reason, in the same
 * spirit as the security policy's `manualOnly` block: the gate fails on any
 * unpinned launch that is NOT listed, so the hole stays visible and the list
 * may only shrink.
 */
export interface ExternalAgentUnpinnedLaunchWaivers {
  /** `runtimeId` -> why it is not pinned yet. */
  runtimes: Record<string, string>
}

/** The whole catalog as it is persisted in `protocol/external-agent-runtimes.json`. */
export interface ExternalAgentRuntimeCatalog {
  version: number
  runtimes: ExternalAgentRuntimeCatalogEntry[]
  unpinnedLaunchWaivers: ExternalAgentUnpinnedLaunchWaivers
}

// ============================================================================
// Binding and status
// ============================================================================

/**
 * What a saved Agent configuration is bound to.
 *
 * It records what the configuration runs, and the last check can be repeated.
 */
export interface ExternalAgentRuntimeBinding {
  runtimeId: string
  ownership: ExternalAgentRuntimeOwnership
  /** Canonical absolute executable path resolved for a `system` runtime. */
  resolvedExecutablePath?: string
  /** Version this binding was last certified against. */
  pinnedVersion?: string
  /**
   * SHA-256 of the executable the last probe resolved.
   *
   * This is what makes `executable-changed` reachable. The consent check used
   * to read the digest out of the consent record it was checking, so it
   * compared a value with itself and could never invalidate; the identity is
   * now built from the binding, which the runtime probe writes.
   *
   * Absent for a package runner: the resolved file there is `npx`, not the
   * runtime, so its digest would report "unchanged" across a package swap.
   */
  executableDigest?: string
}

/** Aggregate runtime state for one catalog entry on this host. */
export interface ExternalAgentRuntimeStatus {
  runtimeId: string
  ownership: ExternalAgentRuntimeOwnership
  /** Version verdict for whatever is currently installed/discovered. */
  assessment: ExternalAgentVersionAssessment
  /** Agent config ids that still reference this runtime. */
  referencedBy: string[]
  /** Those that start another program, which `assessment` says nothing about. */
  otherProgram: string[]
  /** Live sessions across every referencing Agent. */
  activeSessionCount: number
}

// ============================================================================
// Lifecycle fields carried on a saved configuration
// ============================================================================

/**
 * Where a saved Agent stands in the lifecycle, independent of whether it is
 * currently connected.
 *
 * `blocked` is deliberately distinct from "disabled": a user disables an Agent,
 * whereas reconciliation blocks one it cannot honestly start. The reason code
 * is what turns that into an actionable message instead of a silent failure.
 */
export const EXTERNAL_AGENT_LIFECYCLE_STATUSES = [
  "ready",
  "needs-credentials",
  "needs-consent",
  "needs-runtime",
  "blocked",
] as const

// An array rather than a bare union so a test can walk it: the notice that
// renders these looks its label up with a template key, which `lint:i18n`
// cannot see.
export type ExternalAgentLifecycleStatus = (typeof EXTERNAL_AGENT_LIFECYCLE_STATUSES)[number]

/**
 * Lifecycle fields stored alongside an {@link ExternalAgentConfig}.
 *
 * Kept as a separate interface so the lifecycle plane can be built and tested
 * without widening the Agent config contract, and so the eventual field
 * addition on the config is a mechanical intersection rather than a rewrite.
 */
export interface ExternalAgentLifecycleFields {
  /** What this Agent runs, and how it was obtained. */
  runtimeBinding?: ExternalAgentRuntimeBinding
  /** Keyring references replacing every inline secret. */
  credentialRefs?: ExternalAgentCredentialRefs
  /** Reconciliation verdict from the last startup or mutation. */
  lifecycleStatus?: ExternalAgentLifecycleStatus
  /** Why the Agent is not `ready`, when it is not. */
  lifecycleReasonCode?: ExternalAgentLifecycleErrorCode
  /** Non-localized detail behind `lifecycleReasonCode`. */
  lifecycleReason?: string
  /** Windows-only, per-Agent consent to launch outside the sandbox. */
  unsandboxedConsent?: UnsandboxedLaunchConsent
}

// ============================================================================
// Removal
// ============================================================================

/**
 * What deleting a configuration still has to clean up, in order.
 *
 * `runtime` comes first and holds back the rest: a process that is still
 * running would write into the folder the later stages delete.
 */
export const EXTERNAL_AGENT_CLEANUP_STAGES = [
  "runtime",
  "credentials",
  "state-root",
  "selections",
] as const

export type ExternalAgentCleanupStage = (typeof EXTERNAL_AGENT_CLEANUP_STAGES)[number]

/**
 * A deleted configuration whose cleanup has not finished.
 *
 * Stored in the same write that removes the configuration, so the work left
 * survives a restart and none of it starts for a deletion that was not stored.
 */
export interface ExternalAgentPendingRemoval {
  configId: string
  /** The deleted configuration's name, to say what this is about. */
  name: string
  requestedAt: string
  remaining: ExternalAgentCleanupStage[]
  /** Why the last attempt left a stage unfinished. Non-localized detail. */
  failures?: Partial<Record<ExternalAgentCleanupStage, string>>
}

// ============================================================================
// Version assessment
// ============================================================================

/**
 * What the catalog says about the version actually present.
 *
 * Information for the person choosing an agent, not permission to run it: no
 * verdict stops a launch. `versionVerdictKey` in `@cognia/agent-runtime-kit`
 * states the policy, and every surface words a verdict through it.
 *
 * `not-checked` is for a runtime with nothing on this device to read a version
 * from. It claims neither that a version was tested nor that one is missing.
 */
export const EXTERNAL_AGENT_VERSION_VERDICTS = [
  "certified",
  "supported-uncertified",
  "unsupported",
  "unparseable",
  "missing",
  "not-checked",
] as const

// An array rather than a bare union so a test can iterate it: the UI looks its
// labels up with a template key, which `lint:i18n` cannot see, and a verdict
// added without its strings would render the raw key path to the user.
export type ExternalAgentVersionVerdict = (typeof EXTERNAL_AGENT_VERSION_VERDICTS)[number]

export interface ExternalAgentVersionAssessment {
  runtimeId: string
  verdict: ExternalAgentVersionVerdict
  /** Parsed semver, when the probe produced one. */
  detectedVersion?: string
  /** Raw probe output, truncated. Kept for the "unparseable" case. */
  rawOutput?: string
  /** Absolute executable the probe ran, for `system` runtimes. */
  executablePath?: string
  /** Identity of that executable, so consent can be invalidated when it moves. */
  executableDigest?: string
  supportedRange?: string
  checkedAt: string
  /** What is wrong, when something is: missing, out of range or altered. */
  blockingCode?: ExternalAgentLifecycleErrorCode
}

// ============================================================================
// Credentials
// ============================================================================

/**
 * Logical secret slots an external Agent can require.
 *
 * Named slots rather than free-form keys so redaction, export sanitization and
 * the "which secret is missing" message all agree on one vocabulary.
 */
export const EXTERNAL_AGENT_CREDENTIAL_SLOTS = [
  "apiKey",
  "bearerToken",
  "headers",
  "proxyAuth",
  "processEnv",
  // OpenCode's HTTP server password (`metadata.serverPassword`). Its own slot
  // because it rides metadata, not `network`, and was the one credential that
  // stayed plaintext in the store, in exports and in a duplicate.
  "serverPassword",
] as const

export type ExternalAgentCredentialSlot = (typeof EXTERNAL_AGENT_CREDENTIAL_SLOTS)[number]

/**
 * Keyring references stored on a config in place of the secrets themselves.
 *
 * Values are opaque keyring key ids under the external-Agent namespace, never
 * the secret. Resolution happens immediately before a connect or spawn.
 */
export type ExternalAgentCredentialRefs = Partial<Record<ExternalAgentCredentialSlot, string>>

/** Marker written into a sanitized export where a secret used to be. */
export const EXTERNAL_AGENT_CREDENTIAL_REQUIRED_MARKER = "__cognia_credential_required__"

// ============================================================================
// Windows unsandboxed consent
// ============================================================================

/**
 * One Windows desktop user's explicit consent to run one Agent unsandboxed.
 *
 * Every field is part of the binding: if the executable, its version, the
 * launch command or the security policy revision change, the consent no longer
 * describes what would run and must be re-collected.
 * CLI/TUI never reads this — it stays fail-closed on Windows.
 */
export interface UnsandboxedLaunchConsent {
  agentId: string
  runtimeId: string
  /** Absolute path of the executable consented to. */
  executablePath: string
  /** SHA-256 of that executable, so a replaced binary invalidates consent. */
  executableDigest: string
  runtimeVersion: string
  /** SHA-256 over the canonicalized command + args actually launched. */
  commandDigest: string
  /** `EXTERNAL_AGENT_SECURITY_POLICY_VERSION` at confirmation time. */
  policyRevision: number
  /** Stable host identifier; consent never travels between machines. */
  hostId: string
  confirmedAt: string
}

/** The identity a consent record is checked against at launch time. */
export interface UnsandboxedLaunchIdentity {
  agentId: string
  runtimeId: string
  executablePath: string
  executableDigest: string
  runtimeVersion: string
  commandDigest: string
  policyRevision: number
  hostId: string
}

/** Why a stored consent no longer applies. */
export type UnsandboxedConsentInvalidationReason =
  | "agent-mismatch"
  | "runtime-mismatch"
  | "executable-path-changed"
  | "executable-changed"
  | "version-changed"
  | "command-changed"
  | "policy-revised"
  | "host-changed"

/**
 * Check a stored consent against what is about to launch.
 *
 * Returns every reason it fails rather than the first, so the disclosure can
 * tell the user what changed instead of only that something did.
 */
export function assessUnsandboxedConsent(
  consent: UnsandboxedLaunchConsent | null | undefined,
  identity: UnsandboxedLaunchIdentity
): { valid: boolean; reasons: UnsandboxedConsentInvalidationReason[] } {
  if (!consent) return { valid: false, reasons: [] }

  const reasons: UnsandboxedConsentInvalidationReason[] = []
  if (consent.agentId !== identity.agentId) reasons.push("agent-mismatch")
  if (consent.runtimeId !== identity.runtimeId) reasons.push("runtime-mismatch")
  if (consent.executablePath !== identity.executablePath) reasons.push("executable-path-changed")
  if (consent.executableDigest !== identity.executableDigest) reasons.push("executable-changed")
  if (consent.runtimeVersion !== identity.runtimeVersion) reasons.push("version-changed")
  if (consent.commandDigest !== identity.commandDigest) reasons.push("command-changed")
  if (consent.policyRevision !== identity.policyRevision) reasons.push("policy-revised")
  if (consent.hostId !== identity.hostId) reasons.push("host-changed")

  return { valid: reasons.length === 0, reasons }
}
