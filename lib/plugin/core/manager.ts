import { APP_VERSION } from "@/lib/app-version"
/**
 * Plugin Manager - Core plugin lifecycle management
 *
 * Handles plugin discovery, loading, enabling, disabling, and unloading.
 * Coordinates with Tauri backend for Python plugin support in a subprocess host (NDJSON over stdio).
 */

import { invoke } from "@tauri-apps/api/core"
import { measureRange } from "@/lib/perf/perf-marker"
import {
  hostCommandExecution,
  pluginExecutionContext,
  pluginDispatchContext,
  bindPluginCallbacks,
  withHostCommandExecution,
  withPluginExecutionContext,
} from "./invocation-identity"
import type { LazySlashCommand, SlashCommandContext } from "@/lib/slash-commands/registry"
import { commandNames, manifestSlashCommands } from "@/lib/slash-commands/manifest"
import { getPluginLastUsedAt, usePluginStore } from "@/stores/plugin-runtime"
import { recordPythonInterpreterReport } from "@/stores/plugin-runtime/python-interpreter-report-store"
import {
  forgetPythonReadiness,
  markPythonPreparing,
  recordPythonPreparation,
  recordPythonReadiness,
} from "@/stores/plugin-runtime/python-readiness-store"
import { readPythonInterpreterReport } from "@/lib/plugin/python/interpreter-report"
import {
  readPythonReadinessReport,
  readinessBlocksLoad,
  type PythonReadinessReport,
} from "@/lib/plugin/python/readiness"
import {
  PythonDependenciesNotReadyError,
  readDependenciesNotReady,
} from "@/lib/plugin/python/dependencies-not-ready"
import { getPluginBackupManager } from "../lifecycle/backup"
import {
  PluginInstallCancelledError,
  throwIfInstallCancelled,
} from "../lifecycle/install-cancellation"
import {
  detachedSkillAttachments,
  detachPluginRuntimeWork,
  hasDetachedPluginSchedules,
  isPluginRuntimeDetached,
  releasePluginRuntimeWork,
  restoreRuntimeState,
  runtimeResumeStateOf,
  type RuntimeResumeState,
  type RuntimeStopOptions,
} from "../lifecycle/runtime-state"
import stagedPluginCatalog from "@/lib/plugin/distribution/bundled-plugins.generated.json"
import type {
  ExtensionCompatibilityDiagnostic,
  ExtensionDescriptor,
  Plugin,
  PluginInstallRootKind,
  PluginManifest,
  PluginSource,
  PluginContext,
  PluginHooks,
  PluginCommand,
  PluginCommandContext,
  PluginPermission,
  PluginActivationEvent,
  PluginManifestCommandDef,
  PluginTool,
  PluginToolContext,
  PluginRuntimeProfile,
  PluginStatus,
  PluginVerificationAction,
  PluginVerificationDiagnostic,
  PluginVerificationSnapshot,
  PluginVerificationStage,
  PythonHookDeclaration,
  PythonHostSettings,
  PythonInstallOutcome,
  PythonLoadResult,
  PluginChildLifecycleAPI,
  PluginOptionalServiceListener,
} from "@cognia/plugin-contract/types/plugin/index"
import type { PluginSkillDef } from "@cognia/plugin-contract/types/plugin/plugin-skill"
import { PluginLoader, type PluginLoaderOptions } from "@/lib/plugin/core/loader"
import type { PluginRealmContext } from "./realm"
import { PluginLibraryModules } from "@/lib/plugin/library/modules"
import {
  declaredServiceRange,
  resolveLibraryServiceProvider,
  PluginLibraryError,
  type LibraryAccessOptions,
} from "@/lib/plugin/library/access"
import {
  PluginServiceRegistry,
  pluginServiceRegistry,
  type PluginServiceEvaluation,
  type PluginServiceRecord,
} from "@/lib/plugin/core/service-registry"
import {
  hostAuthProviderServices,
  subscribeHostAuthProviderServices,
} from "@/lib/plugin/auth/connection-access"
import { PluginRegistry } from "@/lib/plugin/core/registry"
import {
  createFullPluginContext,
  createWorkflowAPI,
  teardownPluginWorkflowRegistrations,
} from "@/lib/plugin/core/context"
import { buildExtensionDescriptor } from "@/lib/plugin/core/descriptor"
import {
  moduleBridge,
  modulePluginApiHostOf,
  preloadModulePluginApis,
  unloadModulePluginApis,
} from "./module-plugin-api"
import { PluginLifecycleHooks, getPluginLifecycleHooks } from "@/lib/plugin/messaging/hooks-system"
import { isPluginSuspendEligible } from "@/lib/plugin/core/idle-policy"
import { satisfiesConstraint } from "@/lib/plugin/package/dependency-resolver"
import { seedPluginConfigDefaults } from "@/lib/plugin/core/config-defaults"
import { preparePluginConfig } from "@/lib/plugin/core/apply-plugin-config"
import {
  clearPluginConfigSecrets,
  externalizePluginConfigSecrets,
  resolvePluginRuntimeConfig,
} from "@/lib/plugin/core/config-references"
import {
  effectivePluginNetworkAccess,
  forgetPluginUserOverrides,
  subscribePluginUserOverrides,
} from "@/lib/plugin/core/plugin-user-overrides"
import {
  isInherentlyTrustedFrontendSource,
  runsRendererCode,
  readPolicy,
  writeFrontendTrust,
} from "@/lib/plugin/core/plugins-policy-storage"
import { emitPluginConfigChange } from "@/lib/plugin/api/config-api"
import { clearPluginSecrets } from "@/lib/plugin/api/secrets-api"
import { releaseAuthProviderOwnership } from "@/lib/plugin/auth/auth-provider-registry"
import { createWorkspaceAPI } from "@/lib/plugin/api/workspace-api"

/** How often the idle sweep runs (only active when a plugin opts into idleSuspend). */
const IDLE_SWEEP_INTERVAL_MS = 5 * 60 * 1000

/** Upper bound for a plugin's `activate()` (W6.1). */
const ACTIVATE_TIMEOUT_MS = 30_000

/**
 * Upper bound for a lifecycle hook (`onSuspend` / `onResume` / `onDisable` /
 * `onUnload` / `onUninstall`). Without it a hook that never resolves wedges the
 * caller: a hung `onSuspend` in particular would stall the sequential idle
 * sweep and leave the plugin stuck `enabled` with no teardown. Same order as
 * `ACTIVATE_TIMEOUT_MS` — a lifecycle hook that runs longer is a bug.
 */
const LIFECYCLE_HOOK_TIMEOUT_MS = 30_000
/**
 * Plugins that ship with the app but never activate on their own.
 *
 * `cognia-repowiki` is seeded onto disk from the installer
 * (`lib/plugin/distribution/seed-bundled-plugins.ts`) so it exists at all in a
 * packaged build. Being installed is not a reason to run: it spawns a Python
 * subprocess and provisions its own virtualenv, which is not a cost to impose
 * on someone who has never asked for a repository wiki.
 */
// Installer-seeded plugins whose activation provisions a Python venv (and, for
// Laya, downloads a model checkpoint) stay dormant until the user opts in, so
// shipping them costs nothing at startup for everyone else.
const MANUAL_ENABLE_ONLY_BUILTINS = new Set([
  "github-delivery",
  "cognia-repowiki",
  "cognia-laya-guard",
])
import { getMessageBus, SystemEvents } from "@/lib/plugin/messaging/message-bus"
import { getPluginIPC } from "@/lib/plugin/messaging/ipc"
import { validatePluginManifest } from "@/lib/plugin/core/validation"
import { isFullCommitSha, recordInstallOrigin } from "@/lib/plugin/origin/install-origin"
import type { CogpackProvenance } from "@cognia/plugin-contract/types/plugin/plugin-cogset"
import { emitPluginIntentChange } from "./plugin-intent-events"
import { collectPluginRuntimeProfileDiagnostics } from "@/lib/plugin/core/runtime-compatibility"
import {
  applyPluginTables,
  removePluginTables,
  settlePluginTables,
} from "@/lib/plugin/dexie/bridge"
import {
  assertPluginDataVersion,
  PluginDataVersionError,
  runPluginMigrations,
} from "@/lib/plugin/dexie/migration-runner"
import {
  assertPackageReadsPluginData,
  restoreDataTakenSince,
} from "@/lib/plugin/dexie/data-rollback"
import { baselinePluginMigrationVersion, getPluginDexieMeta } from "@/lib/plugin/dexie/meta"
import { openExistingPluginDb } from "@/lib/plugin/dexie/plugin-db-manager"
import {
  activationBreakerKey,
  getOrCreateBreaker,
  loadBreakerKey,
  resetPluginBreakers,
} from "@/lib/plugin/resilience/breaker-registry"
import { isRetryableLoadError, LOAD_RESILIENCE } from "@/lib/plugin/resilience/config"
import { runResilient } from "@/lib/plugin/resilience/run-resilient"
import { getDocumentNavigation } from "@/lib/runtime/document-navigation"
import { runWithConcurrency } from "@/lib/plugin/core/concurrency"
import {
  recordActivationFailure,
  recordLoadAttempt,
  recordLoadFailure,
  recordLoadRetry,
  recordLoadSuccess,
} from "@/lib/plugin/core/resilience-telemetry"
import { holdAccountSwitchUntil } from "@/lib/accounts/pending-write-flush"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import type { PluginDraft } from "@/lib/db/plugins"
import type { PluginRow } from "@/lib/db/plugin-types"
import {
  updatePlugin,
  compareAndSetPluginLifecycle,
  upsertPlugin,
  upsertPlugins,
  getPlugin,
  deletePlugin,
  listPlugins,
  setPluginConfig,
  getPythonHostSettings,
  setPythonHostSettings,
} from "@/lib/db/plugins"
import {
  routePythonHostRequest,
  type PythonHostRequestFrame,
} from "@/lib/plugin/python/host-request-router"
import {
  startPluginApiSpanBridge,
  stopPluginApiSpanBridge,
} from "@/lib/plugin/observability/plugin-api-spans"
import { startPluginTelemetry, stopPluginTelemetry } from "@/lib/plugin/telemetry/recorder"
import {
  startPluginAuditLogPersistence,
  stopPluginAuditLogPersistence,
} from "@/lib/plugin/security/audit-log-store"
import {
  appendPythonEvent,
  bindPythonLogGeneration,
  type PythonPluginEvent,
} from "@/lib/plugin/python/log-buffer"
import {
  bindPythonRuntimeGeneration,
  unbindPythonRuntimeGeneration,
} from "@/lib/plugin/python/runtime-generation"
import { clearPluginExtensions } from "@/lib/plugin/api/extension-api"
import { loadPluginStyles, removePluginStyles } from "@/lib/plugin/styles/plugin-stylesheet"
import { unregisterUriHandlersByPlugin } from "@/lib/plugin/uri/uri-handler-registry"
import { unregisterRemoteDesktopProvidersOf } from "@/lib/remote-desktop/provider-registry"
import { unregisterPluginPrompts } from "@/lib/prompts/plugin-prompts"
import {
  evaluatePluginCompatibility,
  type CompatibilityDiagnostic,
  type CompatibilityRuntime,
} from "@/lib/plugin/core/compatibility"
import { withTimeout } from "@cognia/primitives"
import { loggers } from "@/lib/plugin/core/logger"
import {
  registerDeclaredInterceptors,
  setInterceptorIdentityResolver,
  splitActivationContributions,
  unregisterInterceptorsForPlugin,
  type InterceptorIdentity,
} from "@/lib/plugin/interceptors"
import { pluginApiRuntimeForType } from "@/lib/plugin/contracts/interface-catalog"
import { createPluginVerificationSnapshot } from "@/lib/plugin/core/verification"
import { isDeveloperModeEnabled } from "@/lib/plugin/devtools/developer-mode"
import { getPluginSignatureVerifier } from "@/lib/plugin/security/signature"
import {
  advancePluginActivationProgress,
  beginPluginActivationProgress,
  cancelPluginActivationProgress,
  completePluginActivationProgress,
  failPluginActivationProgress,
} from "@/stores/plugin-runtime/plugin-activation-progress-store"
import { pluginHasApiPermission, pluginHoldsPermission } from "@/lib/plugin/api/permission-api"
import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import { subscribePluginSecurityPosture } from "@/lib/plugin/security/security-posture"
import { postureChangesFixedNetworkSurface } from "@/lib/plugin/core/plugin-network-allowlist"
import { grantPluginPermission, listPluginPermissions, revokePluginPermission } from "./transport"
import { getPluginConsentBroker } from "@/lib/plugin/security/consent-broker"
import {
  applyWasmCapabilityGrant,
  clearWasmCapabilityGrant,
  getGrantedPreopens,
  manifestWithGrantedPreopens,
  type StagedPackageReview,
  type WasmCapabilityGrantDecision,
} from "@/lib/plugin/security/wasm-grant"
import {
  forgetPermissionDecisions,
  loadPermissionDecisions,
  restorePermissionDecisions,
  snapshotPermissionDecisions,
} from "@/lib/plugin/security/permission-decisions"
import type { PluginPermissionRow } from "@/lib/db/plugin-types"
import { canUseTauriInvoke, isTauri } from "@/lib/native/utils"
import {
  installFromGit,
  GitToolchainMissingError,
  type GitInstallArgs,
  type GitInstallResult,
} from "@/lib/plugin/package/git-installer"
import {
  installFromLocalFile,
  installPluginBundleFromLocalFile,
  type LocalInstallArgs,
} from "@/lib/plugin/package/local-installer"
import {
  installFromUrl,
  installPluginBundleFromUrl,
  recordInstalledPublisher,
  type HttpInstallArgs,
  type HttpInstallResult,
} from "@/lib/plugin/package/http-installer"
import {
  validateActivationEvent,
  validateHookPoint,
  type PluginPointGovernanceMode,
} from "@/lib/plugin/contracts/plugin-points"
import {
  recordPluginPointDiagnostic,
  recordSilentFailure,
} from "@/lib/plugin/contracts/diagnostics-store"
import {
  findCrossGraphCycles,
  resolveLoadOrder,
  type LoadOrderPluginInput,
  type LoadOrderBlockReason,
} from "@/lib/plugin/core/load-order"
import {
  getBrowserBuiltinRegistry,
  getBrowserBuiltinRegistryEntry,
} from "./browser-builtin-registry"
import {
  buildWasmNodeDefs,
  buildWasmTriggerDefs,
  buildWasmToolDefinitions,
  callWasmExport,
  getWasmRuntimeGeneration,
  updateWasmPluginConfig,
} from "./wasm-loader"
import { bindWasmLogGeneration } from "@/lib/plugin/wasm-bridge/log-buffer"
// PR-D — overlay-registry capabilities (skills / mcp-server-preset /
// native-anthropic-tool / external-agent-preset) now flow through the
// codified `CAPABILITY_BRIDGE_MAP`. Bespoke capabilities (modes,
// commands, themes, lsp, custom-theme cleanup, message-part renderers,
// extensions, slash commands, a2ui components/templates) stay on
// their existing hand-rolled branches because their per-entry logic
// doesn't fit the uniform register/unregister contract.
import {
  OVERLAY_REGISTRY_CAPABILITIES,
  OVERLAY_REGISTRY_CAPABILITY_KEYS,
} from "@/lib/plugin/contracts/capability-bridge-map"
// Async sibling of the overlay map: 7 contribution fields wired through
// dynamic-import bridges (ai/ocr/workspace/message-renderer/connectors/
// fonts/wallpapers). Driven by one `await` loop on each side, mirroring the
// overlay dispatch.
import {
  MODULE_BRIDGE_CAPABILITIES,
  MODULE_BRIDGE_CAPABILITY_KEYS,
} from "@/lib/plugin/contracts/module-bridge-map"
import { pluginHostHasScreen } from "@/lib/plugin/contracts/governed-context"
import { createPluginAssetResolver } from "@/lib/plugin/core/plugin-asset-resolver"
import { invalidateConfigComponentForPlugin } from "@/lib/plugin/bridge/config-component-bridge"
// Skill detach still calls unregisterSkillsByPlugin directly after the
// per-character cleanup hook; the map's bulk unregister fires for the
// other three capabilities via the disable loop.
import { unregisterSkillsByPlugin } from "@/lib/plugin/registries/skill-registry"
import { refreshAllPackWarnings } from "@/lib/plugin/registries/character-pack-registry"
import { invokeCancellable } from "./cancellable-invoke"
import { declineProcessApprovals } from "@/lib/plugin/persistent-processes/approval"
import { endpointDeclareRequest } from "@/lib/plugin/endpoints/native"
import { declineEndpointRequests } from "@/lib/plugin/endpoints/request"
import {
  declarePersistentProcesses,
  persistentProcessesSupported,
  releasePersistentProcesses,
} from "@/lib/plugin/persistent-processes/client"
import { PERSISTENT_PROCESS_PERMISSION } from "@/lib/plugin/persistent-processes/start"
import {
  followPersistentProcesses,
  hasLivePersistentProcess,
  noteProcessRecord,
  refreshPersistentProcesses,
} from "@/lib/plugin/persistent-processes/store"
import { assertPluginManifestParity, findPluginManifestParityIssues } from "./manifest-parity"
import { PLUGIN_MANIFEST_CONTRIBUTIONS } from "@cognia/plugin-contract/contracts/catalog"
import {
  beginPluginI18nBatch,
  endPluginI18nBatch,
  registerPluginI18n,
  unregisterPluginI18n,
} from "@/lib/i18n/plugin-i18n-registry"
import { registerExtensionsForPlugin } from "@/lib/plugin/bridge/extension-bridge"
import {
  clearTemplatesForPluginContext,
  registerLegacyPluginTemplateCompatibility,
  registerPluginTemplatePackages,
} from "@/lib/plugin/api/templates-api"
import { getTemplateRuntime } from "@/lib/templates/runtime"
import {
  scheduledTaskRegistrationId,
  unregisterScheduledTaskDefsByPlugin,
} from "@/lib/plugin/scheduler/scheduled-task-registry"
import {
  dispatchPluginError,
  PLUGIN_ENABLE_FAILED_EVENT,
  type PluginEnableFailedEventDetail,
} from "@/lib/plugin/error-bus"
import { PluginDisposableScope } from "./disposable-scope"
import {
  admitPlugin,
  openActivation,
  PluginStartupHeldError,
  type ActivationBracket,
  type AdmissionVerdict,
  type StartupAdmissionPort,
} from "./startup-admission"
import {
  isMirroredPluginClient,
  subscribeMirroredPluginRows,
  type MirroredPluginRow,
} from "./mirrored-client"
import { registerRuntimeTargetCleanup } from "@/lib/runtime/runtime-target-lifecycle"
import {
  capturePluginRuntimeOwner,
  getPluginRuntimeAccountId,
} from "@/lib/plugin/security/account-runtime-gate"
import { invalidateBootCapability } from "@/lib/boot/capabilities"
import {
  InMemoryPluginLifecycleStateAdapter,
  PluginLifecycleRevisionError,
  createPersistentPluginLifecycleStateAdapter,
  deriveLegacyPluginIntent,
  type PluginActualState,
  type PluginDirtyDiagnostic,
  type ScheduleActivation,
  type ScheduleCleanup,
  type SuspendedSchedules,
  type PluginIntent,
  type PluginLifecyclePatch,
  type PluginLifecycleRecord,
  type PluginLifecycleStateAdapter,
} from "./lifecycle-state"
import {
  PluginActivationConflictError,
  PluginLifecycleCoordinator,
  pluginLifecycleCoordinator,
  type PluginActivationLease,
  type PluginGraphOperationOptions,
  type PluginGraphReservation,
  type PluginLifecycleCoordinatorSnapshot,
  type PluginIntentPauseLease,
} from "./lifecycle-coordinator"

export function shouldEnablePluginDebug(
  plugin: Pick<Plugin, "config" | "source">,
  developerModeEnabled = isDeveloperModeEnabled()
): boolean {
  return plugin.config?.debug === true || (developerModeEnabled && plugin.source !== "builtin")
}

// =============================================================================
// Governance mode resolution
// =============================================================================

/**
 * Resolve the effective plugin-point governance mode, honoring the
 * `COGNIA_PLUGIN_POINT_GOVERNANCE_MODE` env override when present so the flip
 * between warn and block can be reversed without a code deploy.
 */
export function resolveGovernanceMode(
  configured?: PluginPointGovernanceMode
): PluginPointGovernanceMode {
  const fromEnv =
    typeof process !== "undefined" ? process.env?.COGNIA_PLUGIN_POINT_GOVERNANCE_MODE : undefined
  if (fromEnv === "warn" || fromEnv === "block") {
    return fromEnv
  }
  return configured || "warn"
}

// =============================================================================
// Types
// =============================================================================

export interface PluginManagerConfig {
  /** Trusted service resolution context for all activations owned by this manager. */
  serviceRealm?: PluginRealmContext
  pluginDirectory: string
  runtimeProfile?: PluginRuntimeProfile
  enablePython?: boolean
  pythonPath?: string
  autoEnable?: boolean
  /** A dedicated headless session admitting only explicitly selected disk plugins. */
  externalOnly?: boolean
  sandboxed?: boolean
  hostVersion?: string
  compatibilityMode?: "warn" | "block"
  pluginPointGovernanceMode?: PluginPointGovernanceMode
  /**
   * Inject a frontend-module importer for Node hosts (the CLI). Forwarded to the
   * {@link PluginLoader} so non-builtin `frontend` plugins load via dynamic
   * `import()` instead of the Tauri / fetch / eval strategies that don't exist
   * under Node. See `cli/src/plugin/node-importer.ts`.
   */
  frontendImporter?: PluginLoaderOptions["frontendImporter"]
  /**
   * Inject a fetcher for the generated browser built-in plugin chunks. Their
   * catalog URLs are root-relative (`/_cognia/builtin-plugins/…`), which only
   * resolves against a document origin — Node's `fetch` rejects them outright.
   * Node hosts pass a reader for the chunks staged next to the bundle. See
   * `cli/src/plugin/builtin-asset-fetcher.ts`.
   */
  builtinAssetFetcher?: typeof fetch
  /** Host-neutral native lifecycle transport for Node-target plugins. */
  nodeHostInvoker?: import("../launcher/launchPluginJs").PluginJsHostInvoker
  /** Host-neutral native event subscription transport for Node-target plugins. */
  nodeHostSubscriber?: <T>(
    event: string,
    handler: (payload: T) => void
  ) => Promise<() => void> | (() => void)
  /**
   * Max plugins enabled concurrently within a single dependency layer at
   * startup restore. Bounds the thundering-herd of module loads against the
   * sidecar. Default 4. Tests pin it to 1 for deterministic ordering.
   */
  maxLoadConcurrency?: number
  activationTimeoutMs?: number
  pendingRegistrationGraceMs?: number
  /**
   * ADR-0260 startup admission: this boot's decision and its activation-mark
   * writers. Omitted on hosts without a startup policy: every plugin is
   * admitted.
   */
  startupAdmission?: StartupAdmissionPort
  /**
   * Which plugins may start with the boot because they declare it. Omitted:
   * all of them. A host that needs only a few names them here. The others stay
   * installed, and start when the person enables them or when
   * {@link PluginManager.startRemainingPlugins} runs.
   */
  startupScope?: (plugin: Pick<Plugin, "manifest" | "source">) => boolean
  /** Host-specific durable lifecycle control-plane storage. */
  lifecycleStateAdapter?: PluginLifecycleStateAdapter
  /** Shared within one host realm; injectable for isolated tests/dev hosts. */
  lifecycleCoordinator?: PluginLifecycleCoordinator
  managerId?: string
  /** Stage-gated lifecycle features; omitted features keep legacy behavior. */
  lifecycleFeatures?: {
    ledgerV2?: boolean
    runtimeServices?: boolean
    scopedRealms?: boolean
  }
  serviceRegistry?: PluginServiceRegistry
}

/** Default concurrency for layered startup restore. */
const DEFAULT_MAX_LOAD_CONCURRENCY = 4

function skillAttachments(skills: readonly PluginSkillDef[] = []) {
  const attachments = new Map<string, Set<string>>()
  for (const def of skills) {
    if (def.invocationPolicy === "explicit" || def.scope === "global" || def.scope === "team")
      continue
    for (const id of def.attachToCharacterIds ?? []) {
      const selected = attachments.get(id) ?? new Set<string>()
      selected.add(def.id)
      attachments.set(id, selected)
    }
  }
  return attachments
}

type LedgerStatus = "installed" | "loaded" | "enabled" | "disabled" | "error"

/** What the Host's status ledger (`plugin_list`) says while a plugin needs a restart. */
const RESTART_REQUIRED_STATUS = "restart_required"

function ledgerStatusOf(status: PluginStatus | undefined): LedgerStatus {
  switch (status) {
    case "loaded":
    case "enabled":
    case "disabled":
    case "error":
      return status
    case "suspended":
      return "disabled"
    default:
      return "installed"
  }
}

const PLUGIN_HOST_EPOCH = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

/**
 * Runtimes whose resources cannot outlive the host realm that created them.
 *
 * `frontend` is renderer closures. `native` is a `ctx.webview` / `ctx.window` /
 * `ctx.worker` handle, which the shell destroys along with the webview that
 * opened it. Neither has a generation-aware probe, so both are retired on a
 * host-epoch change instead — the same argument, and the same trade-off, in
 * both cases.
 *
 * `native` used to be excluded from that rule while also being excluded from
 * the isolated-runtime probe list, which left it with NO recovery path at all:
 * `missingRuntimeProbe` was unconditionally true for it, so a plugin that once
 * failed teardown holding a window handle stayed `dirty` across every restart
 * and refused to activate forever — and the Recover button in the plugin
 * detail header could not clear it either.
 */
function isHostScopedRuntime(runtime: PluginDirtyDiagnostic["runtime"]): boolean {
  return runtime === "frontend" || runtime === "native"
}

interface DiscoveredPlugin {
  manifest: PluginManifest
  path: string
  source: PluginSource
  descriptor?: ExtensionDescriptor
}

/**
 * Wire shape of one entry from `plugin_get_all` / `plugin_runtime_snapshot`,
 * mirroring the Rust `PluginRuntimeSnapshot`
 * (crates/cognia-plugin-runtime/src/lib.rs).
 *
 * The struct carries no `serde(rename_all)`, so the fields stay **snake_case**
 * on the wire, and the two `Option` fields have no `skip_serializing_if`, so
 * they are always present (as `null`). `status` is a free-form `String` on the
 * Rust side — validate it with `isPluginStatus` before handing it to a typed
 * store setter. Deliberately minimal: TS owns all the rich metadata, so there
 * is no manifest, path, or source here to discover a plugin from.
 */
interface PluginRuntimeSnapshot {
  plugin_id: string
  version: string
  status: string
  last_error: string | null
  loaded_at: string | null
  install_path: string
}

/**
 * Every `PluginStatus`, as a keyed record rather than an array.
 *
 * The record shape is the point: `Record<PluginStatus, true>` makes a member
 * added to the union a compile error here, whereas `readonly PluginStatus[]`
 * only asks that the entries *be* statuses and says nothing about covering
 * them. Under the array, a new status would have narrowed to `false` in
 * `isPluginStatus` and `reconcileWithRuntimeLedger` would have silently skipped
 * every plugin the native runtime reported in it — a stale status in the store
 * with no error anywhere.
 */
const PLUGIN_STATUSES: Record<PluginStatus, true> = {
  discovered: true,
  installed: true,
  loading: true,
  loaded: true,
  enabling: true,
  enabled: true,
  disabling: true,
  disabled: true,
  suspended: true,
  unloading: true,
  error: true,
  updating: true,
}

/** Narrow the runtime ledger's free-form status string to the typed union. */
function isPluginStatus(value: unknown): value is PluginStatus {
  return typeof value === "string" && Object.hasOwn(PLUGIN_STATUSES, value)
}

export type PluginActivationRuntimeEvent =
  | "startup"
  | "onTerminal"
  | `onTaskType:${string}`
  | `onChatParticipant:${string}`
  | `onLanguageModelTool:${string}`
  | `onWebviewPanel:${string}`
  | `onTerminalProfile:${string}`
  | `onCustomEditor:${string}`
  | `onFileSystem:${string}`
  | `onDebugResolve:${string}`
  | `onNotebook:${string}`
  | `onWalkthrough:${string}`
  | `onCommand:${string}`
  | `onTool:${string}`
  | `onView:${string}`
  | `onUri:${string}`
  /** An editor opened a document of this language. */
  | `onLanguage:${string}`
  /** The host found a file matching the addressed plugin's `workspaceContains:` globs. */
  | `workspaceContains:${string}`
  /** Something asked for a session from this authentication provider. */
  | `onAuthenticationRequest:${string}`

interface PluginDiscoveryProjection {
  source: PluginSource
  installRootKind?: PluginInstallRootKind
  compatibilityDiagnostics: ExtensionCompatibilityDiagnostic[]
  descriptor: ExtensionDescriptor
}

interface ParsedActivationSpec {
  managedEvents: string[]
  terminal: boolean
  taskTypes: string[]
  chatParticipants: string[]
  languageModelTools: string[]
  webviewPanels: string[]
  terminalProfiles: string[]
  startup: boolean
  commandEvents: string[]
  toolEvents: string[]
  viewEvents: string[]
  /** True when the plugin declares `onUri` (it handles its own deep-links). */
  uriActivation: boolean
  /** Language ids from `onLanguage:<id>`. */
  languageEvents: string[]
  /** True when the plugin declares any `workspaceContains:<glob>`. */
  workspaceContains: boolean
  /** Provider ids from `onAuthenticationRequest:<id>`; `*` for the bare event. */
  authenticationEvents: string[]
  rawEvents: PluginActivationEvent[]
}

interface OptionalServiceSubscription {
  pluginId: string
  serviceId: string
  generation: number
  listener: PluginOptionalServiceListener
  child?: PluginDisposableScope
  providerId?: string
  providerGeneration?: number
  closed: boolean
  refreshQueue: Promise<void>
}

/**
 * Mutable progress record passed through `installPlugin`. Each step the
 * pipeline completes flips a boolean here; if a later step throws, the
 * catch block uses this record to undo only the work that actually
 * landed (no double-revoke, no remove-of-things-never-added).
 *
 * Kept narrow on purpose — install only needs to undo a handful of
 * side effects (`plugin_install` Tauri call, store row, permission
 * grants, WASM preload). Runtime teardown deliberately has no shallow
 * resurrection path: once teardown starts, old effects stay detached.
 */
/** Every runtime `PluginSource`; a Dexie row stores it as a plain string. */
const PLUGIN_SOURCES: ReadonlySet<PluginSource> = new Set<PluginSource>([
  "builtin",
  "local",
  "marketplace",
  "git",
  "dev",
])

/** Store statuses that describe a live (or stopping) runtime, not just a package. */
const RUNTIME_ENTRY_STATUSES: ReadonlySet<Plugin["status"]> = new Set([
  "loading",
  "loaded",
  "enabling",
  "enabled",
  "disabling",
  "disabled",
  "suspended",
  "unloading",
])

interface StagedBackendInstallResult {
  manifest: PluginManifest
  path: string
  source?: PluginSource
  installRootKind?: PluginInstallRootKind
  transactionId?: string
}

interface InstallTransactionState {
  wasmPreloadGeneration?: string
  pluginId: string | null
  pluginPath: string | null
  manifest: PluginManifest | null
  stepsCompleted: {
    backendInstall: boolean
    storeDiscovery: boolean
    storeInstall: boolean
    permissionRegistration: boolean
  }
}

/** Python runtime information */
export interface PythonRuntimeInfo {
  available: boolean
  version: string | null
  /**
   * `uv --version` when it is on PATH. `null` means the faster installer is
   * absent and the guided install (`plugin_python_install_uv`) is worth
   * offering; the runtime still works on pip.
   */
  uv_version: string | null
  plugin_count: number
  /** Loaded plugins currently demoted to a dormant lazy slot. */
  lazy_hosts: number
  total_calls: number
  total_execution_time_ms: number
  failed_calls: number
}

/** Python plugin information */
export interface PythonPluginInfo {
  plugin_id: string
  generation: string
  sdk_version: string
  protocol_version: string
  contract_version: string
  runtime_id: string
  capabilities: string[]
  legacy_adapter: boolean
  tool_count: number
  hook_count: number
}

// =============================================================================
// Typed errors (PR-A)
// =============================================================================

/**
 * Thrown when a plugin's `enablePlugin` flow fails partway. Carries
 * the original cause + pluginId so UI callers can pattern-match
 * (e.g. show a "retry" affordance only for known recoverable errors)
 * without parsing a free-form error message.
 *
 * The original cause is preserved on the `cause` field per the
 * standard `Error` extension pattern.
 */
export class PluginEnableError extends Error {
  constructor(
    public readonly pluginId: string,
    public readonly originalError: unknown
  ) {
    super(
      `Failed to enable plugin "${pluginId}": ${
        originalError instanceof Error ? originalError.message : String(originalError)
      }`,
      { cause: originalError }
    )
    this.name = "PluginEnableError"
  }
}

/**
 * Thrown when a plugin can't be enabled because a *required* dependency is
 * missing, disabled, version-mismatched, or part of a dependency cycle (see
 * `lib/plugin/core/load-order.ts`). Distinct from `PluginEnableError` so UI
 * callers can show "install/enable the missing dependency" rather than a
 * generic retry. The unmet reasons are carried for messaging.
 */
/**
 * Thrown when a python/hybrid plugin is loaded while the manager's
 * `enablePython` config is off (browser profile, or desktop with the
 * runtime explicitly disabled). Typed so UI callers can distinguish
 * "runtime disabled by configuration" from a backend load failure.
 */
export class PythonRuntimeDisabledError extends Error {
  constructor(public readonly pluginId: string) {
    super(`Cannot load Python plugin "${pluginId}": the Python runtime is disabled in this profile`)
    this.name = "PythonRuntimeDisabledError"
  }
}

export class PluginDependencyError extends Error {
  constructor(
    public readonly pluginId: string,
    public readonly reasons: readonly LoadOrderBlockReason[]
  ) {
    super(
      `Cannot enable plugin "${pluginId}": unmet required dependencies — ${reasons
        .map((r) => `${r.dependencyId} (${r.kind})`)
        .join(", ")}`
    )
    this.name = "PluginDependencyError"
  }
}

export class PluginDependencyInUseError extends Error {
  constructor(
    public readonly pluginId: string,
    public readonly blockedBy: readonly string[]
  ) {
    super(
      `Cannot stop plugin "${pluginId}": required by ${blockedBy
        .map((dependentId) => `"${dependentId}"`)
        .join(", ")}`
    )
    this.name = "PluginDependencyInUseError"
  }
}

export class PluginIntentDisabledError extends Error {
  constructor(public readonly pluginId: string) {
    super(`Plugin "${pluginId}" is explicitly disabled`)
    this.name = "PluginIntentDisabledError"
  }
}

export class PluginDirtyRuntimeError extends Error {
  constructor(public readonly pluginId: string) {
    super(`Plugin "${pluginId}" has unconfirmed runtime resources; recover it before activation`)
    this.name = "PluginDirtyRuntimeError"
  }
}

/**
 * Thrown when a `frontend`/`hybrid` plugin from a source that is not
 * inherently trusted (`local`/`marketplace`/`git`) is loaded before the user
 * has explicitly trusted it (ADR 0013 frontend trust boundary). These plugins
 * execute un-sandboxed JavaScript in the renderer realm, so the load is
 * refused outright rather than degraded. Typed so UI callers can point the
 * user at the trust toggle instead of showing a generic load failure.
 */
export class PluginFrontendTrustError extends Error {
  constructor(
    public readonly pluginId: string,
    public readonly source: PluginSource,
    /**
     * `unsigned-vscode-extension`: a VS Code extension whose bytes no Open VSX
     * signature vouches for (a dropped `.vsix`, or one signed by a key Cognia
     * does not pin). It runs with real file, network and process access, so
     * it too starts only once the user trusts it.
     */
    public readonly reason: "renderer-js" | "unsigned-vscode-extension" = "renderer-js"
  ) {
    super(
      reason === "unsigned-vscode-extension"
        ? `Cannot start VS Code extension "${pluginId}": no Open VSX signature vouches for it. Grant it explicit trust in the plugin's Permissions tab to start it.`
        : `Cannot load plugin "${pluginId}": it runs un-sandboxed JavaScript in the renderer and comes from the untrusted source "${source}". Grant it explicit trust in the plugin's Permissions tab to load it.`
    )
    this.name = "PluginFrontendTrustError"
  }
}

/**
 * Hooks that intercept the user↔model conversation (prompts, tool calls,
 * tool results). Declaring ANY of these requires the high-risk
 * `hooks:chat-intercept` manifest permission — enforced in
 * `validateHookDeclarations`.
 */
export const CHAT_INTERCEPT_HOOKS = [
  "onUserPromptSubmit",
  "onPreToolUse",
  "onPostToolUse",
  "onMessageSend",
  "onMessageReceive",
] as const

/**
 * Hooks that sit on the IM connector pipeline, and the permission each needs.
 * `onConnectorInbound` sees (and can drop or label) every inbound message from
 * Lark / Slack / Discord / Telegram before an agent does; `onConnectorOutbound`
 * rewrites what is sent. Both used to register with no permission at all, so a
 * plugin could read every IM conversation without the permission review ever
 * showing it. Enforced in `validateHookDeclarations`, for TypeScript and Python
 * hook bags alike.
 */
export const CONNECTOR_HOOK_PERMISSIONS = {
  onConnectorInbound: "connectors:read",
  onConnectorOutbound: "connectors:send",
} as const

// =============================================================================
// Plugin Manager Singleton + Factory (PR-E)
// =============================================================================

interface PluginManagerRuntime {
  unregisterTarget?: () => void
  retiring?: Promise<void>
  instance: PluginManager | null
  initialization: Promise<PluginManager> | null
  sequence: number
  teardownRequested: boolean
}

const moduleRuntime: PluginManagerRuntime = {
  instance: null,
  initialization: null,
  sequence: 0,
  teardownRequested: false,
}

export class PluginManagerTeardownError extends Error {
  constructor(detail: string) {
    super(`Plugin manager teardown is incomplete: ${detail}`)
    this.name = "PluginManagerTeardownError"
  }
}

function getPluginManagerRuntime(): PluginManagerRuntime {
  if (typeof window === "undefined") return moduleRuntime
  // Fast Refresh can replace this module while the old manager still owns
  // plugin leases and registrations. Keep its identity AND pending boot in
  // the browser realm; a full page reload naturally starts a fresh runtime.
  const scope = window as Window & { __COGNIA_PLUGIN_MANAGER_RUNTIME__?: PluginManagerRuntime }
  return (scope.__COGNIA_PLUGIN_MANAGER_RUNTIME__ ??= {
    instance: null,
    initialization: null,
    sequence: 0,
    teardownRequested: false,
  })
}

export function getPluginManager(): PluginManager {
  const { instance } = getPluginManagerRuntime()
  if (!instance) {
    throw new Error("Plugin manager not initialized. Call initializePluginManager first.")
  }
  return instance
}

/**
 * Build a fresh `PluginManager` without touching the module-level
 * default instance. PR-E added this so tests / dev-mode can spin up
 * an isolated manager alongside the running one (e.g. for plugin
 * dev-server sandboxing). Behaviour matches `new PluginManager(config)`
 * — exposed as a named export so callers reading the code at a glance
 * see "factory" rather than `new`.
 */
export function createPluginManager(config: PluginManagerConfig): PluginManager {
  return new PluginManager(config)
}

export async function initializePluginManager(config: PluginManagerConfig): Promise<PluginManager> {
  const runtime = getPluginManagerRuntime()
  if (runtime.retiring) await runtime.retiring
  if (runtime.teardownRequested) {
    // An earlier teardown could not dispose the manager. Nothing else retries
    // it, and a same-account unlock never tears down again, so try it here: a
    // manager whose plugins have since let go of their resources is disposed
    // now, and one that still holds them keeps this boot refused.
    if (!runtime.initialization) {
      try {
        await disposePluginManager()
      } catch {
        // Fall through to the refusal below.
      }
    }
    if (runtime.teardownRequested) {
      throw new PluginManagerTeardownError(
        "finish unloading the previous account runtime before boot"
      )
    }
  }
  if (runtime.initialization) {
    return runtime.initialization
  }
  if (runtime.instance?.isInitialized()) {
    return runtime.instance
  }

  const manager = runtime.instance ?? createPluginManager(config)
  runtime.instance = manager
  if (
    !runtime.unregisterTarget &&
    (config.runtimeProfile === "mobile" || config.runtimeProfile === "browser")
  ) {
    const accountId = getPluginRuntimeAccountId()
    if (accountId) {
      runtime.unregisterTarget = registerRuntimeTargetCleanup(async () => {
        if (runtime.instance !== manager) return
        invalidateBootCapability("plugin-runtime")
        if (typeof window !== "undefined") window.__cogniaPluginRuntimeReady = false
        const { teardownPluginTargetRuntime } =
          await import("@/lib/plugin/security/account-isolation")
        if (runtime.instance === manager) await teardownPluginTargetRuntime(accountId)
      })
    }
  }
  const initialization = manager.initialize().then(() => manager)
  runtime.initialization = initialization
  try {
    return await initialization
  } finally {
    // A failed boot can already own live plugins. Retain its manager so a
    // retry or account teardown can reconcile those resources, rather than
    // leaving leases behind and constructing a conflicting replacement.
    if (runtime.initialization === initialization) runtime.initialization = null
  }
}

/**
 * Test-only escape hatch — drops the default instance so the next
 * `initializePluginManager()` call starts from scratch. Throws when
 * called outside the test runner so production code can't reach for
 * it accidentally. Matches the `__resetForTesting` convention from
 * `lib/plugin/registries/createOverlayRegistry.ts:74`.
 */
export function __resetPluginManagerForTesting(): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("__resetPluginManagerForTesting is only callable in NODE_ENV=test")
  }
  const runtime = getPluginManagerRuntime()
  runtime.instance?.stopIdleSweep()
  runtime.unregisterTarget?.()
  runtime.unregisterTarget = undefined
  runtime.instance = null
  runtime.initialization = null
  runtime.retiring = undefined
  runtime.teardownRequested = false
}

/**
 * Let a boot that is still running settle before its account is torn down.
 * The boot stops starting the plugins it has not reached yet; the ones already
 * starting finish or hit their activation timeout. The caller can then unload
 * exactly what the boot left running and dispose the manager, instead of
 * finding initialization still in flight and leaving the teardown pending
 * with nobody to finish it. A failed boot settles too, and its manager stays
 * for that cleanup.
 */
export async function settlePluginManagerBoot(): Promise<void> {
  const runtime = getPluginManagerRuntime()
  const owner = runtime.instance
  if (!owner) return
  owner.cancelBoot()
  if (runtime.initialization) await Promise.allSettled([runtime.initialization])
  await owner.settleActivations()
}

export function pluginRuntimeUnloadOrder(): string[] {
  return getPluginManagerRuntime().instance?.runtimePluginIds() ?? []
}

/**
 * Finish account teardown after callers unload its plugins. Keep the owner
 * reachable if cleanup is incomplete, and refuse a new boot until disposal
 * succeeds. Fast Refresh reuses the browser runtime instead of disposing it.
 */
export function disposePluginManager({ closingAccount = false } = {}): Promise<void> {
  const runtime = getPluginManagerRuntime()
  if (runtime.retiring) return runtime.retiring
  runtime.teardownRequested = true
  let writes: Promise<void>
  try {
    if (runtime.initialization) {
      throw new PluginManagerTeardownError("initialization is still running")
    }
    writes =
      runtime.instance?.dispose() ?? (closingAccount ? retirePluginObservers() : Promise.resolve())
    runtime.unregisterTarget?.()
    runtime.unregisterTarget = undefined
    runtime.instance = null
    runtime.teardownRequested = false
  } catch (error) {
    if (!closingAccount) throw error
    // Lock still revokes this database even if a lease prevents manager disposal.
    writes = retirePluginObservers().then(() => {
      throw error
    })
  }
  const retiring = writes.finally(() => {
    if (runtime.retiring === retiring) runtime.retiring = undefined
  })
  runtime.retiring = retiring
  return retiring
}

async function retirePluginObservers(): Promise<void> {
  stopPluginApiSpanBridge()
  await Promise.all([stopPluginTelemetry(), stopPluginAuditLogPersistence()])
}

/**
 * Produce a structured-clone-safe copy of a plugin manifest for persistence
 * into the Dexie `plugins` table. Some manifests carry live runtime objects
 * whose members are functions (e.g. a `sharedMemoryAdapters[]` adapter's
 * `write`/`read`/`delete`). IndexedDB's structured-clone algorithm throws
 * `DataCloneError` on functions, which would abort the whole discovery-row
 * write. A JSON round-trip drops every function-valued (and otherwise
 * non-serializable) property while preserving the serializable metadata the
 * discovery UI actually reads. Falls back to the original object only if the
 * manifest is somehow not JSON-encodable, letting the caller's try/catch log it.
 */
export function toClonableManifest(manifest: PluginManifest): PluginManifest {
  try {
    return JSON.parse(JSON.stringify(manifest)) as PluginManifest
  } catch {
    return manifest
  }
}

// =============================================================================
// Plugin Manager Class
// =============================================================================

export class PluginManager {
  private config: PluginManagerConfig
  private loader: PluginLoader
  private registry: PluginRegistry
  private hooksManager: PluginLifecycleHooks
  private contexts: Map<string, PluginContext> = new Map()
  private readonly managedIdeWakeups = new Map<string, number>()
  private readonly libraryModules = new PluginLibraryModules({
    getPluginDisposableScope: (pluginId) => this.getPluginDisposableScope(pluginId),
    peekPluginDisposableScope: (pluginId) => this.disposableScopes.get(pluginId),
    importLibraryEntry: (provider, entry) => this.loader.importLibraryEntry(provider, entry),
    getProviderContext: (providerId) => this.contexts.get(providerId),
  })
  private readonly activationSchedules = new Map<
    string,
    {
      scope: ReturnType<typeof captureDatabaseScope>
      plan: ScheduleActivation
      releaseWrite?: () => void
    }
  >()
  private savedScheduleOwners?: {
    scope: ReturnType<typeof captureDatabaseScope>
    ids: Promise<Set<string>>
  }
  private readonly pendingScheduleCleanup = new Map<string, ScheduleCleanup>()
  private disposableScopes: Map<string, PluginDisposableScope> = new Map()
  private readonly runtimeCleanupFailures = new Map<
    string,
    { runtime: PluginDirtyDiagnostic["runtime"]; error: unknown; runtimeGeneration?: string }
  >()
  private readonly activationLeases = new Map<string, PluginActivationLease>()
  private readonly pythonRuntimeGenerations = new Map<string, string>()
  private readonly pendingPythonEvents = new Map<string, PythonPluginEvent[]>()
  private readonly mirroredCatalog: boolean
  /** Why discovery could not save a plugin's row, by id; gone once it is saved. */
  private readonly unsavedRows = new Map<string, unknown>()
  private stopMirror?: () => void
  private readonly lifecycleState: PluginLifecycleStateAdapter
  private readonly lifecycleCoordinator: PluginLifecycleCoordinator
  private readonly managerId: string
  private readonly serviceRegistry: PluginServiceRegistry
  private readonly hostServiceRegistrations = new Map<
    string,
    { signature: string; dispose: () => void }
  >()
  private hostServiceUpdates: Promise<void> = Promise.resolve()
  private hostServicesStop?: () => void
  private optionalScopeSequence = 0
  private readonly waitingForLoad = new Set<string>()
  private readonly waitingPlugins = new Set<string>()
  private readonly optionalServiceRefreshes = new Set<string>()
  private readonly pendingOptionalServiceConsumers = new Map<string, string[]>()
  private readonly optionalServiceSubscriptions = new Map<
    string,
    Map<string, Set<OptionalServiceSubscription>>
  >()
  private readonly firstCommands = new Set<string>()
  private registeredSlashCommandsByPlugin: Map<string, string[]> = new Map()
  private readonly activationIntents = new Map<string, PluginIntent>()
  private slashCatalog?: { changed(): void; dispose(): void }
  private activationCompletions = new Map<string, Promise<void>>()
  private readonly mountedViews = new Map<`onView:${string}`, number>()
  private readonly withdrawing = new Set<string>()
  // The post-install config rollback hook has no transaction snapshot. Retain
  // only confirmed fresh installs so it never releases a replacement's owner.
  private freshInstallRollbacks = new Set<string>()
  /**
   * In-flight `enablePlugin` promises keyed by plugin id. Dedupes concurrent
   * enables of the same plugin (e.g. a shared dependency enabled by two
   * dependents in the same restore layer) so its contributions register and
   * its `onEnable` hook fire exactly once. Without this, the `status ===
   * "enabled"` early-return races the late `store.enablePlugin` flip.
   */
  private enableInFlight: Map<string, Promise<void>> = new Map()
  // A rollback may propagate through another plugin's dependency activation.
  // Only the plugin that already emitted the dedicated notice owns that error.
  private readonly notifiedEnableFailures = new WeakMap<Error, string>()

  /**
   * Tail of the per-plugin `reloadPlugin` queue. Each step of a reload is
   * serialized by `withLifecycleLock`, but the reload as a whole is not: a
   * second reload that read the plugin as `disabled` mid-way through the first
   * skipped re-enabling and queued an unload behind the first one's enable,
   * leaving the plugin `enabled` with no runtime. File-watch saves and a CLI
   * dev session can each ask for a reload of the same plugin, so reloads of one
   * plugin run one after another.
   */
  private reloadQueue: Map<string, Promise<void>> = new Map()

  /**
   * Per-plugin lifecycle serialization (W6.4). Enable/disable/unload/
   * uninstall for the SAME plugin chain onto one queue so transitions can't
   * interleave (e.g. an enable racing a disable and re-registering half the
   * contributions the disable just tore down). Different plugins stay fully
   * concurrent.
   */
  private lifecycleQueues: Map<string, Promise<unknown>> = new Map()

  private withLifecycleLock<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new PluginManagerTeardownError("the manager has been disposed"))
    }
    const prev = this.lifecycleQueues.get(pluginId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    this.lifecycleQueues.set(pluginId, tail)
    void tail.then(() => {
      if (this.lifecycleQueues.get(pluginId) === tail) {
        this.lifecycleQueues.delete(pluginId)
      }
    })
    return run
  }
  private warnedActivationEvents: Set<string> = new Set()
  private syncedShellAllowlists: Set<string> = new Set()
  /**
   * Plugins that are taken down only to be started again. Their persistent
   * processes go on (ADR-0277): the next load declares them again, and the Host
   * ends the ones whose declaration changed.
   */
  private keepingProcesses: Set<string> = new Set()
  private activationSpecCache = new WeakMap<PluginManifest, ParsedActivationSpec>()
  private activationPatternCache = new Map<string, RegExp>()
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null
  /** Restores the default interceptor identity resolver on teardown. */
  private interceptorIdentityDisposer?: () => void
  /** Guards against overlapping idle sweeps — one slow suspend must not let the
   * next interval tick start a second concurrent sweep on the same plugins. */
  private idleSweepRunning = false
  private initialized = false
  private vscodeActivationTriggersStop?: () => void
  private vscodeWebviewRestorationStop?: () => void
  private disposed = false
  private readonly bootController = new AbortController()
  private pageNavigation?: ReturnType<typeof getDocumentNavigation>
  private readonly retireDocument = () => this.cancelBoot()
  private get bootCancelled(): boolean {
    return this.bootController.signal.aborted
  }
  private startupScope: PluginManagerConfig["startupScope"]
  private compatibilityMode: "warn" | "block"
  private pluginPointGovernanceMode: PluginPointGovernanceMode
  private compatibilityRuntime: CompatibilityRuntime
  private runtimeProfile: PluginRuntimeProfile
  /** `plugin:python` Tauri event unlisten — set once by subscribePythonEvents. */
  private pythonEventsUnlisten: (() => void) | null = null

  /**
   * `plugin:python:host-request` unlisten — the plugin → host RPC channel
   * (ADR-0145), set once by subscribePythonHostRequests.
   */
  private pythonHostRequestsUnlisten: (() => void) | null = null

  /** Unsubscribe from the person's override edits (set once in initialize). */
  private userOverridesUnsubscribe: (() => void) | null = null

  /** Unsubscribe from security posture changes (set once in initialize). */
  private securityPostureUnsubscribe: (() => void) | null = null

  constructor(config: PluginManagerConfig) {
    this.config = config
    this.startupScope = config.startupScope
    this.managerId = config.managerId ?? `plugin-manager-${++getPluginManagerRuntime().sequence}`
    this.serviceRegistry =
      config.serviceRegistry ??
      (process.env.NODE_ENV === "test" ? new PluginServiceRegistry() : pluginServiceRegistry)
    this.lifecycleCoordinator =
      config.lifecycleCoordinator ??
      (process.env.NODE_ENV === "test"
        ? new PluginLifecycleCoordinator()
        : pluginLifecycleCoordinator)
    this.mirroredCatalog =
      (config.runtimeProfile === "mobile" || config.runtimeProfile === "browser") &&
      isMirroredPluginClient()
    this.lifecycleState = this.mirroredCatalog
      ? new InMemoryPluginLifecycleStateAdapter()
      : (config.lifecycleStateAdapter ??
        (process.env.NODE_ENV === "test"
          ? new InMemoryPluginLifecycleStateAdapter()
          : createPersistentPluginLifecycleStateAdapter({
              readRow: getPlugin,
              readAllRows: listPlugins,
              writeLifecycle: (pluginId, lifecycle) => updatePlugin(pluginId, { lifecycle }),
              compareAndWriteLifecycle: compareAndSetPluginLifecycle,
            })))
    this.loader = new PluginLoader({
      frontendImporter: config.frontendImporter,
      builtinAssetFetcher: config.builtinAssetFetcher,
      builtinLifetime: {
        signal: this.bootController.signal,
        wait: () => this.pageNavigation?.wait(this.bootController.signal),
      },
      nodeHostInvoker: config.nodeHostInvoker,
      nodeHostSubscriber: config.nodeHostSubscriber,
    })
    this.registry = new PluginRegistry()
    this.hooksManager = getPluginLifecycleHooks()
    // Interceptor records carry the identity the DISPATCHER trusts, so it has
    // to come from the activation lease rather than from anything a plugin
    // states about itself. The manager owns the lease, so it installs the
    // resolver; the interceptor modules stay below it and never import it back.
    this.interceptorIdentityDisposer = setInterceptorIdentityResolver((pluginId) =>
      this.resolveInterceptorIdentity(pluginId)
    )
    this.compatibilityMode = config.compatibilityMode || "warn"
    this.pluginPointGovernanceMode = resolveGovernanceMode(config.pluginPointGovernanceMode)
    this.runtimeProfile = config.runtimeProfile || "tauri"
    this.compatibilityRuntime = {
      cogniaVersion: config.hostVersion || APP_VERSION,
      nodeVersion: typeof process !== "undefined" ? process.versions?.node : undefined,
    }
    this.syncHostServices()
    this.hostServicesStop = subscribeHostAuthProviderServices(() => {
      this.syncHostServices()
      const unavailable = Object.values(usePluginStore.getState().plugins).filter(
        (plugin) =>
          (plugin.status === "enabled" ||
            plugin.status === "loaded" ||
            plugin.status === "loading" ||
            plugin.status === "enabling") &&
          this.evaluatePluginServices(plugin).required.length > 0
      )
      this.hostServiceUpdates = this.hostServiceUpdates
        .then(async () => {
          if (this.disposed || !this.runtimeServicesEnabled()) return
          for (const plugin of unavailable) {
            await this.parkServiceConsumer(plugin.manifest.id)
          }
          await this.resumeWaitingServiceConsumers()
          await this.refreshScopedOptionalServiceConsumers(undefined, [
            ...this.optionalServiceSubscriptions.keys(),
          ])
        })
        .catch((error: unknown) => {
          loggers.manager.error("Host service lifecycle reconciliation failed", error)
        })
    })
  }

  private syncHostServices(): void {
    const providers = hostAuthProviderServices()
    for (const [id, registration] of this.hostServiceRegistrations) {
      const provider = providers.find((item) => item.providerId === id)
      if (provider && JSON.stringify(provider.services) === registration.signature) continue
      registration.dispose()
      this.hostServiceRegistrations.delete(id)
    }
    for (const provider of providers) {
      if (this.hostServiceRegistrations.has(provider.providerId)) continue
      this.hostServiceRegistrations.set(provider.providerId, {
        signature: JSON.stringify(provider.services),
        dispose: this.serviceRegistry.registerHostProvider(provider.providerId, provider.services),
      })
    }
  }

  private async supportsShellSpawn(permissions: readonly string[]): Promise<boolean> {
    if (!permissions.includes("process:spawn") || !this.canInvokeNativeHost()) return false
    try {
      const capabilities =
        await this.invokeNativeHost<{ api: string; supported: boolean }[]>(
          "plugin_get_capabilities"
        )
      return capabilities.some((entry) => entry.api === "shell:spawn" && entry.supported)
    } catch (error) {
      loggers.manager.warn("Failed to negotiate plugin process support", error)
      return false
    }
  }

  private canInvokeNativeHost(): boolean {
    return Boolean(this.config.nodeHostInvoker) || canUseTauriInvoke()
  }

  /**
   * Uninstall a plugin this runtime has no record of: a package discovery
   * never registered, a draft that was never installed, or what an interrupted
   * uninstall left behind. There is no runtime to tear down; everything else
   * goes as in {@link uninstallPlugin}, and every step can run again.
   * `manifest` is the saved row's, when there is one.
   */
  async uninstallUnregisteredPlugin(
    pluginId: string,
    options: {
      manifest?: Partial<PluginManifest>
      purgeData: boolean
      /** Remove the package some other way than through this manager's native host. */
      removePackage?: () => Promise<void>
    }
  ): Promise<void> {
    await this.withLifecycleLock(pluginId, async () => {
      const scope = captureDatabaseScope()
      await this.releaseExternalAccess(pluginId, options.purgeData)
      if (options.removePackage) await options.removePackage()
      else if (this.canInvokeNativeHost()) {
        // Nothing says which kind of package is on disk, and each command does
        // nothing when its own is absent. A VS Code extension keeps its state apart.
        for (const command of ["plugin_vscode_uninstall", "plugin_uninstall"])
          await this.invokeNativeHost(command, { pluginId, purgeData: options.purgeData })
      }
      await this.forgetUninstalledPlugin(pluginId, options.manifest, options.purgeData, scope)
    })
  }

  /** Sign-ins, grants, integration accounts and browser profiles the plugin owns or uses. */
  private async releaseExternalAccess(pluginId: string, purgeData: boolean): Promise<void> {
    const { getConnectionManager } = await import("@/lib/plugin/auth/connection-manager")
    await getConnectionManager().uninstallProviderConnections(pluginId)
    const { removePluginConnectionAccess, purgePluginExternalServices } =
      await import("@/lib/external-services/lifecycle")
    await removePluginConnectionAccess(pluginId, purgeData)
    await purgePluginExternalServices(pluginId)
  }

  /** What an uninstalled plugin leaves outside its package and runtime. Every step can run again. */
  private async forgetUninstalledPlugin(
    pluginId: string,
    manifest: Partial<PluginManifest> | undefined,
    purgeData: boolean,
    scope: ReturnType<typeof captureDatabaseScope>
  ): Promise<void> {
    // Remove plugin Dexie tables. Default: keep data (allows reinstall to resume).
    // `purgeData: true` comes from the uninstall dialog's "also delete its
    // data" choice (`uninstallPluginForHost`). Clearing data WITHOUT
    // uninstalling is `clearPluginTables` (the Data tab's "Delete data").
    await removePluginTables(
      () => {
        scope.assertActive()
        return getDb() as unknown as import("dexie").default
      },
      pluginId,
      purgeData ? "purge" : "keep"
    )

    // Purge the plugin's secrets (uninstall is terminal — unlike disable,
    // which keeps them for re-enable). Best-effort: never block uninstall.
    try {
      await clearPluginSecrets(pluginId)
    } catch (error) {
      loggers.manager.warn(
        `[plugin:${pluginId}] secret purge on uninstall failed (ignored):`,
        error
      )
    }
    // Secret config fields kept in the keychain go with it; the overrides
    // went with the row.
    await clearPluginConfigSecrets(pluginId, manifest)
    forgetPluginUserOverrides(pluginId)

    releaseAuthProviderOwnership(pluginId)
    this.freshInstallRollbacks.delete(pluginId)
    await this.revokePluginPermissions(pluginId, manifest?.permissions || [])
    getPermissionGuard().unregisterPlugin(pluginId)
    if (!manifest || manifest.type === "wasm") {
      await clearWasmCapabilityGrant(pluginId)
    }
    // Uninstall is terminal: a later install asks afresh.
    writeFrontendTrust(pluginId, false)
    await forgetPermissionDecisions(pluginId)
    getPluginConsentBroker().clearSessionGrantsForPlugin(pluginId)
    forgetPythonReadiness(pluginId)
  }

  private async invokeNativeHost<T = unknown>(
    command: string,
    args: Record<string, unknown> = {},
    /** Only for commands that accept an `execution` id. */
    signal?: AbortSignal
  ): Promise<T> {
    const send = (payload: Record<string, unknown>) =>
      this.config.nodeHostInvoker
        ? this.config.nodeHostInvoker<T>(command, payload)
        : invoke<T>(command, payload)
    const dispatch = () => invokeCancellable(send, args, signal)
    if (
      typeof args.pluginId === "string" &&
      [
        "plugin_python_call",
        "plugin_python_call_tool",
        "plugin_python_call_hook",
        "plugin_python_push_config",
        "plugin_python_eval",
        "plugin_python_import",
        "plugin_python_module_call",
        "plugin_python_module_getattr",
      ].includes(command)
    ) {
      const source = pluginExecutionContext(args.pluginId) ?? pluginDispatchContext(args.pluginId)
      const { runPersonalEgressOperation } = await import("@/lib/execution/personal-egress")
      return runPersonalEgressOperation(
        source,
        (operation) => {
          return withPluginExecutionContext(args.pluginId as string, operation, dispatch)
        },
        true
      )
    }
    return dispatch()
  }

  private requirePythonGeneration(pluginId: string): string {
    const generation = this.pythonRuntimeGenerations.get(pluginId)
    if (!generation) {
      throw new Error(`Python runtime generation is unavailable for ${pluginId}`)
    }
    return generation
  }

  private ingestPythonEvent(event: PythonPluginEvent): void {
    if (event.generation === "installation") {
      appendPythonEvent(event)
      return
    }
    const current = this.pythonRuntimeGenerations.get(event.pluginId)
    if (current) {
      if (event.generation === current) appendPythonEvent(event)
      return
    }
    if (!event.generation) return
    const pending = this.pendingPythonEvents.get(event.pluginId) ?? []
    pending.push(event)
    if (pending.length > 100) pending.splice(0, pending.length - 100)
    this.pendingPythonEvents.set(event.pluginId, pending)
  }

  private bindPythonGeneration(pluginId: string, generation: string): void {
    this.pythonRuntimeGenerations.set(pluginId, generation)
    bindPythonRuntimeGeneration(pluginId, generation)
    // The Dev Session filters by the lifecycle generation an activation proof
    // names; frames carry this runtime token. Bind them before the pending
    // frames below are published.
    const lifecycleGeneration = this.activationLeases.get(pluginId)?.generation
    if (lifecycleGeneration !== undefined) {
      bindPythonLogGeneration(pluginId, generation, lifecycleGeneration)
    }
    const pending = this.pendingPythonEvents.get(pluginId) ?? []
    this.pendingPythonEvents.delete(pluginId)
    for (const event of pending) {
      if (event.generation === generation) appendPythonEvent(event)
    }
  }

  private beginScheduleActivation(pluginId: string): void {
    const scope = captureDatabaseScope()
    this.activationSchedules.set(pluginId, {
      scope,
      plan: { databaseName: scope.databaseName, created: [], undo: [], suspended: [] },
    })
  }

  private async finishScheduleActivation(pluginId: string): Promise<void> {
    const activation = this.activationSchedules.get(pluginId)
    if (!activation) return
    activation.scope.assertActive()
    const { suspendedSchedules } = await this.getPluginLifecycleState(pluginId)
    activation.scope.assertActive()
    if (this.activationWithdrawn(pluginId)) return
    if (suspendedSchedules) {
      await this.updatePluginLifecycleState(pluginId, { suspendedSchedules: undefined })
      activation.scope.assertActive()
      if (this.activationWithdrawn(pluginId)) return
    }
    if (activation.plan.registrationId) {
      await MODULE_BRIDGE_CAPABILITIES.scheduler.commit(pluginId, activation.plan)
      activation.scope.assertActive()
    }
    activation.releaseWrite?.()
    this.activationSchedules.delete(pluginId)
  }

  private async rollbackWithdrawnSchedules(pluginId: string): Promise<void> {
    const activation = this.activationSchedules.get(pluginId)
    if (!activation?.releaseWrite) return
    try {
      if (this.activationWithdrawn(pluginId)) {
        await this.unregisterPluginContributions(pluginId, "rollback")
      }
    } finally {
      activation.releaseWrite()
    }
  }

  recordCreatedSchedule(pluginId: string, taskId: string): void {
    this.activationSchedules.get(pluginId)?.plan.created.push(taskId)
  }

  private async recordSuspendedSchedules(
    pluginId: string,
    paused: SuspendedSchedules
  ): Promise<void> {
    const previous = (await this.getPluginLifecycleState(pluginId)).suspendedSchedules
    const suspendedSchedules = Array.from(new Map([...(previous ?? []), ...paused]))
    await this.updatePluginLifecycleState(pluginId, { suspendedSchedules })
  }

  private trackScheduleCleanup(
    pluginId: string,
    target: ScheduleCleanup,
    scope = captureDatabaseScope()
  ): void {
    const releaseWrite = this.activationSchedules.get(pluginId)?.releaseWrite
    const cleanup = async () => {
      if (typeof target === "object" && !Array.isArray(target)) target = structuredClone(target)
      this.pendingScheduleCleanup.set(pluginId, target)
      scope.assertActive()
      const scheduler = MODULE_BRIDGE_CAPABILITIES.scheduler
      const onSuspend = (paused: SuspendedSchedules) =>
        this.recordSuspendedSchedules(pluginId, paused)
      if (target === "suspend") {
        await scheduler.unregister(pluginId, undefined, onSuspend)
      } else if (typeof target === "object" && !Array.isArray(target)) {
        await scheduler.unregister(pluginId, undefined, onSuspend, target)
      } else {
        await scheduler.unregister(pluginId, target === "all" ? undefined : new Set(target))
      }
      this.pendingScheduleCleanup.delete(pluginId)
    }
    this.getPluginDisposableScope(pluginId).track(
      () => cleanup().finally(releaseWrite),
      "scheduler.rows"
    )
  }

  getPluginDisposableScope(pluginId: string): PluginDisposableScope {
    const existing = this.disposableScopes.get(pluginId)
    if (existing) return existing
    const lease = this.activationLeases.get(pluginId)
    const scope = new PluginDisposableScope(pluginId, lease?.generation ?? 0, {
      realmId: this.config.serviceRealm?.realmId,
      pendingGraceMs: this.config.pendingRegistrationGraceMs,
    })
    this.disposableScopes.set(pluginId, scope)
    return scope
  }

  importLibraryModule<T extends Record<string, unknown>>(
    consumerId: string,
    providerId: string,
    moduleName: string,
    context: PluginContext,
    options?: LibraryAccessOptions
  ): Promise<T> {
    return this.libraryModules.importModule<T>(consumerId, providerId, moduleName, context, options)
  }

  tryImportLibraryModule<T extends Record<string, unknown>>(
    consumerId: string,
    providerId: string,
    moduleName: string,
    context: PluginContext,
    options?: LibraryAccessOptions
  ): Promise<T | undefined> {
    return this.libraryModules.tryImportModule<T>(
      consumerId,
      providerId,
      moduleName,
      context,
      options
    )
  }

  isPluginLedgerV2Enabled(): boolean {
    return this.config.lifecycleFeatures?.ledgerV2 !== false
  }

  private serviceProviderMetadata(
    pluginId: string | undefined,
    serviceId: string
  ):
    | import("@cognia/plugin-contract/types/plugin/plugin").PluginServiceProviderMetadata
    | undefined {
    const plugins = usePluginStore.getState().plugins
    const manifest = pluginId ? plugins[pluginId]?.manifest : undefined
    const range = manifest && declaredServiceRange(manifest, serviceId)
    const provider = this.serviceRegistry.getProvider(serviceId, this.config.serviceRealm, range)
    if (!provider) return undefined
    const library = plugins[provider.providerPluginId]?.manifest.library
    return {
      pluginId: provider.providerPluginId,
      version: provider.version,
      generation: provider.generation,
      ...(provider.hostProviderId ? { hostProviderId: provider.hostProviderId } : {}),
      rpcMethods: Object.keys(library?.rpc ?? {}),
      moduleNames: Object.keys(library?.modules ?? {}),
    }
  }

  createPluginServicesAPI(
    pluginId?: string,
    getContext?: () => PluginContext | undefined
  ): import("@cognia/plugin-contract/types/plugin/index").PluginServicesAPI {
    const root = pluginId ? this.getPluginDisposableScope(pluginId) : undefined
    const serviceAccess = {
      serviceRegistry: this.serviceRegistry,
      serviceRealm: this.config.serviceRealm,
    }
    const requireCaller = (): string => {
      if (!pluginId) {
        throw new Error("Service invocation requires an activated plugin context")
      }
      if (root?.signal.aborted || this.disposableScopes.get(pluginId) !== root) {
        throw new PluginLibraryError("disposed", "Calling plugin activation has ended")
      }
      return pluginId
    }
    const mergeSignal = (
      options?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
    ): import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions => {
      const scopeSignal = root?.signal
      const signals = [scopeSignal, options?.signal].filter((sig): sig is AbortSignal =>
        Boolean(sig)
      )
      return {
        ...options,
        ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
      }
    }
    const requireServiceIpcPermission = (callerId: string, op: string): void => {
      if (!pluginHasApiPermission(callerId, "ipc:call")) {
        throw new Error(
          `services.${op} requires the "ipc:call" permission — declare it in the plugin manifest.`
        )
      }
    }
    const callService = async <T>(
      serviceId: string,
      method: string,
      args: unknown[] = [],
      options?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
    ): Promise<T> => {
      const callerId = requireCaller()
      requireServiceIpcPermission(callerId, "call")
      const resolved = resolveLibraryServiceProvider(callerId, serviceId, serviceAccess)!
      return getPluginIPC().call<T>(
        callerId,
        resolved.providerId,
        method,
        args,
        mergeSignal(options),
        {
          serviceId,
          ...serviceAccess,
        }
      )
    }
    const getProvider = (serviceId: string) => {
      if (pluginId) requireCaller()
      return this.serviceProviderMetadata(pluginId, serviceId)
    }
    return {
      isAvailable: (serviceId) => Boolean(getProvider(serviceId)),
      getProvider,
      describeExposedMethods: (serviceId) => {
        const callerId = requireCaller()
        requireServiceIpcPermission(callerId, "describeExposedMethods")
        const resolved = resolveLibraryServiceProvider(callerId, serviceId, {
          ...serviceAccess,
          allowMissing: true,
        })
        if (!resolved) return []
        return getPluginIPC().describeExposedMethods(resolved.providerId, callerId, {
          serviceId,
          ...serviceAccess,
        })
      },
      onOptionalServiceChange: (serviceId, listener) => {
        if (!pluginId || !root) {
          throw new Error("Optional service subscriptions require an activated plugin context")
        }
        requireCaller()
        const plugin = usePluginStore.getState().plugins[pluginId]
        if (!plugin?.manifest.optionalServices?.[serviceId]) {
          throw new Error(`Plugin ${pluginId} does not declare optional service ${serviceId}`)
        }
        const lease = this.activationLeases.get(pluginId)
        if (!lease || !this.lifecycleCoordinator.isCurrent(lease)) {
          throw new Error(`Plugin ${pluginId} has no active lifecycle generation`)
        }
        const subscription: OptionalServiceSubscription = {
          pluginId,
          serviceId,
          generation: lease.generation,
          listener,
          closed: false,
          refreshQueue: Promise.resolve(),
        }
        const byService = this.optionalServiceSubscriptions.get(pluginId) ?? new Map()
        const subscriptions = byService.get(serviceId) ?? new Set()
        subscriptions.add(subscription)
        byService.set(serviceId, subscriptions)
        this.optionalServiceSubscriptions.set(pluginId, byService)
        void this.refreshOptionalServiceSubscription(subscription)
        return root.track(async () => {
          subscription.closed = true
          subscriptions.delete(subscription)
          if (subscriptions.size === 0) byService.delete(serviceId)
          if (byService.size === 0) this.optionalServiceSubscriptions.delete(pluginId)
          await subscription.refreshQueue
          await subscription.child?.dispose()
        }, `ctx.services.onOptionalServiceChange:${serviceId}`)
      },
      call: callService,
      tryCall: async <T>(
        serviceId: string,
        method: string,
        args: unknown[] = [],
        options?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
      ) => {
        const callerId = requireCaller()
        requireServiceIpcPermission(callerId, "tryCall")
        const resolved = resolveLibraryServiceProvider(callerId, serviceId, {
          ...serviceAccess,
          allowMissing: true,
        })
        if (!resolved) return { available: false as const }
        try {
          const value = await getPluginIPC().call<T>(
            callerId,
            resolved.providerId,
            method,
            args,
            mergeSignal(options),
            { serviceId, ...serviceAccess }
          )
          return { available: true as const, value }
        } catch (error) {
          if (error instanceof PluginLibraryError && error.code === "unavailable") {
            return { available: false as const }
          }
          throw error
        }
      },
      callStream: <T>(
        serviceId: string,
        method: string,
        args: unknown[] = [],
        options?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
      ) => {
        const callerId = requireCaller()
        requireServiceIpcPermission(callerId, "callStream")
        const resolved = resolveLibraryServiceProvider(callerId, serviceId, serviceAccess)!
        return getPluginIPC().callStream<T>(
          callerId,
          resolved.providerId,
          method,
          args,
          mergeSignal(options),
          { serviceId, ...serviceAccess }
        )
      },
      importModule: async <T extends Record<string, unknown>>(
        serviceId: string,
        moduleName: string
      ) => {
        const callerId = requireCaller()
        const ctx = getContext?.() ?? this.contexts.get(callerId)
        if (!ctx) {
          throw new PluginLibraryError("unavailable", "Calling plugin context is unavailable")
        }
        const resolved = resolveLibraryServiceProvider(callerId, serviceId, serviceAccess)!
        return this.libraryModules.importModule<T>(callerId, resolved.providerId, moduleName, ctx, {
          serviceId,
          ...serviceAccess,
        })
      },
      tryImportModule: async <T extends Record<string, unknown>>(
        serviceId: string,
        moduleName: string
      ) => {
        const callerId = requireCaller()
        const ctx = getContext?.() ?? this.contexts.get(callerId)
        if (!ctx) return undefined
        const resolved = resolveLibraryServiceProvider(callerId, serviceId, {
          ...serviceAccess,
          allowMissing: true,
        })
        if (!resolved) return undefined
        return this.libraryModules.tryImportModule<T>(
          callerId,
          resolved.providerId,
          moduleName,
          ctx,
          { serviceId, ...serviceAccess }
        )
      },
      createClient: <
        TMethods extends Record<string, (...args: never[]) => unknown> = Record<
          string,
          (...args: unknown[]) => unknown
        >,
      >(
        serviceId: string,
        options?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
      ) =>
        new Proxy(
          {} as import("@cognia/plugin-contract/types/plugin/plugin-library").PluginLibraryClient<TMethods>,
          {
            get: (_target, prop) => {
              if (typeof prop !== "string" || prop === "then") return undefined
              return (...args: unknown[]) => callService(serviceId, prop, args, options)
            },
          }
        ),
    }
  }

  getPluginServiceSnapshot(): PluginServiceRecord[] {
    return this.serviceRegistry.snapshot()
  }

  subscribePluginServices(
    listener: (snapshot: readonly PluginServiceRecord[]) => void
  ): () => void {
    return this.serviceRegistry.subscribe(listener)
  }

  private runtimeServicesEnabled(): boolean {
    return this.config.lifecycleFeatures?.runtimeServices === true
  }

  private scopedRealmsEnabled(): boolean {
    return this.config.lifecycleFeatures?.scopedRealms === true
  }

  private evaluatePluginServices(plugin: Plugin): PluginServiceEvaluation {
    return this.serviceRegistry.evaluate(
      plugin.manifest.requiresServices,
      plugin.manifest.optionalServices,
      this.config.serviceRealm
    )
  }

  private requiredServiceCycle(pluginId: string): string[] | undefined {
    const manifests = Object.values(usePluginStore.getState().plugins).map((plugin) => ({
      id: plugin.manifest.id,
      dependencies: plugin.manifest.dependencies,
      providesServices: plugin.manifest.providesServices,
      requiresServices: plugin.manifest.requiresServices,
      optionalServices: plugin.manifest.optionalServices,
    }))
    return findCrossGraphCycles(manifests, (id, range) =>
      this.serviceRegistry.hostSatisfiesService(id, range)
    ).find((cycle) => cycle.includes(pluginId))
  }

  private async commitPluginActivation(
    plugin: Plugin,
    operation: "enable" | "resume"
  ): Promise<boolean> {
    const { id } = plugin.manifest
    if (this.activationWithdrawn(id)) return false
    if (this.runtimeServicesEnabled()) {
      await this.publishPluginServices(plugin)
      if (this.activationWithdrawn(id)) return false
    }

    if (operation === "enable") advancePluginActivationProgress(id, "commit")
    await this.finishScheduleActivation(id)
    if (this.activationWithdrawn(id)) return false
    usePluginStore.getState().setPluginStatus?.(id, "enabled")
    return true
  }

  private async publishPluginServices(plugin: Plugin): Promise<void> {
    if (!Object.keys(plugin.manifest.providesServices ?? {}).length) return
    const generation = this.activationLeases.get(plugin.manifest.id)?.generation
    if (generation === undefined) return
    this.assertProvidedServiceContributionsCommitted(plugin)
    this.serviceRegistry.publishProvider(plugin.manifest.id, generation)
    this.publishLifecycleSnapshot(
      plugin.manifest.id,
      await this.lifecycleState.read(plugin.manifest.id)
    )
  }

  private requiredPluginClosure(ids: string[]): Set<string> {
    const plugins = usePluginStore.getState().plugins
    const required = new Set(ids)
    for (const id of required) {
      for (const dependency of Object.keys(plugins[id]?.manifest.dependencies ?? {}))
        required.add(dependency)
    }
    return required
  }

  // Run only after the provider commits and releases its lifecycle lock. A
  // consumer owns its own activation failure, never the provider's rollback.
  private async resumeWaitingServiceConsumers(
    provider?: Plugin,
    options: PluginGraphOperationOptions = {}
  ): Promise<void> {
    const provided = provider?.manifest.providesServices ?? {}
    for (const id of [...this.waitingPlugins]) {
      const plugin = usePluginStore.getState().plugins[id]
      if (!plugin || id === provider?.manifest.id) continue
      // A provider can be enabling on behalf of a waiter's ancestor.
      // Joining that ancestor here would wait back on this notification.
      // Its own commit will recheck the same transitive closure.
      const required = this.requiredPluginClosure([id])
      if ([...required].some((dependency) => this.enableInFlight.has(dependency))) continue
      if (
        provider &&
        !required.has(provider.manifest.id) &&
        !Object.keys(plugin.manifest.requiresServices ?? {}).some((key) =>
          Object.hasOwn(provided, key)
        )
      )
        continue
      try {
        const lifecycle = await this.lifecycleState.read(id)
        if (lifecycle.actual !== "waiting" || lifecycle.intent === "disabled") continue
        const evaluation = this.evaluatePluginServices(plugin)
        if (evaluation.required.length > 0) {
          // A drain parks consumers without a reason. If a provider is gone
          // or incompatible, record the remaining unsatisfied services.
          const reason = JSON.stringify(evaluation.required).slice(0, 512)
          if (lifecycle.lastError !== reason)
            await this.withLifecycleLock(id, async () => {
              const current = await this.getPluginLifecycleState(id)
              if (current.actual === "waiting" && current.intent !== "disabled")
                await this.setActualState(id, "waiting", { lastError: reason })
            })
          continue
        }
        if (this.waitingForLoad.has(id)) await this.loadPlugin(id)
        else await this.enablePlugin(id, "service-available", options)
      } catch (error) {
        loggers.manager.error(`[plugin:${id}] failed to resume waiting consumer`, error)
      }
    }
  }

  private async parkServiceConsumer(pluginId: string): Promise<void> {
    await this.withLifecycleLock(pluginId, async () => {
      const lifecycle = await this.getPluginLifecycleState(pluginId)
      if (lifecycle.actual === "dirty") throw new PluginDirtyRuntimeError(pluginId)
      if (lifecycle.intent === "disabled") return
      const status = usePluginStore.getState().plugins[pluginId]?.status
      if (status !== "enabled" && status !== "loaded") return
      if (status === "loaded") await this.unloadPluginInner(pluginId, { temporary: true })
      else await this.disablePluginInner(pluginId, "service-draining", { temporary: true })
      const stopped = await this.getPluginLifecycleState(pluginId)
      if (stopped.actual === "dirty") throw new PluginDirtyRuntimeError(pluginId)
      await this.setActualState(pluginId, "waiting", { lastError: undefined })
      if (status === "loaded") this.waitingForLoad.add(pluginId)
    })
  }

  private async quiesceServiceConsumers(providerPluginId: string): Promise<void> {
    const store = usePluginStore.getState()
    const manifests = Object.values(store.plugins).map((plugin) => plugin.manifest)
    const consumerIds = this.serviceRegistry.consumersOf(providerPluginId, manifests)
    const optionalConsumerIds = this.serviceRegistry
      .optionalConsumersOf(providerPluginId, manifests)
      .filter((pluginId) => !consumerIds.includes(pluginId))
    this.pendingOptionalServiceConsumers.set(providerPluginId, optionalConsumerIds)
    this.serviceRegistry.markProviderDraining(
      providerPluginId,
      this.activationLeases.get(providerPluginId)?.generation
    )
    try {
      for (const consumerId of consumerIds) {
        if (this.evaluatePluginServices(store.plugins[consumerId]).required.length === 0) continue
        await this.parkServiceConsumer(consumerId)
      }
    } catch (error) {
      this.pendingOptionalServiceConsumers.delete(providerPluginId)
      const generation = this.activationLeases.get(providerPluginId)?.generation
      if (generation !== undefined) {
        this.serviceRegistry.publishProvider(providerPluginId, generation)
        await this.resumeWaitingServiceConsumers(store.plugins[providerPluginId])
      }
      throw error
    }
  }

  private async flushOptionalServiceConsumers(providerPluginId: string): Promise<void> {
    const consumerIds = this.pendingOptionalServiceConsumers.get(providerPluginId) ?? []
    this.pendingOptionalServiceConsumers.delete(providerPluginId)
    if (this.scopedRealmsEnabled()) {
      await this.refreshScopedOptionalServiceConsumers(providerPluginId, consumerIds)
      return
    }
    for (const consumerId of consumerIds) {
      const lifecycle = await this.getPluginLifecycleState(consumerId)
      if (lifecycle.intent === "disabled" || lifecycle.actual !== "active") continue
      await this.withLifecycleLock(consumerId, () =>
        this.keepPersistentProcesses(consumerId, async () => {
          await this.disablePluginInner(consumerId, "optional-service-draining", {
            temporary: true,
          })
          await this.enablePluginInner(consumerId, "optional-service-changed")
        })
      )
      await this.notifyServiceConsumers(consumerId)
      await this.flushOptionalServiceConsumers(consumerId)
    }
  }

  private async refreshOptionalServiceConsumers(providerPluginId: string): Promise<void> {
    if (this.optionalServiceRefreshes.has(providerPluginId)) return
    this.optionalServiceRefreshes.add(providerPluginId)
    try {
      const store = usePluginStore.getState()
      const manifests = Object.values(store.plugins).map((plugin) => plugin.manifest)
      const consumerIds = this.serviceRegistry.optionalConsumersOf(providerPluginId, manifests)
      if (this.scopedRealmsEnabled()) {
        await this.refreshScopedOptionalServiceConsumers(providerPluginId, consumerIds)
        return
      }
      for (const consumerId of consumerIds) {
        if (consumerId === providerPluginId) continue
        const lifecycle = await this.getPluginLifecycleState(consumerId)
        if (lifecycle.intent === "disabled" || lifecycle.actual !== "active") continue
        await this.withLifecycleLock(consumerId, () =>
          this.keepPersistentProcesses(consumerId, async () => {
            await this.disablePluginInner(consumerId, "optional-service-available", {
              temporary: true,
            })
            await this.enablePluginInner(consumerId, "optional-service-changed")
          })
        )
        await this.notifyServiceConsumers(consumerId)
      }
    } finally {
      this.optionalServiceRefreshes.delete(providerPluginId)
    }
  }

  private async refreshScopedOptionalServiceConsumers(
    providerPluginId: string | undefined,
    consumerIds: readonly string[]
  ): Promise<void> {
    const providedServices = providerPluginId
      ? usePluginStore.getState().plugins[providerPluginId]?.manifest.providesServices
      : undefined
    for (const consumerId of consumerIds) {
      const subscriptions = this.optionalServiceSubscriptions.get(consumerId)
      if (!subscriptions) continue
      for (const [serviceId, listeners] of subscriptions) {
        if (providedServices && !Object.hasOwn(providedServices, serviceId)) continue
        for (const subscription of [...listeners]) {
          await this.refreshOptionalServiceSubscription(subscription)
        }
      }
    }
  }

  private async refreshOptionalServiceSubscription(
    subscription: OptionalServiceSubscription
  ): Promise<void> {
    const refresh = subscription.refreshQueue.then(() =>
      this.refreshOptionalServiceSubscriptionInner(subscription)
    )
    subscription.refreshQueue = refresh.catch(() => undefined)
    await refresh
  }

  private async refreshOptionalServiceSubscriptionInner(
    subscription: OptionalServiceSubscription
  ): Promise<void> {
    const lease = this.activationLeases.get(subscription.pluginId)
    if (
      !lease ||
      subscription.closed ||
      lease.generation !== subscription.generation ||
      !this.lifecycleCoordinator.isCurrent(lease)
    ) {
      return
    }
    const provider = this.serviceProviderMetadata(subscription.pluginId, subscription.serviceId)
    if (subscription.child) {
      if (
        subscription.providerId === provider?.pluginId &&
        subscription.providerGeneration === provider?.generation
      )
        return
      await subscription.child.dispose()
      if (subscription.child.hasUnresolvedResources()) {
        await this.setActualState(subscription.pluginId, "dirty", {
          dirty: this.buildDirtyDiagnostic(
            subscription.pluginId,
            `Optional service scope ${subscription.serviceId} cleanup was not confirmed`
          ),
        })
        return
      }
    }
    const root = this.disposableScopes.get(subscription.pluginId)
    if (!root || root.signal.aborted || subscription.closed) return
    const child = root.createChildScope(
      `optional:${subscription.serviceId}:${++this.optionalScopeSequence}`
    )
    subscription.child = child
    subscription.providerId = provider?.pluginId
    subscription.providerGeneration = provider?.generation
    const lifecycle: PluginChildLifecycleAPI = {
      token: child.token,
      signal: child.signal,
      onDispose: (dispose, label) => {
        child.track(dispose, label ?? `ctx.services.optional:${subscription.serviceId}:onDispose`)
      },
    }
    // Listener setup may run until its child is aborted. Let the child own
    // the pending registration so replacement and unsubscribe can signal it.
    void child
      .trackAsyncRegistration(
        Promise.resolve().then(() =>
          subscription.listener({ serviceId: subscription.serviceId, provider, lifecycle })
        ),
        `ctx.services.optional:${subscription.serviceId}:listener-pending`,
        (dispose) => {
          if (typeof dispose === "function") {
            child.track(dispose, `ctx.services.optional:${subscription.serviceId}:listener`)
          }
          return dispose
        }
      )
      .catch(async (error) => {
        recordSilentFailure(
          subscription.pluginId,
          {
            site: "manager.optionalServiceChange",
            message: `Optional service listener failed for ${subscription.serviceId}.`,
            expected: false,
          },
          error
        )
        await child.dispose()
      })
  }

  private ensureActivationLease(pluginId: string): PluginActivationLease {
    const current = this.activationLeases.get(pluginId)
    if (current && this.lifecycleCoordinator.isCurrent(current)) return current
    const lease = this.lifecycleCoordinator.acquire(this.managerId, pluginId)
    this.activationLeases.set(pluginId, lease)
    return lease
  }

  private releaseActivationLease(pluginId: string): void {
    const lease = this.activationLeases.get(pluginId)
    if (!lease) return
    this.lifecycleCoordinator.release(lease)
    this.activationLeases.delete(pluginId)
  }

  private ownsCurrentGeneration(pluginId: string): boolean {
    const lease = this.activationLeases.get(pluginId)
    return !lease || this.lifecycleCoordinator.isCurrent(lease)
  }

  async getPluginLifecycleState(
    pluginId: string,
    options: { ignorePendingUpdateRestore?: boolean } = {}
  ): Promise<PluginLifecycleRecord> {
    let lifecycle = await this.lifecycleState.read(pluginId)
    if (
      lifecycle.restartRequired &&
      lifecycle.restartRequired.hostEpoch !== PLUGIN_HOST_EPOCH &&
      !isMirroredPluginClient()
    ) {
      // The restart it asked for has happened. A mirror only shows its Host's record.
      lifecycle = await this.updatePluginLifecycleState(pluginId, { restartRequired: undefined })
    }
    const pending = options.ignorePendingUpdateRestore
      ? undefined
      : getPluginBackupManager().getPendingUpdateRestore(pluginId)
    if (!pending) return lifecycle
    const label = `update-host-state-restore:${pending.id}`
    if (lifecycle.actual === "dirty" && lifecycle.dirty?.labels?.includes(label)) return lifecycle
    const message = `Pending host-state restore from backup ${pending.id}; use Retry Cleanup to complete recovery`
    return this.setActualState(pluginId, "dirty", {
      lastError: message,
      dirty: {
        runtime: "frontend",
        reason: "unconfirmed",
        at: Date.now(),
        hostEpoch: PLUGIN_HOST_EPOCH,
        ...lifecycle.dirty,
        message: lifecycle.dirty ? `${message}; ${lifecycle.dirty.message}` : message,
        labels: [...(lifecycle.dirty?.labels ?? []), label],
      },
    })
  }

  /**
   * Record that the plugin's package was replaced but its runtime could not
   * come back, or (without a message) that it did. The management views read
   * it from the lifecycle record and the CLI from the Host's status ledger.
   */
  async setRestartRequired(pluginId: string, message?: string): Promise<void> {
    if (message === undefined) {
      if ((await this.lifecycleState.read(pluginId)).restartRequired)
        await this.updatePluginLifecycleState(pluginId, { restartRequired: undefined })
      return
    }
    // A package that never registered has no lifecycle record, only the ledger entry.
    if (!usePluginStore.getState().plugins[pluginId]) {
      if (this.canInvokeNativeHost())
        await this.writeBackendStatus(pluginId, RESTART_REQUIRED_STATUS)
      return
    }
    await this.updatePluginLifecycleState(pluginId, {
      restartRequired: { at: Date.now(), message, hostEpoch: PLUGIN_HOST_EPOCH },
    })
  }

  async getPluginLifecycleSnapshot(
    pluginId: string
  ): Promise<PluginLifecycleCoordinatorSnapshot | undefined> {
    const lifecycle = await this.getPluginLifecycleState(pluginId)
    this.publishLifecycleSnapshot(pluginId, lifecycle)
    return this.lifecycleCoordinator.getSnapshot(pluginId)
  }

  subscribePluginLifecycleSnapshots(
    listener: (snapshot: readonly PluginLifecycleCoordinatorSnapshot[]) => void
  ): () => void {
    return this.lifecycleCoordinator.subscribe(listener)
  }

  getPluginLifecycleSnapshots(): PluginLifecycleCoordinatorSnapshot[] {
    return this.lifecycleCoordinator.snapshot()
  }

  reservePluginRuntimeGraph(pluginId: string): PluginGraphReservation {
    return this.lifecycleCoordinator.reserveProviderDrain(this.managerId, pluginId)
  }

  releasePluginRuntimeGraph(reservation: PluginGraphReservation): boolean {
    return this.lifecycleCoordinator.releaseProviderDrain(reservation)
  }

  /**
   * Serialize the caller's stopped-runtime check and package I/O with activation.
   * The operation must not call lifecycle-locked manager methods, including
   * installers that drain service consumers: those can re-enter this queue.
   */
  withPluginPackageMutation<T>(pluginId: string, operation: () => Promise<T>): Promise<T> {
    return this.withLifecycleLock(pluginId, async () => {
      const current = this.lifecycleCoordinator.get(pluginId)
      if (current && current.managerId !== this.managerId) {
        throw new PluginActivationConflictError(pluginId, current.managerId)
      }
      // The queue fences this manager; a temporary host-global lease fences
      // another manager from starting code while the package I/O is pending.
      const mutationLease = current
        ? undefined
        : this.lifecycleCoordinator.acquire(this.managerId, pluginId)
      try {
        return await operation()
      } finally {
        if (mutationLease) this.lifecycleCoordinator.release(mutationLease)
      }
    })
  }

  async reloadPlugin(pluginId: string, reason = "hot-reload"): Promise<void> {
    const previous = this.reloadQueue.get(pluginId) ?? Promise.resolve()
    const run = previous.then(() => this.runPluginReload(pluginId, reason))
    // The queue only orders reloads; one failing must not fail the next.
    const tail = run.catch(() => undefined)
    this.reloadQueue.set(pluginId, tail)
    try {
      await run
    } finally {
      if (this.reloadQueue.get(pluginId) === tail) this.reloadQueue.delete(pluginId)
    }
  }

  private async runPluginReload(pluginId: string, reason: string): Promise<void> {
    const reservation = this.reservePluginRuntimeGraph(pluginId)
    try {
      const lifecycle = await this.lifecycleState.read(pluginId)
      if (lifecycle.actual === "dirty") {
        throw new Error(`Plugin ${pluginId} has unresolved runtime resources`)
      }
      const plugin = usePluginStore.getState().plugins[pluginId]
      if (!plugin) throw new Error(`Plugin not found: ${pluginId}`)
      const shouldReactivate = plugin.status === "enabled" || plugin.status === "suspended"
      await this.keepPersistentProcesses(pluginId, async () => {
        if (shouldReactivate) {
          await this.disablePlugin(pluginId, `${reason}-quiesce`, { temporary: true })
        }
        await this.unloadPlugin(pluginId, { temporary: true })
        if (shouldReactivate && (await this.lifecycleState.read(pluginId)).intent !== "disabled") {
          await this.enablePlugin(pluginId, reason)
        }
      })
    } finally {
      this.releasePluginRuntimeGraph(reservation)
    }
  }

  private publishLifecycleSnapshot(pluginId: string, lifecycle: PluginLifecycleRecord): void {
    const plugin = usePluginStore.getState().plugins[pluginId]
    const manifest = plugin?.manifest
    if (manifest) {
      const previous = this.activationIntents.get(pluginId)
      this.activationIntents.set(pluginId, lifecycle.intent)
      if (previous !== lifecycle.intent || manifest.commands?.length) this.slashCatalog?.changed()
    } else if (this.activationIntents.delete(pluginId)) {
      this.slashCatalog?.changed()
    }
    const lease = this.activationLeases.get(pluginId)
    const generation = lifecycle.generation ?? lease?.generation ?? 0
    const scope = this.disposableScopes.get(pluginId)
    const providedRecords = this.serviceRegistry
      .snapshot()
      .filter(
        (record) =>
          record.providerPluginId === pluginId &&
          (generation === 0 || record.generation === generation)
      )
    const requiredServices = Object.keys(manifest?.requiresServices ?? {})
    const currentProviders = requiredServices.flatMap((serviceId) => {
      const provider = this.serviceRegistry.getProvider(
        serviceId,
        this.config.serviceRealm,
        manifest?.requiresServices?.[serviceId]
      )
      return provider ? [`${serviceId}:${provider.providerPluginId}@${provider.generation}`] : []
    })
    this.lifecycleCoordinator.updateSnapshot({
      managerId: this.managerId,
      pluginId,
      generation,
      intent: lifecycle.intent,
      actual: lifecycle.actual,
      stateSince: lifecycle.updatedAt,
      requiredServices,
      providedServices: providedRecords.map(
        (record) => `${record.serviceId}@${record.version}:${record.status}`
      ),
      currentProviders,
      effects: scope?.getDiagnostics() ?? { active: 0, pending: 0, failed: 0, labels: [] },
      ...(lifecycle.dirty ? { dirty: lifecycle.dirty } : {}),
      ...(lifecycle.lastError ? { lastError: lifecycle.lastError } : {}),
      ...(lifecycle.actual === "activating" ||
      lifecycle.actual === "stopping" ||
      lifecycle.actual === "waiting"
        ? { pendingTransition: lifecycle.actual }
        : {}),
      ...(manifest?.version ? { packageRevision: manifest.version } : {}),
      ...(plugin?.source ? { source: plugin.source } : {}),
      configRevision: lifecycle.revision,
    })
  }

  private async updatePluginLifecycleState(
    pluginId: string,
    patch: PluginLifecyclePatch,
    expectedRevision?: number
  ): Promise<PluginLifecycleRecord> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.lifecycleState.read(pluginId)
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw new PluginLifecycleRevisionError(pluginId)
      }
      const settled =
        current.restartRequired && (patch.actual === "active" || patch.intent === "disabled")
      try {
        const updated = await this.lifecycleState.write(
          pluginId,
          current.revision,
          settled ? { ...patch, restartRequired: undefined } : patch
        )
        if (Boolean(current.restartRequired) !== Boolean(updated.restartRequired))
          await this.syncBackendStatus(
            pluginId,
            ledgerStatusOf(usePluginStore.getState().plugins[pluginId]?.status)
          )
        if (updated.actual === "waiting") this.waitingPlugins.add(pluginId)
        else {
          this.waitingPlugins.delete(pluginId)
          this.waitingForLoad.delete(pluginId)
        }
        this.publishLifecycleSnapshot(pluginId, updated)
        return updated
      } catch (error) {
        if (
          expectedRevision !== undefined ||
          !(error instanceof PluginLifecycleRevisionError) ||
          attempt === 2
        )
          throw error
      }
    }
    throw new PluginLifecycleRevisionError(pluginId)
  }

  private async setActualState(
    pluginId: string,
    actual: PluginActualState,
    patch: Omit<PluginLifecyclePatch, "actual"> = {}
  ): Promise<PluginLifecycleRecord> {
    return this.updatePluginLifecycleState(pluginId, { ...patch, actual })
  }

  private buildDirtyDiagnostic(pluginId: string, fallbackMessage: string): PluginDirtyDiagnostic {
    const loaderDirty = this.loader.getDirtyTeardown(pluginId)
    const runtimeFailure = this.runtimeCleanupFailures.get(pluginId)
    const labels = this.disposableScopes.get(pluginId)?.getUnresolvedLabels()
    const ownsNativeHandle = labels?.some((label) =>
      /^(ctx\.)?(webview|window|worker)(\.|$)/.test(label)
    )
    const manifestType =
      loaderDirty?.manifestType ?? usePluginStore.getState().plugins[pluginId]?.manifest.type
    const runtime: PluginDirtyDiagnostic["runtime"] =
      runtimeFailure?.runtime ??
      (ownsNativeHandle
        ? "native"
        : manifestType === "vscode-extension"
          ? "vscode"
          : manifestType === "python" || manifestType === "hybrid"
            ? "python"
            : manifestType === "wasm"
              ? "wasm"
              : "frontend")
    const runtimeGeneration =
      loaderDirty?.runtimeGeneration ??
      runtimeFailure?.runtimeGeneration ??
      this.pythonRuntimeGenerations.get(pluginId)
    return {
      runtime,
      reason: loaderDirty?.reason ?? (runtimeFailure ? "error" : "unconfirmed"),
      at: Date.now(),
      message: String(loaderDirty?.message ?? runtimeFailure?.error ?? fallbackMessage).slice(
        0,
        512
      ),
      hostEpoch: PLUGIN_HOST_EPOCH,
      ...(runtimeGeneration ? { runtimeGeneration } : {}),
      labels,
      scheduleCleanup: this.pendingScheduleCleanup.get(pluginId),
    }
  }

  private assertProvidedServiceContributionsCommitted(plugin: Plugin): void {
    if (!("workspace.backend" in (plugin.manifest.providesServices ?? {}))) return
    const expected = (plugin.manifest.workspaceBackends ?? []).map(
      (backend) => `${plugin.manifest.id}:${backend.id}`
    )
    if (expected.length === 0) {
      throw new Error(
        `Service workspace.backend requires a workspaceBackends contribution for ${plugin.manifest.id}`
      )
    }
    const registered = new Set(createWorkspaceAPI(plugin.manifest.id).listRegistered())
    const missing = expected.filter((backendId) => !registered.has(backendId))
    if (missing.length > 0) {
      throw new Error(
        `Service workspace.backend contribution commit failed for ${plugin.manifest.id}: ${missing.join(", ")}`
      )
    }
  }

  private runtimeKindForPlugin(plugin: Plugin): PluginDirtyDiagnostic["runtime"] {
    if (plugin.manifest.type === "vscode-extension") return "vscode"
    if (plugin.manifest.type === "python" || plugin.manifest.type === "hybrid") return "python"
    if (plugin.manifest.type === "wasm") return "wasm"
    if (
      plugin.manifest.engines?.node ||
      plugin.manifest.runtimeCompatibility?.tauri?.entrypoint === "node"
    ) {
      return "node"
    }
    return "frontend"
  }

  /**
   * Record how a stopped runtime ended. Teardown that left anything
   * unconfirmed (a failed disposer, a dirty loader, a runtime that did not
   * stop, a Python generation still bound) keeps the activation lease and
   * marks the plugin dirty, so nothing new starts beside it; a clean stop is
   * inactive and gives the lease back.
   */
  /**
   * Drop every reference to a stopped plugin's hooks: the dispatch registry
   * and the copy the runtime store keeps for display. A stale store copy is
   * a callable closure over a torn-down plugin.
   */
  private unregisterPluginHooks(pluginId: string): void {
    this.hooksManager.unregisterHooks(pluginId)
    usePluginStore.getState().unregisterPluginHooks?.(pluginId)
  }

  private async settleStoppedRuntime(pluginId: string, fallbackMessage: string): Promise<void> {
    if (this.hasUnresolvedActivationResources(pluginId)) {
      await this.setActualState(pluginId, "dirty", {
        dirty: this.buildDirtyDiagnostic(pluginId, fallbackMessage),
      })
      return
    }
    await this.setActualState(pluginId, "inactive", {
      dirty: undefined,
      lastError: undefined,
    })
    this.releaseActivationLease(pluginId)
  }

  hasUnresolvedActivationResources(pluginId: string): boolean {
    return Boolean(
      this.disposableScopes.get(pluginId)?.hasUnresolvedResources() ||
      this.loader.getDirtyTeardown(pluginId) ||
      this.runtimeCleanupFailures.has(pluginId) ||
      this.pythonRuntimeGenerations.has(pluginId)
    )
  }

  hasActiveActivationLease(pluginId: string): boolean {
    return this.activationLeases.has(pluginId)
  }

  private async confirmIsolatedRuntimeAbsent(
    pluginId: string,
    dirty: PluginDirtyDiagnostic
  ): Promise<boolean> {
    const generation = dirty.runtimeGeneration
    if (!generation) return false
    if (dirty.runtime === "node") {
      const running = await this.invokeNativeHost<boolean>("plugin_js_status", {
        pluginId,
        generation,
      })
      if (running) {
        await this.invokeNativeHost("plugin_stop_js", { pluginId, generation })
      }
      return !(await this.invokeNativeHost<boolean>("plugin_js_status", {
        pluginId,
        generation,
      }))
    }
    if (dirty.runtime === "python") {
      const info = await this.invokeNativeHost<unknown>("plugin_python_get_info", {
        pluginId,
        generation,
      })
      if (info !== null && info !== undefined) {
        await this.invokeNativeHost("plugin_python_unload", { pluginId, generation })
      }
      if (this.pythonRuntimeGenerations.get(pluginId) === generation) {
        this.pythonRuntimeGenerations.delete(pluginId)
        unbindPythonRuntimeGeneration(pluginId, generation)
        this.pendingPythonEvents.delete(pluginId)
      }
      return true
    }
    if (dirty.runtime === "wasm") {
      await this.invokeNativeHost("plugin_wasm_unload", { pluginId, generation })
      return true
    }
    if (dirty.runtime === "vscode") {
      await this.invokeNativeHost("plugin_unload_vscode", { pluginId, generation })
      return true
    }
    return false
  }

  async setPluginIntent(
    pluginId: string,
    intent: PluginIntent,
    reason = "manual",
    options: { reconcile?: boolean; emitChange?: boolean } = {}
  ): Promise<void> {
    if (this.mirroredCatalog) throw new Error("Plugin intent belongs to the mirrored Host")
    return this.lifecycleCoordinator.withIntentTransition(this.managerId, pluginId, async () => {
      const previous = await this.lifecycleState.read(pluginId)
      const statusBefore = usePluginStore.getState().plugins[pluginId]?.status
      const proposed = await this.updatePluginLifecycleState(
        pluginId,
        { intent },
        previous.revision
      )
      this.lifecycleCoordinator.invalidateIntentPause(pluginId)
      try {
        await this.reconcilePluginIntent(pluginId, intent, reason, options)
      } catch (error) {
        // A startup hold defers this plugin's intent to the next boot (ADR-0260).
        // Other preflight refusals restore the previous choice. Once teardown or
        // activation fails in progress, keep its failure state and the new intent.
        if (
          intent !== "auto" &&
          !(error instanceof PluginStartupHeldError && error.pluginId === pluginId) &&
          previous.intent !== intent &&
          usePluginStore.getState().plugins[pluginId]?.status === statusBefore
        ) {
          try {
            await this.updatePluginLifecycleState(
              pluginId,
              { intent: previous.intent, restartRequired: previous.restartRequired },
              proposed.revision
            )
          } catch (rollbackError) {
            if (!(rollbackError instanceof PluginLifecycleRevisionError)) throw rollbackError
          }
        }
        throw error
      }
    })
  }

  private async reconcilePluginIntent(
    pluginId: string,
    intent: PluginIntent,
    reason: string,
    options: { reconcile?: boolean; emitChange?: boolean }
  ): Promise<void> {
    // A graph restore first restores durable intent, then reinstates each
    // runtime in dependency order (including auto and suspended consumers).
    if (options.reconcile !== false) {
      if (intent === "disabled") {
        await this.disablePlugin(pluginId, reason)
      } else if (intent === "enabled") {
        await this.enablePlugin(pluginId, reason)
      }
    }
    // After the transition, and only when it did not throw (ADR-0209).
    if (options.emitChange !== false) emitPluginIntentChange({ pluginId, intent, reason })
  }

  acquirePluginInstallPause(
    pluginId: string,
    options: { deferred?: boolean } = {}
  ): Promise<PluginIntentPauseLease> {
    return this.lifecycleCoordinator.acquireIntentPause(
      this.managerId,
      pluginId,
      {
        snapshot: async () => {
          const plugin = this.getPlugin(pluginId)
          if (!plugin) throw new Error(`Plugin not found: ${pluginId}`)
          const { intent } = await this.getPluginLifecycleState(pluginId)
          return {
            intent,
            resume:
              intent !== "disabled" &&
              ["enabled", "suspended", "loading", "enabling"].includes(plugin.status),
            suspended: plugin.status === "suspended",
          }
        },
        pause: async () => {
          await this.updatePluginLifecycleState(pluginId, { intent: "disabled" })
          await this.disablePlugin(pluginId, "marketplace-review", { temporary: true })
        },
        restore: async (snapshot) => {
          await this.updatePluginLifecycleState(pluginId, { intent: snapshot.intent })
          if (snapshot.resume) {
            await this.enablePlugin(pluginId, "marketplace-restore")
            if (snapshot.suspended) await this.suspendPlugin(pluginId, "marketplace-restore")
          }
        },
        commit: async () => {
          // The coordinator still owns this pause. Finish retiring the old
          // contributions before publishing the replacement to intent listeners.
          await this.disablePlugin(pluginId, "marketplace-replacement")
          emitPluginIntentChange({
            pluginId,
            intent: "disabled",
            reason: "marketplace-replacement",
          })
        },
      },
      options
    )
  }

  async recoverPluginRuntime(pluginId: string): Promise<boolean> {
    const backups = getPluginBackupManager()
    const pending = backups.getPendingUpdateRestore(pluginId)
    if (pending) {
      // Lifecycle work must finish outside the package mutation callback.
      await this.unloadPlugin(pluginId, { temporary: true })
      if (!(await this.withLifecycleLock(pluginId, () => this.recoverPluginRuntimeInner(pluginId))))
        return false
      const restored = await this.withPluginPackageMutation(pluginId, async () => {
        const lifecycle = await this.lifecycleState.read(pluginId)
        if (
          this.hasUnresolvedActivationResources(pluginId) ||
          ["active", "activating", "stopping", "dirty"].includes(lifecycle.actual) ||
          ["loading", "loaded", "enabling", "enabled", "disabling", "suspended"].includes(
            usePluginStore.getState().plugins[pluginId]?.status ?? ""
          )
        )
          return false
        // Not complete yet: the data below is part of the same recovery.
        return (await backups.restore(pending.id, this, undefined, { keepPending: true })).success
      })
      if (!restored) {
        await this.getPluginLifecycleState(pluginId)
        return false
      }
      // The interrupted update may have migrated the data before the app
      // went away; its snapshot puts it back for the restored package.
      try {
        await restoreDataTakenSince(
          () => getDb(),
          pluginId,
          pending.version,
          new Date(pending.createdAt).getTime()
        )
        assertPluginDataVersion(
          pluginId,
          Number.parseInt(pending.version.split(".")[0], 10),
          (await getPluginDexieMeta(pluginId))?.appliedMigrationVersion
        )
      } catch (error) {
        loggers.manager.error(
          `[manager] restoring ${pluginId}'s data after an interrupted update failed:`,
          error
        )
        // The recovery stays owed, and so retryable, while a snapshot can
        // still bring the data back. Without one only a newer package can
        // read it, so waiting on this one would block the plugin for good.
        if (error instanceof PluginDataVersionError) {
          backups.completeUpdateRecovery(pending.id)
          await this.setActualState(pluginId, "error", {
            dirty: undefined,
            lastError: error.message.slice(0, 512),
          })
          await this.scanPlugins()
        } else {
          await this.getPluginLifecycleState(pluginId)
        }
        return false
      }
      backups.completeUpdateRecovery(pending.id)
      await this.setActualState(pluginId, "inactive", { dirty: undefined, lastError: undefined })
      await this.scanPlugins()
      await this.syncRuntimeState()
      return true
    }
    return this.withLifecycleLock(pluginId, () => this.recoverPluginRuntimeInner(pluginId))
  }

  /**
   * Retire dirt this host process did not create.
   *
   * Called from the activation guards, which already hold the lifecycle lock
   * (it is a serial queue, not a reentrant one, so they cannot call
   * `recoverPluginRuntime`). Deliberately narrow: dirt recorded by the CURRENT
   * epoch describes resources that really may still be live, and only the user
   * clears that. Dirt carried over from a dead epoch is bookkeeping, and
   * refusing to activate on it strands the plugin permanently.
   */
  private async tryRetireStaleDirtyRuntime(
    pluginId: string,
    lifecycle: PluginLifecycleRecord
  ): Promise<boolean> {
    if (getPluginBackupManager().getPendingUpdateRestore(pluginId)) return false
    const epoch = lifecycle.dirty?.hostEpoch
    if (!epoch || epoch === PLUGIN_HOST_EPOCH) return false
    try {
      return await this.recoverPluginRuntimeInner(pluginId)
    } catch (error) {
      loggers.manager.warn(
        `[manager] stale runtime recovery failed for ${pluginId}:`,
        String(error)
      )
      return false
    }
  }

  private async recoverPluginRuntimeInner(pluginId: string): Promise<boolean> {
    {
      const lifecycle = await this.lifecycleState.read(pluginId)
      if (lifecycle.actual !== "dirty") return true

      const scheduleCleanup = lifecycle.dirty?.scheduleCleanup
      if (scheduleCleanup && !this.disposableScopes.has(pluginId)) {
        this.trackScheduleCleanup(pluginId, scheduleCleanup)
      }

      // A different host epoch retires host-scoped resources after the
      // registries rebuild. Isolated runtimes (node/python/wasm/vscode) can
      // genuinely outlive the realm, so they bypass this shortcut and require
      // the generation-aware probe below.
      if (
        lifecycle.dirty &&
        isHostScopedRuntime(lifecycle.dirty.runtime) &&
        lifecycle.dirty.hostEpoch &&
        lifecycle.dirty.hostEpoch !== PLUGIN_HOST_EPOCH &&
        !scheduleCleanup
      ) {
        this.disposableScopes.delete(pluginId)
        this.loader.clearDirtyTeardown(pluginId)
        this.runtimeCleanupFailures.delete(pluginId)
        await this.setActualState(pluginId, "inactive", {
          dirty: undefined,
          lastError: undefined,
        })
        this.releaseActivationLease(pluginId)
        return true
      }

      const scope = this.disposableScopes.get(pluginId)
      const report = await scope?.dispose()
      const runtimeFailure = this.runtimeCleanupFailures.get(pluginId)
      if (runtimeFailure?.runtime === "python" || this.pythonRuntimeGenerations.has(pluginId)) {
        try {
          await this.unloadPythonPlugin(pluginId)
          this.runtimeCleanupFailures.delete(pluginId)
        } catch (error) {
          const runtimeGeneration =
            this.pythonRuntimeGenerations.get(pluginId) ??
            runtimeFailure?.runtimeGeneration ??
            lifecycle.dirty?.runtimeGeneration
          this.runtimeCleanupFailures.set(pluginId, {
            runtime: "python",
            error,
            ...(runtimeGeneration ? { runtimeGeneration } : {}),
          })
        }
      }
      if (this.loader.getDirtyTeardown(pluginId)) {
        await this.loader.recoverDirtyTeardown(pluginId)
      }
      const loaderDirty = this.loader.getDirtyTeardown(pluginId)
      let isolatedRuntimeAbsent = false
      if (
        lifecycle.dirty &&
        ["node", "python", "wasm", "vscode"].includes(lifecycle.dirty.runtime)
      ) {
        try {
          isolatedRuntimeAbsent = await this.confirmIsolatedRuntimeAbsent(pluginId, lifecycle.dirty)
          if (isolatedRuntimeAbsent) this.runtimeCleanupFailures.delete(pluginId)
        } catch (error) {
          this.runtimeCleanupFailures.set(pluginId, {
            runtime: lifecycle.dirty.runtime,
            error,
            ...(lifecycle.dirty.runtimeGeneration
              ? { runtimeGeneration: lifecycle.dirty.runtimeGeneration }
              : {}),
          })
        }
      }
      // An isolated-runtime record with NO `runtimeGeneration` names nothing
      // that can be probed — `confirmIsolatedRuntimeAbsent` returns false on
      // the missing generation before it asks the host anything. Demanding a
      // probe for it therefore guarantees permanent dirt instead of preventing
      // a leak: there is no handle to reclaim, and the process that could have
      // held one is gone (the epoch moved). Records that DO carry a generation
      // still have to pass the probe.
      const unprobeableStaleRecord = Boolean(
        lifecycle.dirty &&
        !lifecycle.dirty.runtimeGeneration &&
        lifecycle.dirty.hostEpoch &&
        lifecycle.dirty.hostEpoch !== PLUGIN_HOST_EPOCH
      )
      const missingRuntimeProbe = Boolean(
        lifecycle.dirty &&
        (lifecycle.dirty.hostEpoch === PLUGIN_HOST_EPOCH ||
          !isHostScopedRuntime(lifecycle.dirty.runtime)) &&
        !unprobeableStaleRecord &&
        !scope &&
        !loaderDirty &&
        !isolatedRuntimeAbsent &&
        !this.runtimeCleanupFailures.has(pluginId)
      )
      const unresolved = Boolean(
        loaderDirty ||
        missingRuntimeProbe ||
        this.runtimeCleanupFailures.has(pluginId) ||
        this.pythonRuntimeGenerations.has(pluginId) ||
        report?.failures.length ||
        scope?.hasUnresolvedResources()
      )
      if (unresolved) {
        await this.setActualState(pluginId, "dirty", {
          dirty: {
            runtime: lifecycle.dirty?.runtime ?? "frontend",
            reason: loaderDirty?.reason ?? (report?.failures.length ? "error" : "unconfirmed"),
            at: Date.now(),
            message: String(
              loaderDirty?.message ??
                this.runtimeCleanupFailures.get(pluginId)?.error ??
                report?.failures[0]?.error ??
                (missingRuntimeProbe
                  ? "No generation-aware runtime probe is available"
                  : "Runtime cleanup unconfirmed")
            ).slice(0, 512),
            hostEpoch: PLUGIN_HOST_EPOCH,
            ...(lifecycle.dirty?.runtimeGeneration
              ? { runtimeGeneration: lifecycle.dirty.runtimeGeneration }
              : {}),
            labels: scope?.getUnresolvedLabels(),
            scheduleCleanup: this.pendingScheduleCleanup.get(pluginId),
          },
        })
        return false
      }

      this.disposableScopes.delete(pluginId)
      await this.setActualState(pluginId, "inactive", {
        dirty: undefined,
        lastError: undefined,
      })
      this.releaseActivationLease(pluginId)
      return true
    }
  }

  private buildDiscoveryProjection(
    manifest: PluginManifest,
    path: string,
    source: PluginSource,
    compatibilityDiagnostics: CompatibilityDiagnostic[] | ExtensionCompatibilityDiagnostic[] = [],
    observedSources: PluginSource[] = [],
    installRootKind?: PluginInstallRootKind
  ): PluginDiscoveryProjection {
    const normalizedCompatibilityDiagnostics: ExtensionCompatibilityDiagnostic[] =
      compatibilityDiagnostics.map((diagnostic) => ({
        ...diagnostic,
        field: diagnostic.field || undefined,
      }))

    return {
      source,
      installRootKind,
      compatibilityDiagnostics: normalizedCompatibilityDiagnostics,
      descriptor: buildExtensionDescriptor({
        manifest,
        source,
        path,
        pluginDirectory: this.config.pluginDirectory,
        installRootKind,
        observedSources,
        compatibilityDiagnostics: normalizedCompatibilityDiagnostics,
      }),
    }
  }

  private collectObservedSources(existing?: Plugin): PluginSource[] {
    if (!existing) return []
    const fromDescriptor = existing.descriptor?.identity.observedSources || []
    return fromDescriptor.length > 0 ? [...fromDescriptor] : [existing.source]
  }

  private extractCapabilityContractDiagnostics(
    diagnostics: Array<{
      code: string
      severity: "error" | "warning"
      message: string
      field?: string
      hint?: string
    }> = []
  ): ExtensionCompatibilityDiagnostic[] {
    return diagnostics
      .filter((diagnostic) => diagnostic.code.includes(".plugin.capability."))
      .map((diagnostic) => ({
        code: diagnostic.code,
        severity: diagnostic.severity,
        message: diagnostic.message,
        field: diagnostic.field || undefined,
        hint: diagnostic.hint,
      }))
  }

  private collectRuntimeProfileDiagnostics(
    manifest: PluginManifest
  ): ExtensionCompatibilityDiagnostic[] {
    const diagnostics = collectPluginRuntimeProfileDiagnostics(manifest, this.runtimeProfile)
    // The standalone CLI runs the browser bundles in a process without a page,
    // and its package leaves out the plugins that say they need a screen
    // (`stage-builtin-plugin-assets.mjs`): say why, here, before a load would
    // report a missing file.
    if (
      this.runtimeProfile !== "browser" ||
      typeof document !== "undefined" ||
      manifest.runtimeCompatibility?.headless?.availability !== "blocked"
    )
      return diagnostics
    return [
      ...diagnostics,
      ...collectPluginRuntimeProfileDiagnostics(manifest, "headless").filter(
        (diagnostic) => diagnostic.code === "runtime.headless.unsupported"
      ),
    ]
  }

  /**
   * True when the active runtime profile *blocks* this plugin (an
   * error-severity runtime diagnostic), e.g. a desktop-native built-in
   * (`computer-use`, `playwright-mcp`, …) under the `browser` profile — which
   * is also what the Capacitor mobile shell boots as (it is non-Tauri).
   *
   * Such a plugin stays discovered and visible in `/plugins` (flagged
   * incompatible), but MUST be excluded from automatic startup enable /
   * activation: auto-enabling it would throw in `loadPlugin` and fire one
   * failure toast per plugin, which on mobile/web manifested as a flood of
   * toasts at boot. A manual, user-initiated `enablePlugin` is unaffected and
   * still surfaces the diagnostic on demand. Returns `false` on the `tauri`
   * profile (`collectRuntimeProfileDiagnostics` is browser-only), so desktop
   * auto-enable behaviour is untouched.
   */
  private isBlockedByRuntimeProfile(manifest: PluginManifest): boolean {
    return this.collectRuntimeProfileDiagnostics(manifest).some(
      (diagnostic) => diagnostic.severity === "error"
    )
  }

  /**
   * Startup activation must preflight the complete required-dependency chain,
   * not only the candidate itself. Otherwise a headless-compatible frontend
   * plugin can enter the restore set and recursively enable a native-only
   * dependency, turning a declared host limitation into a noisy load failure.
   * Manual enable remains unchanged and still returns the actionable error.
   */
  private isAutomaticActivationBlocked(
    plugin: Plugin,
    pluginsById: ReadonlyMap<string, Plugin>,
    intents: ReadonlyMap<string, PluginIntent>,
    visiting: Set<string> = new Set()
  ): boolean {
    if (
      intents.get(plugin.manifest.id) === "disabled" ||
      this.isBlockedByRuntimeProfile(plugin.manifest) ||
      this.applyCompatibilityPolicy(plugin.manifest, "enable").blocked ||
      this.isRetiredBuiltin(plugin) ||
      this.requiresExplicitFrontendTrust(plugin) ||
      (MANUAL_ENABLE_ONLY_BUILTINS.has(plugin.manifest.id) &&
        intents.get(plugin.manifest.id) !== "enabled")
    ) {
      return true
    }

    if (visiting.has(plugin.manifest.id)) return false
    visiting.add(plugin.manifest.id)
    try {
      return Object.keys(plugin.manifest.dependencies ?? {}).some((dependencyId) => {
        const dependency = pluginsById.get(dependencyId)
        return dependency
          ? this.isAutomaticActivationBlocked(dependency, pluginsById, intents, visiting)
          : false
      })
    } finally {
      visiting.delete(plugin.manifest.id)
    }
  }

  private isRetiredBuiltin(plugin: Plugin): boolean {
    return (
      plugin.path?.startsWith("builtin://") === true &&
      getBrowserBuiltinRegistryEntry(plugin.manifest.id) === undefined
    )
  }

  private recordPluginVerification(
    pluginId: string,
    params: {
      status: Plugin["status"]
      action: PluginVerificationAction
      stage: PluginVerificationStage
      successful: boolean
      resolvedVersion?: string
      diagnostics?: PluginVerificationDiagnostic[]
      metadata?: Record<string, unknown>
    }
  ): PluginVerificationSnapshot | undefined {
    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]
    if (!plugin) return undefined

    const snapshot = createPluginVerificationSnapshot({
      pluginId,
      source: plugin.source,
      installRootKind: plugin.descriptor?.installRoot.kind,
      declaredCapabilities: plugin.manifest.capabilities,
      status: params.status,
      verificationStage: params.stage,
      lastVerifiedAction: params.action,
      verifiedAt: new Date().toISOString(),
      lastSuccessfulAt:
        plugin.lastKnownGoodVerification?.lastSuccessfulAt ||
        plugin.verificationSnapshot?.lastSuccessfulAt,
      resolvedVersion: params.resolvedVersion || plugin.manifest.version,
      diagnostics: params.diagnostics,
      metadata: params.metadata,
      successful: params.successful,
    })

    const verificationStore = store as typeof store & {
      setPluginVerificationSnapshot?: (
        targetPluginId: string,
        verification: PluginVerificationSnapshot
      ) => void
      setPluginError?: (targetPluginId: string, error: string | null) => void
    }

    verificationStore.setPluginVerificationSnapshot?.(pluginId, snapshot)
    if (params.successful) {
      verificationStore.setPluginError?.(pluginId, null)
    }
    return snapshot
  }

  // ===========================================================================
  // Initialization
  // ===========================================================================

  async initialize(): Promise<void> {
    if (this.disposed) throw new PluginManagerTeardownError("the manager has been disposed")
    if (this.initialized || this.bootCancelled) return

    if (this.runtimeProfile === "mobile" || this.runtimeProfile === "browser") {
      this.pageNavigation ??= getDocumentNavigation()
      if (this.pageNavigation?.signal.aborted) return this.cancelBoot()
      this.pageNavigation?.signal.addEventListener("abort", this.retireDocument, { once: true })
    }
    const initStart = typeof performance !== "undefined" ? performance.now() : 0
    try {
      const store = usePluginStore.getState()

      await store.initialize(this.config.pluginDirectory)
      if (this.bootCancelled) return

      // A running plugin follows the person's override edits (allowlist,
      // tool switches) without a reload.
      this.userOverridesUnsubscribe ??= subscribePluginUserOverrides((pluginId) => {
        void this.applyUserOverridesToRunningPlugin(pluginId)
      })
      // ...and the security posture: the native ledger and egress allowlist
      // were pushed at load, so they follow a posture change here.
      this.securityPostureUnsubscribe ??= subscribePluginSecurityPosture(() => {
        void this.applySecurityPostureToRunningPlugins()
      })

      // Forward out-of-process plugin API calls onto the trace surface. Not
      // python-specific — wasm and the vscode sidecar cross the same boundary —
      // so it starts with the manager rather than inside the python branch.
      startPluginApiSpanBridge()
      // The Data tab's telemetry and Governance's persisted audit log.
      startPluginTelemetry()
      startPluginAuditLogPersistence()

      // Initialize Python runtime concurrently with plugin discovery so slow
      // interpreter/uv probing does not serialize ahead of scanning JS built-ins.
      const pythonInitPromise = this.config.enablePython ? this.initializePythonRuntime() : null

      const scanStart = globalThis.performance?.now()
      await this.scanPlugins()
      if (scanStart !== undefined) measureRange("plugin:scan", scanStart, performance.now())

      if (pythonInitPromise) {
        await pythonInitPromise
      }

      // Batch-preload persisted lifecycle records in one IndexedDB scan so the
      // dirty-recovery sweep and restore pass hit memory instead of ~120
      // individual IDB reads.
      if (this.mirroredCatalog) {
        this.stopMirror?.()
        const { readMirroredPluginSnapshot } = await import("@/lib/sync/handlers/plugins")
        if (this.bootCancelled) return
        const initial = readMirroredPluginSnapshot().then(({ rows, removed, assertCurrent }) =>
          this.applyMirroredRows(rows, removed, assertCurrent)
        )
        let pending = initial
        this.stopMirror = subscribeMirroredPluginRows((rows, removed, assertCurrent) => {
          const apply = () => this.applyMirroredRows(rows, removed, assertCurrent)
          pending = pending.then(apply, apply)
          return pending
        })
        await initial
      } else {
        await this.lifecycleState.preload?.()
      }

      // Sync persisted runtime status from backend when available.
      await this.syncRuntimeState()

      // Retire dirty records only after the host epoch/probe rules confirm the
      // previous generation no longer owns effects. This must happen before
      // restore/startup activation, otherwise a persisted dirty row becomes a
      // permanent activation block with no production recovery caller.
      const previousRuns = new Map<string, number>()
      for (const pluginId of Object.keys(usePluginStore.getState().plugins)) {
        const lifecycle = await this.lifecycleState.read(pluginId)
        if (
          lifecycle.actual === "active" ||
          lifecycle.actual === "activating" ||
          lifecycle.actual === "stopping"
        )
          previousRuns.set(pluginId, lifecycle.revision)
        if (lifecycle.actual === "waiting") this.waitingPlugins.add(pluginId)
        if (lifecycle.actual !== "dirty") continue
        if (getPluginBackupManager().getPendingUpdateRestore(pluginId)) continue
        try {
          await this.recoverPluginRuntime(pluginId)
        } catch (error) {
          loggers.manager.warn(`[manager] runtime recovery failed for ${pluginId}:`, String(error))
        }
      }

      // Plugin Dexie tables live in isolated per-(accountDb, pluginId) sibling
      // IndexedDBs (`lib/plugin/dexie/plugin-db-manager.ts`), opened lazily on
      // enable/load — no boot-time CogniaDB close→reopen is needed.

      // Restore plugin runtime state from persisted config and activation rules.
      const restoreStart = globalThis.performance?.now()
      await this.restorePluginStates()
      if (restoreStart !== undefined)
        measureRange("plugin:restore", restoreStart, performance.now())

      // Trigger startup lazy activation, unless the account is being torn down.
      if (!this.bootCancelled) await this.handleActivationEvent("startup")
      for (const [pluginId, revision] of previousRuns) {
        const plugin = usePluginStore.getState().plugins[pluginId]
        if (
          (plugin?.status === "installed" || plugin?.status === "disabled") &&
          (await this.lifecycleState.read(pluginId)).revision === revision
        ) {
          await this.setActualState(pluginId, "inactive")
        }
      }

      if (this.bootCancelled) return
      // ADR-0260: the boot's ready point for its one-shot skips.
      await this.finishStartupBoot()
      if (this.bootCancelled) return

      // Begin the idle sweep if any enabled plugin opted into idle-suspension.
      this.startIdleSweep()

      if (this.canInvokeNativeHost()) {
        const { installVscodeActivationTriggers, createVscodeActivationTriggerDependencies } =
          await import("@/lib/plugin/vscode-shim/activation-triggers")
        this.vscodeActivationTriggersStop = installVscodeActivationTriggers({
          ...createVscodeActivationTriggerDependencies(),
          wantsEnabled: async (pluginId) =>
            (await this.lifecycleState.read(pluginId)).intent !== "disabled",
          activate: (event) => this.handleActivationEvent(event as PluginActivationRuntimeEvent),
        })
        if (isTauri()) {
          const { installVscodeWebviewRestoration, createWebviewRestorationDependencies } =
            await import("@/lib/plugin/vscode-shim/webview-restoration")
          this.vscodeWebviewRestorationStop = installVscodeWebviewRestoration(
            createWebviewRestorationDependencies({
              pluginIds: () =>
                Object.values(usePluginStore.getState().plugins)
                  .filter((plugin) => plugin.manifest.type === "vscode-extension")
                  .map((plugin) => plugin.manifest.id),
              wantsEnabled: async (pluginId) =>
                Boolean(usePluginStore.getState().plugins[pluginId]) &&
                (await this.lifecycleState.read(pluginId)).intent !== "disabled",
              activate: (event) => this.handleActivationEvent(event),
            })
          )
        }
      }
      this.initialized = !this.bootCancelled
    } finally {
      if (typeof performance !== "undefined") {
        measureRange("plugin:initialize", initStart, performance.now())
      }
    }
  }

  private async initializePythonRuntime(): Promise<void> {
    try {
      await this.invokeNativeHost("plugin_python_initialize", {
        pythonPath: this.config.pythonPath,
      })
      await this.subscribePythonEvents()
      await this.subscribePythonHostRequests()
      const runtime = await this.getPythonRuntimeInfo().catch(() => null)
      if (runtime && !runtime.available) {
        // Supported configuration, not an error: the backend probed and
        // found no usable interpreter — python plugins stay disabled.
        loggers.manager.warn(
          "Python runtime unavailable: no python >= 3.9 interpreter found; python plugins disabled"
        )
        return
      }
      if (runtime?.version) {
        this.compatibilityRuntime.pythonVersion = runtime.version
      }
    } catch (error) {
      loggers.manager.error(
        "Failed to initialize Python runtime; continuing without Python plugin support. Verify Python installation in Settings → Plugins.",
        error
      )
      // Continue without Python support
    }
  }

  /**
   * Route `plugin:python` notifications (host logs, pip progress, streaming
   * chunks, exits) into the per-plugin log ring buffer consumed by the
   * detail Logs tab. Idempotent — subscribed once per manager lifetime.
   */
  private async subscribePythonEvents(): Promise<void> {
    if (this.pythonEventsUnlisten) {
      return
    }
    try {
      if (this.config.nodeHostSubscriber) {
        this.pythonEventsUnlisten = await this.config.nodeHostSubscriber<PythonPluginEvent>(
          "plugin:python",
          (event) => this.ingestPythonEvent(event)
        )
        return
      }
      const { listen } = await import("@tauri-apps/api/event")
      this.pythonEventsUnlisten = await listen<PythonPluginEvent>("plugin:python", (event) => {
        this.ingestPythonEvent(event.payload)
      })
    } catch (error) {
      // Web mode (no Tauri event bridge) — logs surface is desktop-only.
      recordSilentFailure(
        "python-runtime",
        {
          site: "manager.subscribePythonEvents",
          message: "Failed to subscribe to plugin:python events",
          expected: !canUseTauriInvoke(),
        },
        error
      )
    }
  }

  /**
   * Own the single listener for the plugin → host RPC channel (ADR-0145).
   *
   * Mirrors `subscribePythonEvents`, including the `nodeHostSubscriber` seam
   * so the headless runtime routes the same frames without a renderer. Every
   * frame is answered exactly once: a Python plugin blocked on `ctx.*` has no
   * other way out but its own timeout.
   */
  private async subscribePythonHostRequests(): Promise<void> {
    if (this.pythonHostRequestsUnlisten) {
      return
    }
    const handle = (frame: PythonHostRequestFrame) => {
      void this.handlePythonHostRequest(frame)
    }
    try {
      if (this.config.nodeHostSubscriber) {
        this.pythonHostRequestsUnlisten =
          await this.config.nodeHostSubscriber<PythonHostRequestFrame>(
            "plugin:python:host-request",
            handle
          )
        return
      }
      const { listen } = await import("@tauri-apps/api/event")
      this.pythonHostRequestsUnlisten = await listen<PythonHostRequestFrame>(
        "plugin:python:host-request",
        (event) => handle(event.payload)
      )
    } catch (error) {
      recordSilentFailure(
        "python-runtime",
        {
          site: "manager.subscribePythonHostRequests",
          message: "Failed to subscribe to plugin:python:host-request events",
          expected: !canUseTauriInvoke(),
        },
        error
      )
    }
  }

  /** Route one host request and write its answer back to the plugin. */
  private async handlePythonHostRequest(frame: PythonHostRequestFrame): Promise<void> {
    const source = pluginExecutionContext(frame.pluginId) ?? pluginDispatchContext(frame.pluginId)
    return withPluginExecutionContext(frame.pluginId, source, async () => {
      const { personalEgressFenced, runPersonalEgressOperation } =
        await import("@/lib/execution/personal-egress")
      const { PERSONAL_EGRESS_DENIAL } =
        await import("@cognia/plugin-contract/types/execution/personal-egress")
      const outcome = (await personalEgressFenced(source))
        ? { ok: false as const, error: PERSONAL_EGRESS_DENIAL }
        : await routePythonHostRequest(frame, {
            getContext: (pluginId) => this.contexts.get(pluginId) ?? null,
          })
      try {
        const send = (fenced: boolean) =>
          this.invokeNativeHost("plugin_python_host_response", {
            pluginId: frame.pluginId,
            generation: frame.generation,
            requestId: frame.requestId,
            ok: !fenced && outcome.ok,
            result: !fenced && outcome.ok ? outcome.result : null,
            error: fenced ? PERSONAL_EGRESS_DENIAL : outcome.ok ? null : outcome.error,
          })
        try {
          await runPersonalEgressOperation(source, async () => send(false))
        } catch (error) {
          if (!(
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "personal-egress-denied"
          ))
            throw error
          await send(true)
        }
      } catch (error) {
        // The host is gone or the generation went stale — the plugin's own
        // timeout is the backstop. Record it rather than swallowing: a burst of
        // these means the response path itself is broken.
        recordSilentFailure(
          "python-runtime",
          {
            site: "manager.handlePythonHostRequest",
            message: `Failed to answer host request ${frame.requestId} for ${frame.pluginId}`,
            expected: false,
          },
          error
        )
      }
    })
  }

  private applyCompatibilityPolicy(
    manifest: PluginManifest,
    sourceContext: string
  ): { blocked: boolean; diagnostics: CompatibilityDiagnostic[] } {
    const result = evaluatePluginCompatibility(manifest, this.compatibilityRuntime)
    if (result.diagnostics.length === 0) {
      return { blocked: false, diagnostics: [] }
    }

    const errors = result.diagnostics.filter((entry) => entry.severity === "error")
    const warnings = result.diagnostics.filter((entry) => entry.severity === "warning")

    if (warnings.length > 0) {
      loggers.manager.warn(
        `[plugin:${manifest.id}] compatibility warnings in ${sourceContext}:`,
        warnings
      )
    }

    if (errors.length > 0) {
      if (this.compatibilityMode === "block") {
        loggers.manager.error(
          `[plugin:${manifest.id}] compatibility blocked in ${sourceContext}:`,
          errors
        )
        return { blocked: true, diagnostics: result.diagnostics }
      }

      loggers.manager.warn(
        `[plugin:${manifest.id}] compatibility errors (warn mode) in ${sourceContext}:`,
        errors
      )
    }

    return { blocked: false, diagnostics: result.diagnostics }
  }

  /** Snapshot the live plugin set as load-order resolver inputs. */
  private buildLoadOrderInputs(): LoadOrderPluginInput[] {
    const store = usePluginStore.getState()
    return Object.values(store.plugins).map((p) => ({
      id: p.manifest.id,
      version: p.manifest.version,
      dependencies: p.manifest.dependencies,
      optionalDependencies: p.manifest.optionalDependencies,
      status: p.status,
    }))
  }

  /** Record `plugin.dependency.*` runtime diagnostics for unmet required deps. */
  private recordDependencyDiagnostics(
    pluginId: string,
    reasons: readonly LoadOrderBlockReason[]
  ): void {
    const codeByKind = {
      missing: "plugin.dependency.missing",
      disabled: "plugin.dependency.disabled",
      "version-mismatch": "plugin.dependency.version-mismatch",
      cycle: "plugin.dependency.cycle",
    } as const
    for (const reason of reasons) {
      const found = reason.kind === "version-mismatch" ? ` (found ${reason.found})` : ""
      const hint =
        reason.kind === "missing"
          ? `Install the "${reason.dependencyId}" plugin, then re-enable this one.`
          : reason.kind === "disabled"
            ? `Enable the "${reason.dependencyId}" plugin first.`
            : reason.kind === "cycle"
              ? `"${reason.dependencyId}" and this plugin require each other — break the cycle.`
              : `Install a "${reason.dependencyId}" version matching "${reason.constraint}".`
      recordPluginPointDiagnostic(pluginId, {
        code: codeByKind[reason.kind],
        severity: "error",
        pointKind: "runtime",
        pointId: reason.dependencyId,
        message: `Required dependency "${reason.dependencyId}" ${reason.kind.replace("-", " ")}${found}; needs "${reason.constraint}".`,
        hint,
      })
    }
  }

  /**
   * Throw `PluginDependencyError` (after recording diagnostics) when a plugin's
   * required dependencies can't be satisfied. Evaluated against the live store
   * snapshot. An explicit enable may activate installed disabled dependencies;
   * normalize only that required closure, leaving startup load-order policy intact.
   */
  private assertRequiredDependenciesSatisfied(pluginId: string): void {
    const inputs = this.buildLoadOrderInputs()
    const byId = new Map(inputs.map((input) => [input.id, input]))
    const pending = [pluginId]
    const requested = new Set<string>()
    while (pending.length > 0) {
      const id = pending.pop()!
      if (requested.has(id)) continue
      requested.add(id)
      const input = byId.get(id)
      if (!input) continue
      if (input.status === "disabled") input.status = "installed"
      pending.push(...Object.keys(input.dependencies ?? {}))
    }
    const { blocked, cycles } = resolveLoadOrder(inputs)
    const reasons = blocked.get(pluginId)
    if (reasons && reasons.length > 0) {
      this.recordDependencyDiagnostics(pluginId, reasons)
      throw new PluginDependencyError(pluginId, reasons)
    }
    const cycle = cycles.find((c) => c.includes(pluginId))
    if (cycle) {
      const cycleReasons: LoadOrderBlockReason[] = cycle
        .filter((id) => id !== pluginId)
        .map((id) => ({ kind: "cycle", dependencyId: id, constraint: "*" }))
      this.recordDependencyDiagnostics(pluginId, cycleReasons)
      throw new PluginDependencyError(pluginId, cycleReasons)
    }
  }

  private getRequiredDependentIds(providerId: string): string[] {
    const store = usePluginStore.getState()
    return Object.values(store.plugins)
      .filter(
        (candidate) =>
          candidate.manifest.id !== providerId &&
          Object.prototype.hasOwnProperty.call(candidate.manifest.dependencies ?? {}, providerId)
      )
      .map((candidate) => candidate.manifest.id)
      .sort()
  }

  private async getRuntimeBlockingDependentIds(
    providerId: string,
    options: PluginGraphOperationOptions = {}
  ): Promise<string[]> {
    const blocked: string[] = []
    for (const dependentId of this.getRequiredDependentIds(providerId)) {
      if (await this.needsItsProviders(dependentId, options)) blocked.push(dependentId)
    }
    return blocked
  }

  /** Whether a plugin runs or is meant to, so that what it requires has to stay up. */
  private async needsItsProviders(
    pluginId: string,
    { reservations = [] }: PluginGraphOperationOptions = {}
  ): Promise<boolean> {
    const plugin = usePluginStore.getState().plugins[pluginId]
    if (!plugin) return false
    const lifecycle = await this.getPluginLifecycleState(pluginId)
    // A dependent the same operation holds is stopped and restarted by it:
    // what still counts is running code, not that it is meant to run.
    const held = this.lifecycleCoordinator.holdsProvider(pluginId, reservations)
    return (
      (!this.bootCancelled &&
        !held &&
        (lifecycle.intent === "enabled" || lifecycle.actual === "waiting")) ||
      ["activating", "active", "stopping"].includes(lifecycle.actual) ||
      ["loading", "loaded", "enabling", "enabled", "disabling", "suspended"].includes(plugin.status)
    )
  }

  /**
   * Whether suspending `providerId` would take a required service away from a
   * plugin that needs it and has no other provider. Only the host decides to
   * suspend an idle plugin, and that must strand nobody (ADR-0226).
   */
  private async holdsRequiredService(providerId: string): Promise<boolean> {
    if (!this.runtimeServicesEnabled()) return false
    const consumers = this.serviceRegistry.soleConsumersOf(
      providerId,
      Object.values(usePluginStore.getState().plugins).map((plugin) => plugin.manifest),
      this.config.serviceRealm
    )
    for (const consumerId of consumers) {
      if (await this.needsItsProviders(consumerId)) return true
    }
    return false
  }

  /**
   * Wake the idle-suspended providers of services `consumer` waits for. A woken
   * provider resumes its waiting consumers itself when it publishes.
   */
  private async wakeServiceProviders(consumer: Plugin): Promise<void> {
    const consumerId = consumer.manifest.id
    if ((await this.lifecycleState.read(consumerId)).intent === "disabled") return
    if (this.requiredServiceCycle(consumerId)) return
    for (const { serviceId, constraint } of this.evaluatePluginServices(consumer).required) {
      for (const { manifest, status } of Object.values(usePluginStore.getState().plugins)) {
        const version = manifest.providesServices?.[serviceId]
        if (status !== "suspended" || !version || !satisfiesConstraint(version, constraint))
          continue
        if ((await this.lifecycleState.read(manifest.id)).intent === "disabled") continue
        try {
          await this.resumePlugin(manifest.id, `service-required:${serviceId}`)
        } catch (error) {
          // Recorded on the provider; the consumer stays waiting for the service.
          loggers.manager.error(`[plugin:${consumerId}] could not wake ${manifest.id}`, error)
          continue
        }
        break
      }
    }
  }

  private assertDependencyProvidersAccepting(
    plugin: Plugin,
    { reservations }: PluginGraphOperationOptions = {}
  ): void {
    this.lifecycleCoordinator.assertProvidersAccepting(
      Object.keys(plugin.manifest.dependencies ?? {}),
      reservations
    )
  }

  /** Whether this boot may run `plugin`'s code (ADR-0260). */
  startupVerdict(plugin: { manifest: { id: string }; source: PluginSource }): AdmissionVerdict {
    return admitPlugin(this.config.startupAdmission?.decision ?? null, {
      id: plugin.manifest.id,
      source: plugin.source,
    })
  }

  /** Throw when this boot holds `plugin` back (ADR-0260). */
  private assertStartupAdmitted(plugin: { manifest: { id: string }; source: PluginSource }): void {
    const verdict = this.startupVerdict(plugin)
    if (!verdict.admitted) throw new PluginStartupHeldError(plugin.manifest.id, verdict)
  }

  /** Whether this boot asks `plugin` to activate with nothing beside it. */
  private activatesAlone(pluginId: string): boolean {
    return this.config.startupAdmission?.decision?.isolate?.includes(pluginId) ?? false
  }

  /**
   * Every admitted startup plugin has activated: tell the host, which spends
   * the one-shot skips this boot claimed. A failure only delays that.
   */
  private async finishStartupBoot(): Promise<void> {
    const port = this.config.startupAdmission
    const bootId = port?.decision?.bootId
    if (!port || !bootId) return
    try {
      await port.finish(bootId)
    } catch (error) {
      loggers.manager.warn("[startup] reporting the boot ready failed", String(error))
    }
  }

  private lazySlashCommands(intents: ReadonlyMap<string, PluginIntent>): LazySlashCommand[] {
    const plugins = Object.values(usePluginStore.getState().plugins)
    const byId = new Map(plugins.map((plugin) => [plugin.manifest.id, plugin]))
    const commands: LazySlashCommand[] = []
    for (const plugin of plugins) {
      const { manifest, status } = plugin
      if (
        !manifest.commands?.length ||
        !["installed", "suspended", "loading", "loaded", "enabling", "enabled"].includes(status) ||
        !this.startupVerdict(plugin).admitted ||
        this.isAutomaticActivationBlocked(plugin, byId, intents)
      )
        continue
      const events = this.commandActivationEvents(manifest.activationEvents ?? [])
      for (const command of manifest.commands) {
        const definitions = manifestSlashCommands(manifest.id, command)
        const activationId =
          status === "suspended"
            ? command.id
            : commandNames(command.id, definitions).find((name) =>
                events.some((pattern) => this.matchesActivation(pattern, name))
              )
        if (activationId) {
          for (const definition of definitions) {
            commands.push({ ...definition, activationId, i18n: manifest.i18n })
          }
        }
      }
    }
    return commands
  }

  private async applyMirroredRows(
    rows: readonly MirroredPluginRow[],
    removed: readonly string[],
    assertCurrent: () => void
  ): Promise<void> {
    const disabled = new Map(
      rows.map(
        (row) =>
          [row.id, (row.lifecycle?.intent ?? deriveLegacyPluginIntent(row)) === "disabled"] as const
      )
    )
    for (const id of removed) disabled.set(id, true)
    const stops = this.consumersFirst([...disabled].filter(([, off]) => off).map(([id]) => id))
    const starts: string[] = []
    assertCurrent()
    if (this.disposed || this.bootCancelled) return
    for (const id of stops) this.withdrawing.add(id)
    try {
      for (const [id, off] of disabled) {
        assertCurrent()
        if (this.bootCancelled) return
        const intent = off ? "disabled" : "auto"
        const previous = await this.lifecycleState.read(id)
        assertCurrent()
        if (previous.intent !== intent) {
          await this.updatePluginLifecycleState(id, { intent })
          // The initial mirror starts at auto. A live re-enable can arrive
          // after startup has already sampled this plugin's disabled intent.
          if (!off) starts.push(id)
        }
      }
      for (const id of stops) {
        assertCurrent()
        if (this.bootCancelled) return
        if (this.ownsPluginRuntime(id)) await this.unloadPlugin(id)
      }
    } finally {
      this.withdrawing.clear()
    }
    if (!starts.length) return
    const affected = this.consumersFirst(starts).reverse()
    for (const id of affected) {
      assertCurrent()
      if (this.bootCancelled) return
      const plugin = this.getPlugin(id)
      if (!plugin) continue
      if (this.isInStartupScope(plugin) && this.shouldActivateOnStartup(plugin.manifest)) {
        await this.handleActivationEvent("startup", { targetPluginId: id })
      }
      for (const event of this.mountedViews.keys()) {
        if (this.shouldActivateForEvent(plugin.manifest, event)) {
          await this.handleActivationEvent(event, { targetPluginId: id })
        }
      }
    }
  }

  private consumersFirst(roots: string[]): string[] {
    const plugins = usePluginStore.getState().plugins
    const consumers = new Map<string, string[]>()
    for (const { manifest } of Object.values(plugins)) {
      for (const provider of Object.keys(manifest.dependencies ?? {})) {
        const group = consumers.get(provider) ?? []
        group.push(manifest.id)
        consumers.set(provider, group)
      }
    }
    const visited = new Set<string>()
    const order: string[] = []
    const visit = (id: string) => {
      if (visited.has(id)) return
      visited.add(id)
      for (const consumer of consumers.get(id) ?? []) visit(consumer)
      order.push(id)
    }
    for (const id of roots) visit(id)
    return order
  }

  private ownsPluginRuntime(id: string): boolean {
    const plugin = this.getPlugin(id)
    return (
      !!plugin &&
      (!["installed", "discovered"].includes(plugin.status) ||
        this.waitingPlugins.has(id) ||
        this.activationLeases.has(id) ||
        this.enableInFlight.has(id) ||
        this.activationCompletions.has(id) ||
        this.lifecycleQueues.has(id))
    )
  }

  runtimePluginIds(): string[] {
    const ids = Object.keys(usePluginStore.getState().plugins)
    return this.consumersFirst(ids).filter((id) => this.ownsPluginRuntime(id))
  }

  retainActivationViews(...views: `onView:${string}`[]): () => void {
    for (const view of views) this.mountedViews.set(view, (this.mountedViews.get(view) ?? 0) + 1)
    return () => {
      for (const view of views) {
        const count = this.mountedViews.get(view)!
        if (count > 1) this.mountedViews.set(view, count - 1)
        else this.mountedViews.delete(view)
      }
    }
  }

  private activationWithdrawn(id: string): boolean {
    return this.bootCancelled || this.disposed || this.withdrawing.has(id)
  }

  async settleActivations(): Promise<void> {
    await Promise.allSettled([
      ...this.activationCompletions.values(),
      ...this.enableInFlight.values(),
      ...this.lifecycleQueues.values(),
      ...this.reloadQueue.values(),
    ])
  }

  private async restorePluginStates(): Promise<void> {
    const store = usePluginStore.getState()
    const plugins = Object.values(store.plugins)
    const pluginsById = new Map(plugins.map((plugin) => [plugin.manifest.id, plugin]))
    const intents = this.activationIntents
    intents.clear()
    await Promise.all(
      plugins.map(async ({ manifest: { id } }) => {
        const { intent } = await this.getPluginLifecycleState(id)
        // A lifecycle update published during this read already owns the newer intent.
        if (!intents.has(id)) intents.set(id, intent)
      })
    )

    if (getPluginManagerRuntime().instance === this) {
      const { bindLazySlashCommands } = await import("@/lib/slash-commands/registry")
      if (getPluginManagerRuntime().instance !== this || this.bootCancelled) return
      this.slashCatalog?.dispose()
      this.slashCatalog = bindLazySlashCommands(() => this.lazySlashCommands(intents))
    }
    const candidateIds = new Set(
      plugins
        .filter(
          (plugin) =>
            plugin.status === "installed" &&
            intents.get(plugin.manifest.id) !== "disabled" &&
            ((intents.get(plugin.manifest.id) === "enabled" &&
              !this.startsOnItsEvents(plugin.manifest)) ||
              this.config.autoEnable ||
              (this.shouldActivateOnStartup(plugin.manifest) && this.isInStartupScope(plugin))) &&
            // Preflight both the plugin and every required dependency. A
            // compatible parent with a host-blocked dependency must remain
            // installed/visible instead of being reported as a load failure.
            !this.isAutomaticActivationBlocked(plugin, pluginsById, intents)
        )
        .map((plugin) => plugin.manifest.id)
    )
    if (candidateIds.size === 0) return

    // Resolve a dependency-respecting enable order over the whole known set so a
    // candidate's required dependency is enabled before it. Blocked / cyclic
    // candidates are surfaced as diagnostics and skipped.
    const { layers, blocked, cycles, degraded } = resolveLoadOrder(this.buildLoadOrderInputs())

    for (const [id, reasons] of blocked) {
      if (candidateIds.has(id)) this.recordDependencyDiagnostics(id, reasons)
    }
    for (const cycle of cycles) {
      for (const id of cycle) {
        if (!candidateIds.has(id)) continue
        this.recordDependencyDiagnostics(
          id,
          cycle
            .filter((other) => other !== id)
            .map((other) => ({ kind: "cycle", dependencyId: other, constraint: "*" }))
        )
      }
    }
    for (const [id, unmet] of degraded) {
      if (!candidateIds.has(id)) continue
      for (const depId of unmet) {
        recordPluginPointDiagnostic(id, {
          code: "plugin.dependency.optional-degraded",
          severity: "warning",
          pointKind: "runtime",
          pointId: depId,
          message: `Optional dependency "${depId}" is unavailable; "${id}" runs with reduced functionality.`,
        })
      }
    }

    // Enable layer-by-layer: every plugin in a layer has its required deps in
    // earlier layers, so a layer's members enable CONCURRENTLY (bounded) while
    // dependency edges are still respected. A per-plugin failure is logged and
    // never aborts the layer or the cold start.
    const limit = this.config.maxLoadConcurrency ?? DEFAULT_MAX_LOAD_CONCURRENCY
    // ADR-0260 D6: a plugin with a recent suspicion enables after the rest of
    // its layer, one at a time, so a repeat failure names only it.
    const restore = async (id: string) => {
      if (this.bootCancelled) return
      try {
        await this.enablePlugin(id, "startup")
      } catch (error) {
        if (error instanceof PluginStartupHeldError) return
        loggers.manager.error(`Failed to restore plugin ${id}:`, error)
      }
    }
    beginPluginI18nBatch()
    try {
      for (const layer of layers) {
        const candidates = layer.filter((id) => candidateIds.has(id))
        const alone = candidates.filter((id) => this.activatesAlone(id))
        await runWithConcurrency(
          candidates.filter((id) => !alone.includes(id)),
          limit,
          restore
        )
        for (const id of alone) await restore(id)
      }
    } finally {
      endPluginI18nBatch()
    }
  }

  // ===========================================================================
  // Plugin Discovery
  // ===========================================================================

  /** Preserve verified executable contributions during a metadata-only rescan. */
  private hydrateDiscoveredManifest(manifest: PluginManifest, path: string): PluginManifest {
    const current = usePluginStore.getState().plugins[manifest.id]
    const definition = this.loader.getDefinition(manifest.id)
    if (
      !definition?.manifest ||
      current?.path !== path ||
      current.manifest.version !== manifest.version ||
      findPluginManifestParityIssues(manifest, definition.manifest).length > 0
    )
      return manifest
    return this.hydrateManifestContributions(manifest, definition.manifest)
  }

  private hydrateManifestContributions(
    packaged: PluginManifest,
    moduleManifest: PluginManifest
  ): PluginManifest {
    const contributions = Object.fromEntries(
      PLUGIN_MANIFEST_CONTRIBUTIONS.map(({ field }) => [
        field,
        moduleManifest[field as keyof PluginManifest],
      ]).filter(([, value]) => value !== undefined)
    )
    return { ...packaged, ...contributions }
  }

  /** Keep the browser UI canonical; a seeded Node runtime is a disk companion, not another UI install. */
  private async isBundledRuntimeCompanion(
    manifest: PluginManifest,
    diskPath: string
  ): Promise<boolean> {
    const builtin = getBrowserBuiltinRegistryEntry(manifest.id)
    if (!builtin || !manifest.nodeRuntime) return false
    const current = usePluginStore.getState().plugins[manifest.id]
    const runtime = builtin.manifest.nodeRuntime
    if (
      !runtime ||
      current?.source !== "builtin" ||
      current.path !== builtin.path ||
      manifest.type !== "frontend" ||
      manifest.version !== builtin.manifest.version ||
      manifest.nodeRuntime.directory !== runtime.directory ||
      manifest.nodeRuntime.entry !== runtime.entry
    )
      return false
    return (await this.bundledInstallation(manifest, diskPath)) === "verified"
  }

  private async bundledInstallation(
    manifest: PluginManifest,
    diskPath: string
  ): Promise<"verified" | "blocked" | "unmanaged"> {
    const shipped = Object.values(stagedPluginCatalog.entries).find(
      (entry) => entry.id === manifest.id
    )
    if (!shipped || shipped.version !== manifest.version) return "unmanaged"
    const normalize = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "")
    if (
      !this.config.pluginDirectory ||
      normalize(diskPath) !== `${normalize(this.config.pluginDirectory)}/${manifest.id}`
    )
      return "unmanaged"
    try {
      const { getInstallOrigin } = await import("@/lib/db/plugin-install-origins")
      const origin = await getInstallOrigin(manifest.id)
      if (origin?.origin.kind !== "builtin" || origin.version !== shipped.version)
        return "unmanaged"
    } catch {
      // Without installer provenance this remains an ordinary local discovery.
      return "unmanaged"
    }
    if (usePluginStore.getState().removedPlugins?.[manifest.id]) return "blocked"
    try {
      const owned = await invoke<boolean>("plugin_verify_installed_inventory", {
        pluginId: manifest.id,
        expectedFiles: shipped.files,
      })
      return owned === true ? "verified" : "unmanaged"
    } catch (error) {
      loggers.manager.warn(`Bundled inventory check failed for ${manifest.id}`, error)
      return "blocked"
    }
  }

  private async bundledPythonStatus(manifest: PluginManifest, diskPath: string) {
    if (manifest.type !== "python" || this.runtimeProfile !== "tauri") return "unmanaged"
    return this.bundledInstallation(manifest, diskPath)
  }

  async scanPlugins(): Promise<DiscoveredPlugin[]> {
    if (this.runtimeProfile === "headless" && this.config.externalOnly) return []
    // Browser AND mobile discover built-ins from the static registry; only the
    // Tauri shell additionally scans the on-disk plugin directory below.
    if (this.runtimeProfile !== "tauri") {
      return this.scanBrowserBuiltins()
    }

    // Built-in plugins are statically bundled into the renderer (see
    // `browser-builtin-registry.ts`) — they are not present in the on-disk
    // plugin directory, so the desktop shell must discover them through the
    // same registry walk the browser profile uses. Run it first so a failed
    // directory scan below still leaves the built-ins discovered.
    const discovered: DiscoveredPlugin[] = await this.scanBrowserBuiltins()
    const store = usePluginStore.getState()
    // Collected, then written once — see `persistDiscoveredPluginRows`.
    const pendingRows: Array<{ manifest: PluginManifest; source: PluginSource; path: string }> = []

    try {
      // Scan local plugin directory via Tauri
      const localPlugins = await invoke<
        Array<{
          manifest: PluginManifest
          path: string
          source?: PluginSource
          installRootKind?: PluginInstallRootKind
        }>
      >("plugin_scan_directory", {
        directory: this.config.pluginDirectory,
      })

      for (const entry of localPlugins) {
        const { path } = entry
        if (await this.isBundledRuntimeCompanion(entry.manifest, path)) continue
        const manifest = this.hydrateDiscoveredManifest(entry.manifest, path)
        const validation = validatePluginManifest(manifest, {
          governanceMode: this.pluginPointGovernanceMode,
        })
        if (!validation.valid) {
          loggers.manager.warn(
            `Invalid plugin manifest at ${path}:`,
            validation.diagnostics || validation.errors
          )
          continue
        }

        const compatibility = this.applyCompatibilityPolicy(manifest, `scan:${path}`)
        if (compatibility.blocked) {
          continue
        }

        const capabilityContractDiagnostics = this.extractCapabilityContractDiagnostics(
          validation.diagnostics || []
        )

        const bundled = await this.bundledPythonStatus(manifest, path)
        if (bundled === "blocked") continue
        if (bundled === "unmanaged" && !(await this.verifyPluginSignature(path, manifest.id))) {
          loggers.manager.warn(`Signature verification failed for plugin ${manifest.id}`)
          continue
        }

        const existing = store.plugins[manifest.id]
        const projection = this.buildDiscoveryProjection(
          manifest,
          path,
          bundled === "verified" ? "builtin" : entry.source || "local",
          [...capabilityContractDiagnostics, ...compatibility.diagnostics],
          this.collectObservedSources(existing),
          entry.installRootKind
        )

        store.discoverPlugin(manifest, projection.source, path, {
          installRootKind: projection.installRootKind,
          compatibilityDiagnostics: projection.compatibilityDiagnostics,
          descriptor: projection.descriptor,
        })

        if (!existing) {
          await store.installPlugin(manifest.id)
        }

        pendingRows.push({ manifest, source: projection.source, path })

        this.registerPluginPermissions(manifest.id, manifest.permissions || [])

        discovered.push({
          manifest,
          path,
          source: projection.source,
          descriptor: projection.descriptor,
        })
      }
    } catch (error) {
      loggers.manager.error("Failed to scan plugins:", error)
    }

    await this.persistDiscoveredPluginRows(pendingRows)
    await this.reconcileVscodeExtensionRows()

    return discovered
  }

  /**
   * Bring every installed VS Code extension into the runtime store.
   *
   * They are unpacked into their own install root, which the directory scan
   * above never reads, so their Dexie row is the only record of them. A store
   * that lost its entry (or never had one) is rebuilt from that row; an entry
   * already pointing at the row's path is left alone. One bad row is logged
   * and skipped so the rest still register.
   */
  private async reconcileVscodeExtensionRows(): Promise<void> {
    let rows: PluginRow[]
    try {
      rows = await listPlugins()
    } catch (error) {
      loggers.manager.warn("Failed to read installed VS Code extensions", {
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }
    for (const row of rows) {
      if (row.type !== "vscode-extension" || !row.path) continue
      if (usePluginStore.getState().plugins[row.id]?.path === row.path) continue
      try {
        await this.registerVscodeExtension(
          row.manifest as unknown as PluginManifest,
          row.path,
          row.source
        )
      } catch (error) {
        loggers.manager.warn(`[plugin:${row.id}] installed VS Code extension did not register`, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  /**
   * Mirror a freshly-discovered plugin into the Dexie `plugins` table — the
   * single source of truth the /plugins Library (`usePlugins` → `listPlugins`)
   * and the marketplace "Built-in" section (`useBuiltinPluginEntries` →
   * `listPluginsBySource("builtin")`) both read.
   *
   * `store.discoverPlugin` / `store.installPlugin` only mutate the in-memory
   * Zustand store (localStorage-persisted); without this write, built-in and
   * marketplace plugins are discovered into the runtime but never reach the
   * Dexie-backed UI surfaces, so both render empty.
   *
   * `upsertPlugin` preserves the existing row's status / enabled / config when
   * those aren't supplied, so re-discovery on every launch is idempotent and
   * never clobbers the user's enable state. Non-fatal: a Dexie hiccup must not
   * abort discovery, so a failure is logged and kept for
   * {@link assertPluginRecorded}, which a package change asks.
   */
  private async persistDiscoveredPluginRow(
    manifest: PluginManifest,
    source: PluginSource,
    path: string
  ): Promise<void> {
    const draft = this.buildDiscoveredPluginDraft(manifest, source, path)
    try {
      await upsertPlugin(draft)
      this.unsavedRows.delete(draft.id)
    } catch (error) {
      this.unsavedRows.set(draft.id, error)
      loggers.manager.warn(`[plugin:${manifest.id}] failed to persist discovery row to Dexie`, {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * Persist a whole discovery pass in ONE Dexie transaction.
   *
   * `persistDiscoveredPluginRow` per plugin meant one transaction — and so one
   * `/plugins` live-query wake-up and one full re-filter/re-sort of the Library
   * list — per built-in. On a ~50-plugin install that is ~50 renders during
   * boot, which is what made the list visibly grow and reshuffle. `upsertPlugins`
   * additionally skips rows whose content did not change, so a warm start writes
   * nothing at all.
   */
  private async persistDiscoveredPluginRows(
    entries: ReadonlyArray<{ manifest: PluginManifest; source: PluginSource; path: string }>
  ): Promise<void> {
    if (this.mirroredCatalog || entries.length === 0) return
    const drafts: PluginDraft[] = entries.map((entry) =>
      this.buildDiscoveredPluginDraft(entry.manifest, entry.source, entry.path)
    )
    try {
      await upsertPlugins(drafts)
      for (const { id } of drafts) this.unsavedRows.delete(id)
    } catch (error) {
      for (const { id } of drafts) this.unsavedRows.set(id, error)
      loggers.manager.warn("[manager] failed to persist discovery rows to Dexie", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * Throw unless the runtime entry and the saved row both describe `version`
   * of the plugin, as every package change must leave them (ADR-0258, clause
   * 4). Discovery itself goes on without a row it could not save.
   */
  async assertPluginRecorded(pluginId: string, version: string): Promise<void> {
    const registered = usePluginStore.getState().plugins[pluginId]?.manifest.version
    if (registered !== version) {
      throw new Error(
        `Discovery did not register ${pluginId}@${version} (it holds ${registered ?? "none"})`
      )
    }
    // A mirror's rows are the Host's; nothing here writes them.
    if (this.mirroredCatalog) return
    const row = await getPlugin(pluginId)
    if (row?.version === version) return
    const cause = this.unsavedRows.get(pluginId)
    throw new Error(
      `The record of ${pluginId}@${version} was not saved` +
        (cause === undefined ? "" : `: ${cause instanceof Error ? cause.message : String(cause)}`),
      { cause }
    )
  }

  /**
   * Refuse a package this host's discovery would refuse, before it replaces one
   * that works. What only the files can show (a signature) is not checked here.
   */
  assertPackageAccepted(manifest: PluginManifest, context: string): void {
    const validation = validatePluginManifest(manifest, {
      governanceMode: this.pluginPointGovernanceMode,
    })
    if (!validation.valid) {
      throw new Error(`Invalid plugin manifest: ${validation.errors.join(", ")}`)
    }
    const compatibility = this.applyCompatibilityPolicy(manifest, context)
    if (!compatibility.blocked) return
    const reasons = compatibility.diagnostics
      .filter((item) => item.severity === "error")
      .map((item) => `${item.code}: ${item.message}`)
    throw new Error(`The plugin is incompatible with this host: ${reasons.join("; ")}`)
  }

  private buildDiscoveredPluginDraft(
    manifest: PluginManifest,
    source: PluginSource,
    path: string
  ): PluginDraft {
    // Some manifests carry LIVE runtime objects with function members — e.g.
    // agent-team-examples' `sharedMemoryAdapters[].write/read/…`. IndexedDB's
    // structured-clone algorithm rejects functions with DataCloneError, so the
    // whole row fails to persist and the plugin never reaches the Dexie-backed
    // UI. Strip to a clone-safe projection first. The live manifest (functions
    // intact) is rebuilt fresh from the module on every discovery and is what
    // enable-time registration reads; the persisted row is metadata-only.
    // Discovery never writes `status` or `enabled`: the row keeps what the
    // lifecycle last recorded, so a rescan cannot report a running plugin off.
    const serializableManifest = toClonableManifest(manifest)
    return {
      id: serializableManifest.id,
      name: serializableManifest.name,
      version: serializableManifest.version,
      type: (serializableManifest.type as string) || "frontend",
      source,
      path,
      manifest: serializableManifest as unknown as Record<string, unknown>,
      capabilities: Array.isArray(serializableManifest.capabilities)
        ? [...serializableManifest.capabilities]
        : [],
    }
  }

  private async scanBrowserBuiltins(): Promise<DiscoveredPlugin[]> {
    const discovered: DiscoveredPlugin[] = []
    const store = usePluginStore.getState()
    // Collected, then written once — see `persistDiscoveredPluginRows`.
    const pendingRows: Array<{ manifest: PluginManifest; source: PluginSource; path: string }> = []
    const batchItems: Array<{
      manifest: PluginManifest
      source: PluginSource
      path: string
      options: {
        installRootKind: "builtin"
        compatibilityDiagnostics: ReturnType<
          PluginManager["buildDiscoveryProjection"]
        >["compatibilityDiagnostics"]
        descriptor: ReturnType<PluginManager["buildDiscoveryProjection"]>["descriptor"]
      }
      autoInstall: boolean
    }> = []
    const canBatch = typeof store.discoverPluginsBatch === "function"

    for (const entry of getBrowserBuiltinRegistry()) {
      const manifest = this.hydrateDiscoveredManifest(entry.manifest, entry.path)
      const current = store.plugins[manifest.id]
      if (store.removedPlugins?.[manifest.id] || (current && current.source !== "builtin")) continue
      const validation = validatePluginManifest(manifest, {
        governanceMode: this.pluginPointGovernanceMode,
      })
      if (!validation.valid) {
        loggers.manager.warn(
          `Invalid browser builtin manifest for ${manifest.id}:`,
          validation.diagnostics || validation.errors
        )
        continue
      }

      const compatibility = this.applyCompatibilityPolicy(manifest, `browser:${manifest.id}`)
      const capabilityContractDiagnostics = this.extractCapabilityContractDiagnostics(
        validation.diagnostics || []
      )
      const runtimeDiagnostics = [
        ...entry.compatibilityDiagnostics,
        ...this.collectRuntimeProfileDiagnostics(manifest),
      ]

      const existing = store.plugins[manifest.id]
      const projection = this.buildDiscoveryProjection(
        manifest,
        entry.path,
        "builtin",
        [...capabilityContractDiagnostics, ...compatibility.diagnostics, ...runtimeDiagnostics],
        this.collectObservedSources(existing),
        "builtin"
      )

      if (canBatch) {
        batchItems.push({
          manifest,
          source: "builtin",
          path: entry.path,
          options: {
            installRootKind: "builtin",
            compatibilityDiagnostics: projection.compatibilityDiagnostics,
            descriptor: projection.descriptor,
          },
          autoInstall: !existing,
        })
      } else {
        store.discoverPlugin(manifest, "builtin", entry.path, {
          installRootKind: "builtin",
          compatibilityDiagnostics: projection.compatibilityDiagnostics,
          descriptor: projection.descriptor,
        })

        if (!existing) {
          await store.installPlugin(manifest.id)
        }
      }

      pendingRows.push({ manifest, source: "builtin", path: entry.path })

      this.registerPluginPermissions(manifest.id, manifest.permissions || [])

      discovered.push({
        manifest,
        path: entry.path,
        source: "builtin",
        descriptor: projection.descriptor,
      })
    }

    if (canBatch && batchItems.length > 0) {
      store.discoverPluginsBatch(batchItems)
    }

    await this.persistDiscoveredPluginRows(pendingRows)

    return discovered
  }

  /**
   * Register a single on-disk plugin (its full manifest + directory) into the
   * store, mirroring one iteration of the desktop's `scanPlugins` disk loop.
   * Used by the CLI host (`cli/src/plugin/host.ts`), which discovers
   * `~/.cognia/plugins/<id>` in Node — the desktop's Tauri `plugin_scan_directory`
   * path doesn't run there. Idempotent: re-registering an existing id refreshes
   * its discovery projection without re-installing. Signature enforcement is left
   * to `loadPlugin` (the CLI disables it by policy for in-tree-style plugins).
   */
  async registerDiskPlugin(manifest: PluginManifest, dir: string): Promise<void> {
    const store = usePluginStore.getState()

    const validation = validatePluginManifest(manifest, {
      governanceMode: this.pluginPointGovernanceMode,
    })
    if (!validation.valid) {
      throw new Error(`Invalid plugin manifest: ${(validation.errors || []).join(", ")}`)
    }

    const compatibility = this.applyCompatibilityPolicy(manifest, `disk:${manifest.id}`)
    const capabilityContractDiagnostics = this.extractCapabilityContractDiagnostics(
      validation.diagnostics || []
    )
    const runtimeDiagnostics = this.collectRuntimeProfileDiagnostics(manifest)

    const existing = store.plugins[manifest.id]
    const projection = this.buildDiscoveryProjection(
      manifest,
      dir,
      "local",
      [...capabilityContractDiagnostics, ...compatibility.diagnostics, ...runtimeDiagnostics],
      this.collectObservedSources(existing)
    )

    store.discoverPlugin(manifest, projection.source, dir, {
      installRootKind: projection.installRootKind,
      compatibilityDiagnostics: projection.compatibilityDiagnostics,
      descriptor: projection.descriptor,
    })

    if (!existing) {
      await store.installPlugin(manifest.id)
    }

    await this.persistDiscoveredPluginRow(manifest, projection.source, dir)
    if (!existing) {
      await recordInstallOrigin({
        pluginId: manifest.id,
        version: manifest.version,
        origin: { kind: "local", via: "disk" },
      })
    }

    this.registerPluginPermissions(manifest.id, manifest.permissions || [])
  }

  /**
   * Register a VS Code extension the host unpacked into the extension install
   * root (`plugin_vscode_install_vsix*`). No directory scan reads that root, so
   * without this an installed extension had a Library row and no runtime
   * entry, and enabling it failed with "Plugin not found". Idempotent: an
   * existing entry is refreshed in place, never re-installed.
   */
  async registerVscodeExtension(
    manifest: PluginManifest,
    path: string,
    /** A runtime source, or a row's `source` column; anything else reads as local. */
    source: PluginSource | string
  ): Promise<void> {
    if (manifest.type !== "vscode-extension") {
      throw new Error(`${manifest.id} is not a VS Code extension`)
    }
    const store = usePluginStore.getState()
    const validation = validatePluginManifest(manifest, {
      governanceMode: this.pluginPointGovernanceMode,
    })
    if (!validation.valid) {
      throw new Error(`Invalid plugin manifest: ${(validation.errors || []).join(", ")}`)
    }
    const compatibility = this.applyCompatibilityPolicy(manifest, `vscode:${manifest.id}`)
    if (compatibility.blocked) {
      const messages = compatibility.diagnostics
        .filter((item) => item.severity === "error")
        .map((item) => `${item.code}: ${item.message}`)
      throw new Error(`Incompatible plugin manifest: ${messages.join("; ")}`)
    }
    const capabilityContractDiagnostics = this.extractCapabilityContractDiagnostics(
      validation.diagnostics || []
    )

    const existing = store.plugins[manifest.id]
    const projection = this.buildDiscoveryProjection(
      manifest,
      path,
      PLUGIN_SOURCES.has(source as PluginSource) ? (source as PluginSource) : "local",
      [...capabilityContractDiagnostics, ...compatibility.diagnostics],
      this.collectObservedSources(existing)
    )
    // The bytes under this path may be new; a cached verdict described the old ones.
    getPluginSignatureVerifier().clearCache(path)
    store.discoverPlugin(manifest, projection.source, path, {
      installRootKind: projection.installRootKind,
      compatibilityDiagnostics: projection.compatibilityDiagnostics,
      descriptor: projection.descriptor,
    })
    if (!existing) await store.installPlugin(manifest.id)
    this.registerPluginPermissions(manifest.id, manifest.permissions || [])
  }

  /**
   * Put a plugin's store entry back to what it was before a package
   * replacement that is being undone, or drop it when there was none.
   *
   * Metadata only. The replacement stopped the runtime before it started, so
   * the entry comes back as installed; restarting it is the caller's job, and
   * a torn-down runtime is never resurrected from a snapshot.
   */
  async restorePluginEntry(pluginId: string, previous: Plugin | undefined): Promise<void> {
    const store = usePluginStore.getState()
    if (previous) {
      const restored: Plugin = RUNTIME_ENTRY_STATUSES.has(previous.status)
        ? {
            ...previous,
            status: "installed",
            hooks: undefined,
            tools: undefined,
            components: undefined,
            modes: undefined,
            commands: undefined,
            enabledAt: undefined,
          }
        : previous
      usePluginStore.setState((state) => ({
        plugins: { ...state.plugins, [pluginId]: restored },
      }))
      getPluginSignatureVerifier().clearCache(previous.path)
      this.registerPluginPermissions(pluginId, previous.manifest.permissions || [])
      return
    }
    if (!store.plugins[pluginId]) return
    await store.uninstallPlugin(pluginId, {
      skipFileRemoval: true,
      viaManager: false,
      rememberRemoval: false,
    })
    getPermissionGuard().unregisterPlugin(pluginId)
  }

  // ===========================================================================
  // Plugin Lifecycle
  // ===========================================================================

  async installPlugin(
    source: string,
    options?: {
      type?: "local" | "git" | "marketplace"
      name?: string
    }
  ): Promise<Plugin> {
    const type = options?.type || "local"
    if (type === "git") {
      const { parseGithubPluginRef } = await import("@/lib/plugin/package/github-source")
      const ref = parseGithubPluginRef(source)
      return this.installPluginFromGithub(`${ref.owner}/${ref.repo}`, ref.ref, ref.subdir)
    }
    if (type === "marketplace") {
      const { getPluginMarketplace } = await import("../package/marketplace")
      const result = await getPluginMarketplace().installPlugin(source)
      if (!result.success) throw new Error(`Failed to install plugin: ${result.error}`)
      const plugin = usePluginStore.getState().plugins[source]
      if (!plugin) throw new Error(`Installed plugin was not registered: ${source}`)
      return plugin
    }
    if (/\.zip$/i.test(source)) return this.installPluginBundleFromLocalFile(source)
    const installed = await this.installStagedBundle(
      () =>
        invoke<StagedBackendInstallResult>("plugin_stage_from_directory", { sourceDir: source }),
      "local",
      undefined,
      true
    )
    await recordInstallOrigin({
      pluginId: installed.plugin.manifest.id,
      version: installed.plugin.manifest.version,
      origin: { kind: "local", via: "directory" },
    })
    return installed.plugin
  }

  /**
   * Register a plugin that a Tauri backend command has already unpacked to
   * disk (`plugin_install`, `plugin_install_from_github`, …). Runs manifest
   * validation, compatibility + signature checks, store discovery/install,
   * verification recording, and permission registration — the shared tail
   * every backend install path needs so the in-memory store stays the
   * single UI-facing authority. Throws on any failure; the caller owns the
   * surrounding try/catch + `performInstallRollback`.
   */
  private async registerBackendInstall(
    result: {
      manifest: PluginManifest
      path: string
      source?: PluginSource
      installRootKind?: PluginInstallRootKind
    },
    type: "local" | "git" | "marketplace",
    txn: InstallTransactionState,
    grantDecision?: WasmCapabilityGrantDecision,
    initialConfig?: Record<string, unknown>
  ): Promise<Plugin> {
    const store = usePluginStore.getState()
    txn.pluginId = result.manifest.id
    txn.pluginPath = result.path
    txn.manifest = result.manifest
    txn.stepsCompleted.backendInstall = true

    const validation = validatePluginManifest(result.manifest, {
      governanceMode: this.pluginPointGovernanceMode,
    })
    if (!validation.valid) {
      throw new Error(`Invalid plugin manifest: ${validation.errors.join(", ")}`)
    }

    const compatibility = this.applyCompatibilityPolicy(result.manifest, `install:${type}`)
    if (compatibility.blocked) {
      const messages = compatibility.diagnostics
        .filter((item) => item.severity === "error")
        .map((item) => `${item.code}: ${item.message}`)
      throw new Error(`Incompatible plugin manifest: ${messages.join("; ")}`)
    }

    const capabilityContractDiagnostics = this.extractCapabilityContractDiagnostics(
      validation.diagnostics || []
    )

    // A replaced package must not inherit a cached refusal from its previous
    // bytes. Verification now reads the receipt committed with this package.
    getPluginSignatureVerifier().clearCache(result.path)
    if (!(await this.verifyPluginSignature(result.path, result.manifest.id))) {
      throw new Error(`Signature verification failed for plugin ${result.manifest.id}`)
    }

    if (!getPluginSignatureVerifier().getConfig().requireSignatures) {
      recordSilentFailure(
        result.manifest.id,
        {
          site: "marketplace.signatureBypass",
          message: "Installed while strict signature enforcement is disabled",
          expected: false,
        },
        new Error("Strict signature enforcement is disabled")
      )
    }

    const projection = this.buildDiscoveryProjection(
      result.manifest,
      result.path,
      result.source || (type as PluginSource),
      [...capabilityContractDiagnostics, ...compatibility.diagnostics],
      this.collectObservedSources(store.plugins[result.manifest.id]),
      result.installRootKind
    )

    // Register with store
    store.discoverPlugin(result.manifest, projection.source, result.path, {
      installRootKind: projection.installRootKind,
      compatibilityDiagnostics: projection.compatibilityDiagnostics,
      descriptor: projection.descriptor,
    })
    txn.stepsCompleted.storeDiscovery = true

    await store.installPlugin(result.manifest.id)
    txn.stepsCompleted.storeInstall = true

    const draft = await this.buildDiscoveredPluginDraft(
      result.manifest,
      projection.source,
      result.path
    )
    if (!draft) throw new Error("Failed to prepare installed plugin metadata")
    // Secrets entered before installing go to the keychain like any other save.
    const savedConfig =
      initialConfig === undefined
        ? undefined
        : await externalizePluginConfigSecrets(result.manifest.id, result.manifest, initialConfig)
    await upsertPlugin({
      ...draft,
      ...(savedConfig !== undefined ? { config: savedConfig } : {}),
    })
    if (savedConfig !== undefined) store.setPluginConfig(result.manifest.id, savedConfig)

    this.recordPluginVerification(result.manifest.id, {
      status: "installed",
      action: "install",
      stage: "installation",
      successful: true,
      resolvedVersion: result.manifest.version,
    })

    try {
      // A reinstall or update keeps what the person decided about the
      // plugin's permissions; registration lays it over the manifest.
      await loadPermissionDecisions(result.manifest.id)
      this.registerPluginPermissions(result.manifest.id, result.manifest.permissions || [])
      txn.stepsCompleted.permissionRegistration = true
    } catch (error) {
      // Permission registration is normally infallible (in-memory map +
      // Dexie write); surface it explicitly so a misconfigured permission
      // table doesn't silently leave the plugin half-armed.
      throw new Error(
        `Permission registration failed: ${error instanceof Error ? error.message : String(error)}`
      )
    }

    if (grantDecision)
      await applyWasmCapabilityGrant(grantDecision, {
        offeredPermissions: result.manifest.permissions ?? [],
      })

    if (result.manifest.type === "wasm") {
      txn.wasmPreloadGeneration = await this.preloadWasmComponent(result.manifest, result.path)
    }

    return store.plugins[result.manifest.id]
  }

  /**
   * Install a build-free plugin straight from a public GitHub repo. The
   * Rust `plugin_install_from_github` command downloads the repo tarball,
   * validates the manifest + entry artifacts, and unpacks it; we then run
   * the shared `registerBackendInstall` tail and persist the README /
   * LICENSE / source metadata onto the Dexie row for the detail UI.
   *
   * Tauri-only — the caller (GitHub install dialog) gates on
   * `canUseTauriInvoke()`.
   */
  async installPluginFromGithub(
    repo: string,
    gitRef?: string,
    subdir?: string,
    generatedFiles: Record<string, string> = {},
    provenance?: {
      viaCogpack?: CogpackProvenance
      config?: Record<string, unknown>
      /** Stops the install before its commit; a committed install is not undone. */
      signal?: AbortSignal
    }
  ): Promise<Plugin> {
    // Pin before downloading (ADR-0209). The preview path already hands us a
    // commit; any other caller's branch or tag is resolved here, so the origin
    // recorded below names exactly what was installed.
    if (!isFullCommitSha(gitRef)) {
      const [owner, name] = repo.split("/")
      if (!owner || !name) throw new Error(`Invalid GitHub repository: ${repo}`)
      const { resolveGithubCommit } = await import("@/lib/plugin/package/github-source")
      const pinned = await resolveGithubCommit({ owner, repo: name, ref: gitRef, subdir })
      gitRef = pinned.ref
    }
    const { plugin, result } = await this.installStagedBundle(
      () =>
        invoke<
          StagedBackendInstallResult & {
            readme?: string | null
            licenseText?: string | null
            repo: string
            gitRef: string
          }
        >("plugin_install_from_github", {
          repo,
          gitRef,
          subdir,
          generatedFiles,
          deferCommit: true,
        }),
      "git",
      undefined,
      false,
      provenance?.config,
      undefined,
      provenance?.signal
    )
    // Descriptive source metadata is not part of package activation.
    const { recordGithubInstall } = await import("@/lib/plugin/origin/github-install-record")
    await recordGithubInstall(result, { subdir, viaCogpack: provenance?.viaCogpack })
    return plugin
  }

  /**
   * Undo whichever steps of `installPlugin` completed before a later
   * step threw. Best-effort and idempotent — individual cleanup
   * failures are logged but don't prevent the remaining steps from
   * running, because the goal is to leave the system as close to its
   * pre-install state as possible even when the host is partly
   * misbehaving.
   *
   * Dispatches a `plugin:error` event so the UI sees a single toast
   * for the failure instead of having to inspect the catch site.
   */
  private async performInstallRollback(
    txn: InstallTransactionState,
    reason: string
  ): Promise<void> {
    const store = usePluginStore.getState()
    const pluginId = txn.pluginId
    const pluginName = txn.manifest?.name

    if (txn.stepsCompleted.permissionRegistration && pluginId) {
      try {
        await this.revokePluginPermissions(pluginId, txn.manifest?.permissions || [])
        getPermissionGuard().unregisterPlugin(pluginId)
      } catch (err) {
        loggers.manager.warn(`[plugin:${pluginId}] rollback: revoke permissions failed`, err)
      }
    }

    if (pluginId && txn.manifest?.type === "wasm") {
      try {
        await clearWasmCapabilityGrant(pluginId)
      } catch (err) {
        loggers.manager.warn(`[plugin:${pluginId}] rollback: clear WASM grant failed`, err)
      }
    }

    if (txn.stepsCompleted.permissionRegistration && pluginId) {
      // The rolled-back install leaves the plugin uninstalled; its review
      // decisions go with it, as on uninstall.
      try {
        await forgetPermissionDecisions(pluginId)
      } catch (err) {
        loggers.manager.warn(
          `[plugin:${pluginId}] rollback: forget permission decisions failed`,
          err
        )
      }
    }

    if (
      (txn.stepsCompleted.storeDiscovery || txn.stepsCompleted.storeInstall) &&
      pluginId &&
      store.plugins[pluginId]
    ) {
      try {
        await store.uninstallPlugin(pluginId, {
          skipFileRemoval: true,
          viaManager: false,
          rememberRemoval: false,
        })
        if (this.freshInstallRollbacks.has(pluginId)) {
          releaseAuthProviderOwnership(pluginId)
          this.freshInstallRollbacks.delete(pluginId)
        }
      } catch (err) {
        loggers.manager.warn(`[plugin:${pluginId}] rollback: store cleanup failed`, err)
      }
    }

    if (txn.stepsCompleted.backendInstall && pluginId && txn.pluginPath) {
      try {
        await invoke("plugin_uninstall", {
          pluginId,
        })
      } catch (err) {
        loggers.manager.warn(`[plugin:${pluginId}] rollback: backend uninstall failed`, err)
        dispatchPluginError({
          pluginId,
          pluginName,
          stage: "install-rollback",
          message: err instanceof Error ? err.message : String(err),
          severity: "error",
          recoverable: false,
        })
      }
    }

    if (pluginId) {
      dispatchPluginError({
        pluginId,
        pluginName,
        stage: "install",
        message: reason,
        severity: "error",
        recoverable: true,
      })
    }
  }

  /**
   * Public install-rollback hook for callers that succeeded at
   * `manager.installPlugin` but then failed at a later step (e.g.
   * `runMarketplaceInstall` persisting plugin config). Idempotent —
   * safe to call even if the plugin already isn't there. The intended
   * caller is `lib/plugin/marketplace/install-flow.ts`.
   */
  async rollbackInstallation(pluginId: string, reason: string): Promise<void> {
    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]
    if (!plugin) {
      // Nothing to roll back. Still fire the error so the UI knows.
      dispatchPluginError({
        pluginId,
        stage: "install",
        message: reason,
        severity: "error",
        recoverable: true,
      })
      return
    }
    await this.performInstallRollback(
      {
        pluginId,
        pluginPath: plugin.path,
        manifest: plugin.manifest,
        stepsCompleted: {
          backendInstall: true,
          storeDiscovery: true,
          storeInstall: true,
          permissionRegistration: true,
        },
      },
      reason
    )
  }

  /** Install a compiled frontend or WASM ZIP through the shared transaction. */
  async installPluginBundleFromLocalFile(
    bundlePath: string,
    grantDecision?: WasmCapabilityGrantDecision,
    options: Pick<LocalInstallArgs, "expectedBundleSha256"> = {},
    config?: Record<string, unknown>
  ): Promise<Plugin> {
    const installed = await this.installStagedBundle(
      () => installPluginBundleFromLocalFile({ bundlePath, ...options, deferCommit: true }),
      "local",
      grantDecision,
      true,
      config
    )
    await recordInstalledPublisher(installed.result)
    await recordInstallOrigin({
      pluginId: installed.plugin.manifest.id,
      version: installed.plugin.manifest.version,
      origin: { kind: "local", via: "disk" },
    })
    return installed.plugin
  }

  /** Install a compiled frontend or WASM URL package, pinned to preview bytes. */
  async installPluginBundleFromUrl(
    args: HttpInstallArgs,
    grantDecision?: WasmCapabilityGrantDecision,
    provenance?: { viaCogpack?: CogpackProvenance; config?: Record<string, unknown> }
  ): Promise<HttpInstallResult> {
    const installed = await this.installStagedBundle(
      () => installPluginBundleFromUrl({ ...args, deferCommit: true }),
      "marketplace",
      grantDecision,
      true,
      provenance?.config
    )
    await recordInstalledPublisher(installed.result)
    await recordInstallOrigin({
      pluginId: installed.result.manifest.id,
      version: installed.result.manifest.version,
      origin: {
        kind: "url",
        bundleUrl: args.bundleUrl,
        sha256: installed.result.bundleSha256,
        ...(args.signatureUrl ? { signatureUrl: args.signatureUrl } : {}),
        ...(args.expectedPublicKeyBase64 ? { publicKey: args.expectedPublicKeyBase64 } : {}),
      },
      viaCogpack: provenance?.viaCogpack,
    })
    return installed.result
  }

  /** Confirm a local ZIP through the same staged transaction as URL installs. */
  async installWasmPluginFromLocalFile(
    bundlePath: string,
    grantDecision?: WasmCapabilityGrantDecision,
    options: Pick<LocalInstallArgs, "expectedBundleSha256"> = {}
  ): Promise<Plugin> {
    const installed = await this.installStagedBundle(
      () => installFromLocalFile({ bundlePath, ...options, deferCommit: true }),
      "local",
      grantDecision
    )
    await recordInstalledPublisher(installed.result)
    await recordInstallOrigin({
      pluginId: installed.result.manifest.id,
      version: installed.result.manifest.version,
      origin: { kind: "local", via: "wasm-file" },
    })
    return installed.plugin
  }

  /** Register signed URL installs with the canonical runtime/store pipeline. */
  async installWasmPluginFromUrl(
    args: HttpInstallArgs,
    grantDecision?: WasmCapabilityGrantDecision,
    provenance?: { viaCogpack?: CogpackProvenance; signal?: AbortSignal }
  ): Promise<HttpInstallResult> {
    const installed = await this.installStagedBundle(
      () => installFromUrl({ ...args, deferCommit: true }),
      "marketplace",
      grantDecision,
      false,
      undefined,
      undefined,
      provenance?.signal
    )
    await recordInstalledPublisher(installed.result)
    await recordInstallOrigin({
      pluginId: installed.result.manifest.id,
      version: installed.result.manifest.version,
      // Pinned by the bytes that were verified, not by the URL, which can
      // start serving something else.
      origin: {
        kind: "url",
        bundleUrl: args.bundleUrl,
        sha256: installed.result.bundleSha256,
        ...(args.signatureUrl ? { signatureUrl: args.signatureUrl } : {}),
        ...(args.expectedPublicKeyBase64 ? { publicKey: args.expectedPublicKeyBase64 } : {}),
      },
      viaCogpack: provenance?.viaCogpack,
    })
    return installed.result
  }

  /** Review the fetched Git package before committing or stopping the old runtime. */
  async installWasmPluginFromGit(
    args: GitInstallArgs,
    review: (staged: GitInstallResult) => Promise<StagedPackageReview | null>,
    options: { signal?: AbortSignal } = {}
  ): Promise<GitInstallResult | null> {
    try {
      const installed = await this.installStagedBundle(
        () => installFromGit({ ...args, deferCommit: true }),
        "git",
        undefined,
        false,
        undefined,
        review,
        options.signal
      )
      await recordInstallOrigin({
        pluginId: installed.result.manifest.id,
        version: installed.result.manifest.version,
        origin: isFullCommitSha(installed.result.resolvedCommit)
          ? {
              kind: "git",
              url: args.repoUrl,
              commit: installed.result.resolvedCommit.toLowerCase(),
            }
          : { kind: "local", via: "unpinned" },
        viaCogpack: args.viaCogpack,
      })
      return installed.result
    } catch (error) {
      if (error instanceof PluginInstallCancelledError) return null
      throw error
    }
  }

  /** Commit a registry package through the same rollback-safe runtime transaction. */
  async installPluginFromRegistry(
    stage: () => Promise<import("../package/marketplace").StagedPluginUpdate>,
    config?: Record<string, unknown>,
    options: {
      signal?: AbortSignal
      /**
       * The caller puts the plugin's data back to a version this package reads
       * before it starts it (a rollback past a data migration). Without it a
       * package older than the data is refused.
       */
      restoresData?: boolean
    } = {}
  ): Promise<Plugin> {
    const installed = await this.installStagedBundle(
      async () => {
        const directory =
          this.config.pluginDirectory || (await invoke<string>("plugin_get_directory"))
        const staged = await stage()
        return {
          manifest: staged.manifest,
          path: `${directory}/${staged.pluginId}`,
          transactionId: staged.transactionId,
          source: "marketplace" as const,
        }
      },
      "marketplace",
      undefined,
      true,
      config,
      undefined,
      options.signal,
      options.restoresData
    )
    return installed.plugin
  }

  private async installStagedBundle<T extends StagedBackendInstallResult>(
    stage: () => Promise<T>,
    source: "local" | "marketplace" | "git",
    grantDecision?: WasmCapabilityGrantDecision,
    allowFrontend = false,
    initialConfig?: Record<string, unknown>,
    reviewStaged?: (staged: T) => Promise<StagedPackageReview | null>,
    /** Cancels until the commit is sent; after that the install finishes or rolls back. */
    signal?: AbortSignal,
    restoresData = false
  ): Promise<{ plugin: Plugin; result: T }> {
    const txn: InstallTransactionState = {
      pluginId: null,
      pluginPath: null,
      manifest: null,
      stepsCompleted: {
        backendInstall: false,
        storeDiscovery: false,
        storeInstall: false,
        permissionRegistration: false,
      },
    }
    let result: T | undefined
    let previous: Plugin | undefined
    let previouslyRemoved = false
    let previousRow: PluginRow | undefined
    let priorGrants: WasmCapabilityGrantDecision | undefined
    let priorDecisions: PluginPermissionRow[] | undefined
    let graphReservation: PluginGraphReservation | undefined
    let committed = false
    let grantsChanged = false
    let runtimeQuiesced = false
    let resumeState: RuntimeResumeState = "stopped"
    // Snapshots a migration takes from here on belong to this install.
    const startedAt = Date.now()
    try {
      throwIfInstallCancelled(signal)
      result = await stage()
      if (!result.transactionId)
        throw new Error("The host did not return a staged install transaction")
      throwIfInstallCancelled(signal)
      if (!allowFrontend && source !== "git" && result.manifest.type !== "wasm")
        throw new Error('The bundle did not declare type: "wasm"')
      if (grantDecision && result.manifest.type !== "wasm") {
        throw new Error("WASM capability grants cannot be applied to a frontend plugin")
      }
      if (grantDecision && grantDecision.pluginId !== result.manifest.id) {
        throw new Error("The capability decision does not match the previewed plugin")
      }
      this.assertPackageAccepted(result.manifest, `install:${source}`)

      if (reviewStaged) {
        if (result.manifest.type !== "wasm")
          throw new Error('The bundle did not declare type: "wasm"')
        const review = await reviewStaged(result)
        if (!review) throw new PluginInstallCancelledError("Capability review cancelled")
        if (review.grant.pluginId !== result.manifest.id) {
          throw new Error("The capability decision does not match the previewed plugin")
        }
        grantDecision = review.grant
        initialConfig = review.config
      }

      const pluginId = result.manifest.id
      graphReservation = this.reservePluginRuntimeGraph(pluginId)
      const store = usePluginStore.getState()
      previous = store.plugins[pluginId]
      const blockedBy = await this.getRuntimeBlockingDependentIds(pluginId)
      if (blockedBy.length > 0) throw new PluginDependencyInUseError(pluginId, blockedBy)
      previouslyRemoved = Boolean(store.removedPlugins?.[pluginId])
      previousRow = await getPlugin(pluginId)
      this.freshInstallRollbacks.delete(pluginId)
      priorGrants = {
        pluginId,
        grantedPermissions: [...getPermissionGuard().getPluginPermissions(pluginId)],
        grantedPreopens: await getGrantedPreopens(pluginId),
      }
      priorDecisions = await snapshotPermissionDecisions(pluginId)
      resumeState = runtimeResumeStateOf(previous?.status)
      // Every replacement entry point shares this gate, including reinstall
      // and a provider whose package is installed but whose service is draining.
      if (previous && this.runtimeServicesEnabled()) {
        await this.quiesceServiceConsumers(pluginId)
      }
      const hadRuntime =
        previous &&
        ["loading", "loaded", "enabling", "enabled", "suspended", "disabled"].includes(
          previous.status
        )
      if (hadRuntime) {
        // A teardown can fail after its resources have already stopped. The
        // rollback still restores that clean old runtime before resuming users.
        runtimeQuiesced = true
        if (resumeState === "enabled" || resumeState === "suspended")
          await this.disablePlugin(pluginId, "transactional-install", { temporary: true })
        await this.unloadPlugin(pluginId, { temporary: true })
      }
      if (this.hasUnresolvedActivationResources(pluginId)) {
        throw new Error(
          "The previous plugin runtime has unresolved resources; recover it before installing"
        )
      }
      const previousVersion = previous?.manifest.version ?? previousRow?.version
      if (
        previousVersion &&
        (previous?.manifest.dexie || previousRow?.manifest?.dexie || result.manifest.dexie)
      ) {
        await baselinePluginMigrationVersion(
          getDb(),
          pluginId,
          Number.parseInt(previousVersion.split(".")[0], 10)
        )
      }
      // Stopped by now, so nothing can migrate the data after this check. A
      // plugin that is switched off would otherwise only fail at its next start.
      if (!restoresData)
        await assertPackageReadsPluginData(() => getDb(), pluginId, result.manifest.version)
      throwIfInstallCancelled(signal)
      // Set before invoking: a lost response can hide a successful host commit.
      committed = true
      await invoke("plugin_commit_staged_update", {
        pluginId,
        transactionId: result.transactionId,
        expectedVersion: result.manifest.version,
      })
      grantsChanged = Boolean(grantDecision)
      const plugin = await this.registerBackendInstall(
        { ...result, source },
        source,
        txn,
        grantDecision,
        initialConfig
      )
      await restoreRuntimeState(this, pluginId, resumeState, "transactional-install")
      await invoke("plugin_finalize_staged_update", {
        pluginId,
        transactionId: result.transactionId,
      })
      if (!previous && !previousRow) this.freshInstallRollbacks.add(pluginId)
      return { plugin: usePluginStore.getState().plugins[pluginId] ?? plugin, result }
    } catch (error) {
      const failures: string[] = []
      const reason = error instanceof Error ? error.message : String(error)
      if (result?.transactionId) {
        const pluginId = result.manifest.id
        // Quiesce any new runtime before the host restores the prior package.
        // If teardown fails, retain its transaction backup for recovery.
        let canRestore = true
        if (txn.stepsCompleted.storeDiscovery) {
          const current = usePluginStore.getState().plugins[pluginId]
          if (
            current &&
            (["loading", "loaded", "enabling", "enabled", "suspended", "disabled"].includes(
              current.status
            ) ||
              this.hasUnresolvedActivationResources(pluginId))
          ) {
            try {
              if (current.status === "enabled" || current.status === "suspended")
                await this.disablePlugin(pluginId, "transactional-install-rollback", {
                  temporary: true,
                })
              await this.unloadPlugin(pluginId, { temporary: true })
              if (this.hasUnresolvedActivationResources(pluginId)) {
                throw new Error("Plugin runtime cleanup was not confirmed")
              }
            } catch (cleanupError) {
              canRestore = false
              failures.push(`runtime cleanup: ${String(cleanupError)}`)
            }
          }
        }
        if (canRestore && txn.wasmPreloadGeneration) {
          try {
            await this.invokeNativeHost("plugin_wasm_unload", {
              pluginId,
              generation: txn.wasmPreloadGeneration,
            })
          } catch (cleanupError) {
            canRestore = false
            failures.push(`WASM preload cleanup: ${String(cleanupError)}`)
          }
        }
        if (canRestore) {
          try {
            await invoke("plugin_discard_staged_update", {
              pluginId,
              transactionId: result.transactionId,
            })
          } catch (rollbackError) {
            canRestore = false
            failures.push(`package rollback: ${String(rollbackError)}`)
          }
        }
        if (
          canRestore &&
          priorDecisions &&
          (committed || grantsChanged || txn.stepsCompleted.permissionRegistration)
        ) {
          // Before the store rollback re-registers the old manifest, so the
          // registration lays the old decisions over it.
          try {
            await restorePermissionDecisions(pluginId, priorDecisions)
          } catch (rollbackError) {
            failures.push(`permission decision rollback: ${String(rollbackError)}`)
          }
        }
        if (canRestore && committed) {
          try {
            const store = usePluginStore.getState()
            if (previous) {
              // Restore package metadata, never resurrect a torn-down runtime.
              const restored: Plugin = runtimeQuiesced
                ? {
                    ...previous,
                    status: "installed",
                    hooks: undefined,
                    tools: undefined,
                    components: undefined,
                    modes: undefined,
                    commands: undefined,
                    enabledAt: undefined,
                  }
                : previous
              usePluginStore.setState((state) => ({
                plugins: { ...state.plugins, [pluginId]: restored },
              }))
              this.registerPluginPermissions(pluginId, previous.manifest.permissions || [])
            } else if (txn.stepsCompleted.storeDiscovery && store.plugins[pluginId]) {
              await store.uninstallPlugin(pluginId, {
                skipFileRemoval: true,
                viaManager: false,
                rememberRemoval: false,
              })
              if (!previousRow) releaseAuthProviderOwnership(pluginId)
              getPermissionGuard().unregisterPlugin(pluginId)
            }
            if (previouslyRemoved) {
              usePluginStore.setState((state) => ({
                removedPlugins: { ...state.removedPlugins, [pluginId]: true },
              }))
            }
          } catch (rollbackError) {
            failures.push(`store rollback: ${String(rollbackError)}`)
          }
          try {
            if (previousRow)
              await upsertPlugin({
                ...previousRow,
                ...(runtimeQuiesced ? { status: "installed" as const, lifecycle: undefined } : {}),
              })
            else await deletePlugin(pluginId)
          } catch (rollbackError) {
            failures.push(`metadata rollback: ${String(rollbackError)}`)
          }
        }
        if (
          canRestore &&
          (committed || grantsChanged || txn.stepsCompleted.permissionRegistration) &&
          priorGrants
        ) {
          try {
            await applyWasmCapabilityGrant(priorGrants)
          } catch (rollbackError) {
            failures.push(`permission rollback: ${String(rollbackError)}`)
          }
        }
        // The new package may have migrated the data before it failed: the
        // snapshot its migration took puts the data back where the restored
        // package can read it. Without one the older package refuses the
        // data, so it is not started and the plugin says why.
        let dataRestored = true
        const previousVersion = previous?.manifest.version ?? previousRow?.version
        if (canRestore && committed && previousVersion) {
          try {
            await restoreDataTakenSince(() => getDb(), pluginId, previousVersion, startedAt)
            assertPluginDataVersion(
              pluginId,
              Number.parseInt(previousVersion.split(".")[0], 10),
              (await getPluginDexieMeta(pluginId))?.appliedMigrationVersion
            )
          } catch (rollbackError) {
            dataRestored = false
            const message =
              rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
            failures.push(`data rollback: ${message}`)
            if (usePluginStore.getState().plugins[pluginId]) {
              usePluginStore.setState((state) => ({
                plugins: {
                  ...state.plugins,
                  [pluginId]: { ...state.plugins[pluginId], status: "error", error: message },
                },
              }))
            }
          }
        }
        if (
          canRestore &&
          dataRestored &&
          runtimeQuiesced &&
          previous &&
          resumeState !== "stopped" &&
          !this.hasUnresolvedActivationResources(pluginId)
        ) {
          try {
            await restoreRuntimeState(this, pluginId, resumeState, "transactional-install-rollback")
          } catch (rollbackError) {
            failures.push(`runtime rollback: ${String(rollbackError)}`)
          }
        }
        if (!(error instanceof PluginInstallCancelledError))
          dispatchPluginError({
            pluginId,
            pluginName: result.manifest.name,
            stage: "install",
            message: reason,
            severity: "error",
            recoverable: failures.length === 0,
          })
      }
      if (
        (error instanceof PluginInstallCancelledError && failures.length === 0) ||
        (!result && error instanceof GitToolchainMissingError)
      )
        throw error
      throw new Error(`Failed to install plugin: ${[reason, ...failures].join("; ")}`)
    } finally {
      if (graphReservation) this.releasePluginRuntimeGraph(graphReservation)
    }
  }

  /**
   * Compile a WASM component on the Rust host immediately after install
   * so the first `enablePlugin` call doesn't pay the wasmtime compile
   * cost. Tauri-only — silently no-ops when the host is unavailable
   * (browser mode is already in a degraded state at this point).
   */
  private async preloadWasmComponent(
    manifest: PluginManifest,
    pluginPath: string
  ): Promise<string | undefined> {
    if (!canUseTauriInvoke()) return
    try {
      const { manifest: manifestForLoad } = await manifestWithGrantedPreopens(manifest)
      const loaded = await invoke<{ generation: string }>("plugin_wasm_load", {
        pluginId: manifest.id,
        manifestJson: JSON.stringify(manifestForLoad),
        pluginPath,
      })
      return loaded?.generation
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      loggers.manager.warn(`[plugin:${manifest.id}] WASM preload failed`, { error: message })
      // Don't rethrow — install itself succeeded. Enable will surface the
      // same error in a more actionable place if it persists. Promote to
      // the user-facing error bus as a warning so the toast nudges the
      // user toward checking the diagnostics rather than failing silently.
      dispatchPluginError({
        pluginId: manifest.id,
        pluginName: manifest.name,
        stage: "wasm-preload",
        message,
        severity: "warning",
        recoverable: true,
      })
    }
  }

  /**
   * Publish a plugin-lifecycle event on the global message bus so plugins
   * subscribed via `ctx.events.bus` actually receive them. The bus was wired
   * into the plugin context long ago, but the host never emitted any
   * `SystemEvents` — this closes that gap. Best-effort: a bus failure must
   * never block a lifecycle transition.
   */
  private emitLifecycleEvent(
    eventType: (typeof SystemEvents)[keyof typeof SystemEvents],
    pluginId: string,
    extra?: Record<string, unknown>
  ): void {
    try {
      getMessageBus().emitFromSystem(eventType, { pluginId, ...extra })
    } catch (error) {
      loggers.manager.warn(`[manager] failed to emit ${eventType} for ${pluginId}:`, error)
    }
  }

  async loadPlugin(pluginId: string): Promise<void> {
    const start = typeof performance !== "undefined" ? performance.now() : 0
    try {
      await this.withLifecycleLock(pluginId, async () => {
        await this.loadPluginInner(pluginId)
        if (this.waitingPlugins.has(pluginId)) this.waitingForLoad.add(pluginId)
      })
    } finally {
      if (typeof performance !== "undefined") {
        measureRange(`plugin:load:${pluginId}`, start, performance.now())
      }
    }
  }

  private async loadPluginInner(pluginId: string): Promise<void> {
    if (this.activationWithdrawn(pluginId)) return
    this.syncHostServices()
    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]

    if (!plugin) {
      throw new Error(`Plugin not found: ${pluginId}`)
    }

    const lifecycle = await this.getPluginLifecycleState(pluginId)
    if (lifecycle.intent === "disabled") throw new PluginIntentDisabledError(pluginId)
    if (
      lifecycle.actual === "dirty" &&
      !(await this.tryRetireStaleDirtyRuntime(pluginId, lifecycle))
    )
      throw new PluginDirtyRuntimeError(pluginId)

    // ADR-0260: the one gate before any of the plugin's code can run. Every
    // activation path (restore, manual enable, dependency, hot reload, update
    // restore, activation events, VS Code triggers) reaches the loader here.
    this.assertStartupAdmitted(plugin)

    if (this.runtimeServicesEnabled()) {
      const cycle = this.requiredServiceCycle(pluginId)
      if (cycle) {
        await this.setActualState(pluginId, "waiting", {
          lastError: JSON.stringify({ kind: "required-service-cycle", plugins: cycle }).slice(
            0,
            512
          ),
        })
        return
      }
      const evaluation = this.evaluatePluginServices(plugin)
      if (evaluation.required.length > 0) {
        await this.setActualState(pluginId, "waiting", {
          lastError: JSON.stringify(evaluation.required).slice(0, 512),
        })
        return
      }
    }

    if (
      this.loader.isLoaded(pluginId) &&
      (plugin.status === "loaded" || plugin.status === "enabled")
    ) {
      if (lifecycle.actual === "waiting") {
        await this.setActualState(pluginId, "active", { lastError: undefined })
      }
      return
    }

    let activationGeneration: number | undefined
    let activationBracket: ActivationBracket | undefined
    try {
      const lease = this.ensureActivationLease(pluginId)
      if (plugin.manifest.capabilities?.includes("scheduler")) {
        this.beginScheduleActivation(pluginId)
      }
      activationGeneration = lease.generation
      await this.setActualState(pluginId, "activating", { generation: lease.generation })
      if (this.runtimeServicesEnabled()) {
        this.serviceRegistry.beginProvider(
          pluginId,
          lease.generation,
          plugin.manifest.providesServices,
          this.config.serviceRealm?.realmId
        )
      }

      const validation = validatePluginManifest(plugin.manifest, {
        governanceMode: this.pluginPointGovernanceMode,
      })
      if (!validation.valid) {
        throw new Error(`Invalid plugin manifest: ${validation.errors.join(", ")}`)
      }

      const compatibility = this.applyCompatibilityPolicy(plugin.manifest, "load")
      if (compatibility.blocked) {
        const messages = compatibility.diagnostics
          .filter((item) => item.severity === "error")
          .map((item) => `${item.code}: ${item.message}`)
        throw new Error(`Incompatible plugin: ${messages.join("; ")}`)
      }

      const runtimeDiagnostics = this.collectRuntimeProfileDiagnostics(plugin.manifest)
      const blockingRuntimeDiagnostics = runtimeDiagnostics.filter(
        (item) => item.severity === "error"
      )
      if (blockingRuntimeDiagnostics.length > 0) {
        throw new Error(
          `Runtime incompatible plugin: ${blockingRuntimeDiagnostics
            .map((item) => `${item.code}: ${item.message}`)
            .join("; ")}`
        )
      }

      // Python packages live on disk. Recheck the shipped inventory on load,
      // even when discovery has already recorded a built-in install.
      //
      // A VS Code extension is vouched for by its Open VSX signature (the
      // host's receipt) or by the user's trust, never by the plugin
      // signature policy: no VS Code extension carries a Cognia signature.
      if (plugin.manifest.type === "vscode-extension") {
        await this.requireVscodeExtensionTrust(plugin)
      } else if (
        plugin.manifest.type === "python" && plugin.source === "builtin"
          ? (await this.bundledPythonStatus(plugin.manifest, plugin.path)) !== "verified"
          : plugin.source !== "builtin" &&
            !(await this.verifyPluginSignature(plugin.path, pluginId))
      ) {
        throw new Error(`Signature verification failed for plugin ${pluginId}`)
      }

      // Frontend trust boundary (ADR 0013): renderer-JS plugins from an
      // untrusted source need an explicit per-plugin user grant before any of
      // their code is imported or evaluated. Kept outside the retry boundary
      // below — refusal is a policy decision, not a transient failure.
      if (
        plugin.manifest.type !== "vscode-extension" &&
        this.requiresExplicitFrontendTrust(plugin)
      ) {
        throw new PluginFrontendTrustError(pluginId, plugin.source)
      }

      await loadPermissionDecisions(pluginId)
      this.registerPluginPermissions(pluginId, plugin.manifest.permissions || [])

      // The person's overrides (switched-off tools, allowlist edits, `$ENV:`
      // references) and the keychain-held secrets must be in memory before
      // the allowlist is pushed below and before the plugin can read its
      // config; an older row's plaintext secrets move to the keychain here.
      plugin.config = await preparePluginConfig(pluginId, plugin.manifest)

      // Native guests and frontend plugins can call host APIs from activate().
      // Synchronize their silent-tier grants and declarative capability
      // allowlists BEFORE loader.load() runs activation; doing this later in
      // enablePlugin leaves WASM's retained Store permanently permissionless
      // and races Python/frontend activation against their host gates.
      await this.mirrorDeclaredPermissionsToLedger(pluginId, plugin.manifest.permissions || [])
      await this.syncShellAllowlistToHost(pluginId, plugin.manifest.shellCommands || [])
      await this.syncEffectiveNetworkAllowlistToHost(pluginId, plugin.manifest, false)
      await this.syncEndpointsToHost(pluginId, plugin.manifest)
      const persistentProcesses = await this.declarePersistentProcesses(pluginId, plugin.manifest)

      // Browser builtins have no native load step. Host APIs invoked during
      // activate() still require their identity in the native status ledger.
      // Register only after trust/permissions, and do not publish "loaded"
      // until activation actually succeeds.
      if (this.canInvokeNativeHost()) {
        await this.invokeNativeHost("plugin_set_status", {
          pluginId,
          status: "installed",
          ...(plugin.manifest.allowedExternalSchemes?.length
            ? { allowedExternalSchemes: plugin.manifest.allowedExternalSchemes }
            : {}),
        })
      }

      // Seed declarative-config defaults into the persisted row BEFORE building
      // the context, so the plugin's activate() sees `ctx.configuration.get()`
      // values without waiting for the user to open the settings form. Skipped
      // (no write) when nothing changes — `seedPluginConfigDefaults` returns the
      // same reference. Best-effort: a seeding failure must not block the load.
      try {
        const seeded = seedPluginConfigDefaults(plugin.manifest, plugin.config)
        if (seeded !== plugin.config) {
          plugin.config = seeded
          store.setPluginConfig?.(pluginId, seeded)
          if (!this.mirroredCatalog) void setPluginConfig(pluginId, seeded)
        }
      } catch (error) {
        loggers.manager.warn(`[plugin:${pluginId}] config default seeding failed (ignored):`, error)
      }

      // Load the plugin module — wrapped in the resilience layer so a transient
      // load failure (fetch/IPC) retries with backoff, while permanent errors
      // (bad export / unknown type / signature) fail fast. Validation,
      // compatibility, and signature checks above are intentionally OUTSIDE the
      // retry boundary. Wrapping `loader.load` (not the loader internals)
      // preserves the loader's module cache + in-flight dedupe: a failed attempt
      // clears `loadingPromises`, so a retry is a genuinely fresh load.
      const loadBreaker = getOrCreateBreaker(loadBreakerKey(pluginId), {
        failureThreshold: LOAD_RESILIENCE.breaker.failureThreshold,
        cooldownMs: LOAD_RESILIENCE.breaker.cooldownMs,
        successThreshold: LOAD_RESILIENCE.breaker.successThreshold,
      })
      // The bundle's top-level code runs inside `loader.load`, so the
      // started mark is awaited before it, not before `activate()`.
      activationBracket = await openActivation(this.config.startupAdmission, {
        id: pluginId,
        version: plugin.manifest.version,
      })
      recordLoadAttempt(pluginId)
      const definition = await runResilient((signal) => this.loader.load(plugin, signal), {
        signal: this.bootController.signal,
        waitUntilActive: this.pageNavigation?.wait,
        timeoutMs: LOAD_RESILIENCE.timeoutMs,
        maxRetries: LOAD_RESILIENCE.maxRetries,
        retryable: true,
        breaker: loadBreaker,
        label: loadBreakerKey(pluginId),
        isRetryable: isRetryableLoadError,
        // attempt 1 is the first try; 2+ are retries.
        onAttempt: (attempt) => {
          if (attempt > 1) recordLoadRetry(pluginId)
        },
      })
      if (this.activationWithdrawn(pluginId)) {
        await activationBracket?.finish()
        return
      }
      recordLoadSuccess(pluginId, Date.now())
      if (plugin.manifest.type === "wasm") {
        // The WASM host tags each guest log line with its own load token; the
        // Dev Session filters by this lifecycle generation. Bind the two
        // before activate() runs the guest's init, which is the first code
        // that can log.
        const hostGeneration = getWasmRuntimeGeneration(pluginId)
        if (hostGeneration) bindWasmLogGeneration(pluginId, hostGeneration, lease.generation)
      }
      assertPluginManifestParity(plugin.manifest, definition.manifest)
      // JSON packages carry contribution metadata; executable adapters belong
      // to the verified module. Hydrate only catalogued fields after parity,
      // keeping identity, permissions and runtime entrypoints package-owned.
      if (definition.manifest) {
        plugin.manifest = this.hydrateManifestContributions(plugin.manifest, definition.manifest)
        usePluginStore.setState((state) => ({
          plugins: {
            ...state.plugins,
            [pluginId]: { ...state.plugins[pluginId], manifest: plugin.manifest },
          },
        }))
      }
      definition.activation = this.parseActivationSpec(plugin.manifest)

      // loadPlugin is also a public activation entry point. Ensure its schema
      // and pending data migrations are ready even when enablePlugin was not
      // the caller. Never publish the new runtime before this transaction commits.
      const meta = await getPluginDexieMeta(pluginId)
      assertPluginDataVersion(
        pluginId,
        Number.parseInt(plugin.manifest.version.split(".")[0], 10),
        meta?.appliedMigrationVersion
      )
      if (plugin.manifest.dexie) {
        if (!this.mirroredCatalog && meta && meta.appliedMigrationVersion === undefined) {
          const previous = await getPlugin(pluginId)
          if (previous?.lastActivatedVersion) {
            await baselinePluginMigrationVersion(
              getDb(),
              pluginId,
              Number.parseInt(previous.lastActivatedVersion.split(".")[0], 10)
            )
          }
        }
        await applyPluginTables(
          () => getDb(),
          pluginId,
          plugin.manifest.dexie,
          Number.parseInt(plugin.manifest.version.split(".")[0], 10)
        )
        const pluginMigrationDb = (await openExistingPluginDb(getDb().name, pluginId)) ?? getDb()
        await runPluginMigrations(
          pluginMigrationDb,
          pluginId,
          Number.parseInt(plugin.manifest.version.split(".")[0], 10),
          plugin.manifest.dexie.migrations ?? [],
          this.loader.getModuleExports(pluginId) ?? {}
        )
        await settlePluginTables(
          () => getDb(),
          pluginId,
          plugin.manifest.dexie,
          Number.parseInt(plugin.manifest.version.split(".")[0], 10)
        )
      }

      // Check if debug mode is enabled for this plugin
      const enableDebug = shouldEnablePluginDebug(plugin)

      // Create plugin context with optional debug instrumentation. The
      // namespaces feature modules build (`ctx.a2ui`, `ctx.connectors`) load
      // first: the context is built synchronously.
      getPluginIPC().registerPlugin(pluginId, plugin.manifest.permissions ?? [], plugin.manifest)
      await preloadModulePluginApis()
      const context = createFullPluginContext(plugin, this, {
        enableDebug,
        shellSpawn: await this.supportsShellSpawn(plugin.manifest.permissions ?? []),
        persistentProcesses,
        generation: this.activationLeases.get(pluginId)?.generation ?? 0,
      })
      this.contexts.set(pluginId, context)

      const i18nLocales = plugin.manifest.i18n?.locales
      if (i18nLocales) {
        const prefixed: Partial<Record<string, Record<string, string>>> = {}
        for (const [locale, dict] of Object.entries(i18nLocales)) {
          if (!dict) continue
          prefixed[locale] = Object.fromEntries(
            Object.entries(dict).map(([key, value]) => [`plugin.${pluginId}.${key}`, value])
          )
        }
        registerPluginI18n({ pluginId, messages: prefixed })
      }

      // Declarative UI becomes visible before activate(), so its stylesheet
      // must be present before any bridge publishes a renderable contribution.
      // The native reader verifies the package directory against the plugin
      // ID. The installation root is its parent, shared by other plugins.
      const stylesRoot = plugin.path || plugin.descriptor?.resolvedPath
      if (plugin.manifest.styles && stylesRoot) {
        await loadPluginStyles({
          pluginId,
          pluginRoot: stylesRoot,
          stylesEntry: plugin.manifest.styles,
          bundledCss: plugin.path?.startsWith("builtin://")
            ? getBrowserBuiltinRegistryEntry(pluginId)?.bundledStyles
            : undefined,
        })
      }

      if (plugin.manifest.extensions?.length && pluginHostHasScreen()) {
        const result = await registerExtensionsForPlugin(plugin.manifest, plugin.path ?? "", {
          importer: (entry) => this.loader.importEntry(entry, pluginId, plugin.path),
          hasPermission: (permission) =>
            pluginHoldsPermission(pluginId, permission as PluginPermission),
        })
        if (result.errors.length > 0) {
          for (const extensionError of result.errors) {
            recordPluginPointDiagnostic(pluginId, {
              code: "plugin.silent-failure",
              severity: "error",
              pointKind: "ui-slot",
              pointId: extensionError.point,
              message: extensionError.message,
              hint: "Check the declarative extension entry path and named export.",
            })
          }
          loggers.manager.warn(
            `[plugin:${pluginId}] ${result.errors.length} declarative extension(s) failed; ${result.registered} registered.`
          )
        }
      }

      // Activate the plugin. Bounded (W6.1): a hanging activate() would
      // otherwise wedge this plugin's lifecycle queue and any dependent
      // lazy activation forever.
      let hooks: PluginHooks | undefined
      if (typeof definition.activate === "function" && !this.activationWithdrawn(pluginId)) {
        const execution = pluginExecutionContext(pluginId)
        const activate = async () => definition.activate!(context)
        const activation = this.getPluginDisposableScope(pluginId).trackPendingWork(
          execution ? withPluginExecutionContext(pluginId, execution, activate) : activate(),
          "plugin.activate"
        )
        hooks =
          (await withTimeout(
            activation,
            this.config.activationTimeoutMs ?? ACTIVATE_TIMEOUT_MS,
            `plugin.activate:${pluginId}`
          )) || undefined
      }
      await activationBracket?.finish()
      if (this.activationWithdrawn(pluginId)) return

      // Register hooks + semantic interceptors (ADR-0189).
      //
      // `activate()` may return the historical hook bag, a `defineInterceptors`
      // result, or one object carrying both. Splitting here rather than asking
      // authors to choose keeps the older shape working byte-for-byte while the
      // new one gets the ordering, failure-policy and re-entrancy semantics the
      // bag cannot express.
      if (hooks) {
        const { interceptors, hookBag } = splitActivationContributions(hooks)
        if (hookBag) {
          this.validateHookDeclarations(pluginId, hookBag)
          store.registerPluginHooks(pluginId, hookBag)
          this.hooksManager.registerHooks(pluginId, hookBag)
        }
        registerDeclaredInterceptors(pluginId, interceptors, {
          generation: this.activationLeases.get(pluginId)?.generation ?? 0,
          hasPermission: (permission) =>
            pluginHoldsPermission(pluginId, permission as PluginPermission),
        })
      }

      // Only python/hybrid plugins carry a Python module — wasm (and
      // vscode-extension) types have their own runtimes and must not be
      // routed through the Python host.
      if (plugin.manifest.type === "python" || plugin.manifest.type === "hybrid") {
        await this.loadPythonPlugin(pluginId)
      }
      getPluginIPC().completeLibraryActivation(
        pluginId,
        plugin.manifest.type === "python" || plugin.manifest.type === "hybrid"
          ? (handler, args) => this.callPythonFunction(pluginId, handler, args)
          : undefined
      )

      // WASM plugins declare their agent tools in the manifest (the WIT
      // contract has no tool-listing export) and implement a single
      // `tool-execute` dispatcher. Project those declarations into runnable
      // tools so the agent can actually call them — without this they were
      // declared but unreachable.
      if (plugin.manifest.type === "wasm") {
        this.registerWasmTools(pluginId)
      }

      // Update store status
      await store.loadPlugin(pluginId, { viaManager: false })
      await this.syncBackendStatus(pluginId, "loaded")
      await this.hooksManager.dispatchOnLoad(pluginId)
      // Fire onInstall (first load after install) / onUpdate (version changed)
      // exactly once per transition. Persisted on the Dexie row so it survives
      // restarts. Failures here must never fail the load — wrap log-only.
      await this.fireInstallOrUpdateHooks(pluginId, plugin.manifest.version)
      // IPC registration and declared-method validation completed before publication.
      this.emitLifecycleEvent(SystemEvents.PLUGIN_LOADED, pluginId)
      this.recordPluginVerification(pluginId, {
        status: "loaded",
        action: "load",
        stage: "activation",
        successful: true,
      })
      await this.setActualState(pluginId, "active", {
        generation: lease.generation,
        dirty: undefined,
        lastError: undefined,
      })
    } catch (error) {
      await activationBracket?.finish()
      if (this.bootCancelled && error === this.bootController.signal.reason) return
      if (this.runtimeServicesEnabled()) {
        this.serviceRegistry.removeProvider(pluginId, activationGeneration)
      }
      clearPluginExtensions(pluginId)
      unregisterPluginI18n(pluginId)
      removePluginStyles(pluginId)
      recordLoadFailure(pluginId, error, Date.now())
      store.setPluginError(pluginId, String(error))
      // Surface the failure on the plugin message bus alongside the four sibling
      // lifecycle events (LOADED/ENABLED/DISABLED/UNLOADED). PII red-line: carry
      // only the bounded error CLASS name (Error / TypeError / …), never
      // error.message — subscribers get a typed signal, not user/prompt text.
      this.emitLifecycleEvent(SystemEvents.PLUGIN_ERROR, pluginId, {
        error: error instanceof Error ? error.name : "Error",
      })
      this.recordPluginVerification(pluginId, {
        status: "error",
        action: "load",
        stage: "activation",
        successful: false,
        diagnostics: [
          {
            code: "plugin.load.failed",
            severity: "error",
            message: error instanceof Error ? error.message : String(error),
          },
        ],
      })
      await this.cleanupFailedActivation(pluginId, error)
      await this.syncBackendStatus(pluginId, "error")
      throw error
    }
  }

  async enablePlugin(
    pluginId: string,
    reason: string = "manual",
    options: {
      activationParentId?: string
      automatic?: boolean
    } & PluginGraphOperationOptions = {}
  ): Promise<void> {
    // Dedupe concurrent enables of the same plugin onto one in-flight promise.
    // An operation that holds providers does not join: the other attempt is
    // refused by that very hold. It queues on the lifecycle lock instead.
    if (this.activationWithdrawn(pluginId)) return
    const inflight = this.enableInFlight.get(pluginId)
    if (inflight && !options.reservations?.length) return inflight
    // W6.4: the enable also serializes against disable/unload/uninstall.
    //
    // The progress failure is recorded HERE, in the outer catch, rather than in
    // a `finally` on the inner try. `enablePluginInner`'s own catch runs the
    // whole rollback — unregisterPluginContributions, setPluginError,
    // PLUGIN_ENABLE_FAILED_EVENT — before rethrowing, so by the time we see the
    // error every rollback side effect has already happened and the entry has
    // stayed `running` at the failing phase for the UI to read. A `finally` on
    // the inner try would fire BEFORE the rethrow and invert that ordering.
    const run = this.withLifecycleLock(pluginId, async () => {
      const start =
        usePluginStore.getState().plugins[pluginId]?.status === "enabled"
          ? undefined
          : globalThis.performance?.now()
      try {
        if (this.activationWithdrawn(pluginId)) return
        this.waitingForLoad.delete(pluginId)
        return await this.enablePluginInner(pluginId, reason, options)
      } catch (error) {
        failPluginActivationProgress(pluginId, error)
        throw error
      } finally {
        if (this.activationWithdrawn(pluginId)) cancelPluginActivationProgress(pluginId, "unload")
        if (start !== undefined)
          measureRange(`plugin:activate:${pluginId}`, start, performance.now())
      }
    })
    this.enableInFlight.set(pluginId, run)
    try {
      await run
    } finally {
      if (this.enableInFlight.get(pluginId) === run) this.enableInFlight.delete(pluginId)
    }
    if (this.activationWithdrawn(pluginId)) return
    if (this.runtimeServicesEnabled()) {
      await this.notifyServiceConsumers(pluginId, { reservations: options.reservations })
    }
  }

  private async notifyServiceConsumers(
    pluginId: string,
    options: PluginGraphOperationOptions = {}
  ): Promise<void> {
    const plugins = usePluginStore.getState().plugins
    const provider = plugins[pluginId]
    if (!provider) return
    if (provider.status !== "enabled") {
      // Publication can finish between a failed readiness check and the
      // durable waiting write. After releasing our lock and in-flight slot,
      // either we observe the publication or the publisher sees our waiter.
      if (
        this.waitingPlugins.has(pluginId) &&
        Object.keys(provider.manifest.dependencies ?? {}).every(
          (id) => plugins[id]?.status === "enabled" && !this.enableInFlight.has(id)
        ) &&
        this.evaluatePluginServices(provider).required.length === 0 &&
        !this.requiredServiceCycle(pluginId) &&
        (await this.lifecycleState.read(pluginId)).intent !== "disabled"
      ) {
        if (provider.status === "suspended") await this.resumePlugin(pluginId, "service-available")
        else if (this.waitingForLoad.has(pluginId)) await this.loadPlugin(pluginId)
        else await this.enablePlugin(pluginId, "service-available", options)
      } else if (this.waitingPlugins.has(pluginId)) {
        await this.wakeServiceProviders(provider)
      }
      return
    }
    await this.resumeWaitingServiceConsumers(provider, options)
    if (Object.keys(provider.manifest.providesServices ?? {}).length > 0) {
      await this.refreshOptionalServiceConsumers(pluginId)
    }
  }

  private async enablePluginInner(
    pluginId: string,
    reason: string,
    options: {
      activationParentId?: string
      automatic?: boolean
    } & PluginGraphOperationOptions = {}
  ): Promise<void> {
    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]

    if (!plugin) {
      throw new Error(`Plugin not found: ${pluginId}`)
    }

    const lifecycle = await this.getPluginLifecycleState(pluginId)
    if (reason === "service-available" && lifecycle.actual !== "waiting") return
    if (lifecycle.intent === "disabled") throw new PluginIntentDisabledError(pluginId)
    // Dirt inherited from a dead host epoch describes resources that cannot
    // exist any more; retiring it here is what keeps one failed teardown from
    // permanently bricking the plugin on every subsequent launch.
    if (
      lifecycle.actual === "dirty" &&
      !(await this.tryRetireStaleDirtyRuntime(pluginId, lifecycle))
    )
      throw new PluginDirtyRuntimeError(pluginId)

    if (plugin.status === "enabled") {
      return
    }

    // ADR-0260: a plugin this boot holds back gets no dependency activation,
    // schema work or progress entry; `loadPlugin` repeats the gate for its
    // direct callers.
    this.assertStartupAdmitted(plugin)

    // Phase 1/7 — preflight. Placed after the already-enabled guard so a no-op
    // enable never creates an entry (and never flashes a bar in the UI).
    beginPluginActivationProgress(pluginId, {
      reason,
      parentPluginId: options.activationParentId,
    })

    // Reject an incompatible runtime before dependency activation or Dexie
    // schema registration. `loadPlugin` repeats these guards at its direct-call
    // boundary, but enablePlugin performs schema work before calling it.
    const compatibility = this.applyCompatibilityPolicy(plugin.manifest, "enable")
    if (compatibility.blocked) {
      const messages = compatibility.diagnostics
        .filter((item) => item.severity === "error")
        .map((item) => `${item.code}: ${item.message}`)
      throw new Error(`Incompatible plugin: ${messages.join("; ")}`)
    }
    const runtimeDiagnostics = this.collectRuntimeProfileDiagnostics(plugin.manifest)
    const blockingRuntimeDiagnostics = runtimeDiagnostics.filter(
      (item) => item.severity === "error"
    )
    if (blockingRuntimeDiagnostics.length > 0) {
      throw new Error(
        `Runtime incompatible plugin: ${blockingRuntimeDiagnostics
          .map((item) => `${item.code}: ${item.message}`)
          .join("; ")}`
      )
    }

    // Required-dependency gate (load-order, ADR-0017/0032 parity): reject a
    // missing / errored / version-mismatched / cyclic required dependency
    // before doing any load work. Runs outside the try below so the typed
    // `PluginDependencyError` surfaces to callers instead of being wrapped.
    // Phase 2/7 — dependencies. Covers the required-dep gate AND the recursion
    // below; the parent stays parked here for the whole loop, which is exactly
    // the required behaviour and falls out of the call graph rather than any
    // bookkeeping.
    advancePluginActivationProgress(pluginId, "dependencies")
    this.assertDependencyProvidersAccepting(plugin, options)
    this.assertRequiredDependenciesSatisfied(pluginId)

    // Auto-enable required dependencies first so this plugin can rely on them
    // at activate() time. The gate above already rejected missing / cyclic
    // deps, so this recursion is bounded and only descends into satisfiable,
    // not-yet-enabled dependencies (each call early-returns once enabled).
    // Only explicit enable requests may change a disabled dependency's intent.
    const automatic = options.automatic ?? (reason !== "manual" && reason !== "dependency")
    for (const depId of Object.keys(plugin.manifest.dependencies ?? {})) {
      const dep = usePluginStore.getState().plugins[depId]
      if (dep?.status !== "enabled" || this.enableInFlight.has(depId)) {
        const activate = async () => {
          if ((await this.getPluginLifecycleState(depId)).intent === "disabled") {
            if (!automatic) await this.setPluginIntent(depId, "enabled", "dependency")
          } else {
            await this.enablePlugin(depId, "dependency", {
              activationParentId: pluginId,
              automatic,
              reservations: options.reservations,
            })
          }
        }
        const execution = pluginExecutionContext(pluginId)
        if (execution) await withPluginExecutionContext(depId, execution, activate)
        else await activate()
        // A successful return may mean the dependency parked for a service.
        // Its provider commit will retry this plugin in dependency order.
        if (usePluginStore.getState().plugins[depId]?.status !== "enabled") {
          await this.setActualState(pluginId, "waiting", {
            lastError: JSON.stringify({ kind: "required-dependency", dependencyId: depId }),
          })
          // If the dependency committed while the write was pending,
          // continue checking any remaining dependencies in this attempt.
          if (usePluginStore.getState().plugins[depId]?.status !== "enabled") {
            cancelPluginActivationProgress(pluginId, "waiting-for-service")
            return
          }
        }
      }
    }

    try {
      // Phase 3/7 — schema. Deliberately unconditional: it covers the error
      // healing below AND `applyPluginTables`, and it must advance even when
      // the manifest declares no `dexie` block. Moving this inside an
      // `if (plugin.manifest.dexie)` is the one edit that breaks the
      // "skipped optional work still advances" contract.
      advancePluginActivationProgress(pluginId, "schema")

      // Recover an errored plugin in-session. Left in `error` status it
      // dead-ends every retry on the store's status guards ("cannot be enabled
      // from status: error" / "cannot be loaded from status: error"), so the
      // activation breaker's retry can never actually re-run the plugin and the
      // failure re-dispatches on every activation event. Heal it back to a
      // loadable resting state — unloading any partially-loaded runtime first so
      // the reload starts clean — letting this attempt re-run load + activate
      // from scratch. Mirrors the v1->v2 persist migration that heals the same
      // dead-end across restarts (see normalizePersistedPluginStatus).
      if (plugin.status === "error") {
        if (this.loader.isLoaded(pluginId)) {
          await this.loader.unload(pluginId).catch((unloadError) => {
            loggers.manager.warn(
              `[plugin:${pluginId}] unload before error recovery failed:`,
              unloadError
            )
          })
        }
        store.setPluginError(pluginId, null)
        store.setPluginStatus?.(pluginId, "installed")
      }

      // Apply any declared Dexie tables BEFORE loadPlugin. loadPlugin runs the
      // plugin's activate() (see loadPlugin → definition.activate), and
      // activate() typically touches ctx.dexie right away (e.g. a delivery
      // counts its tables to surface mis-declared schemas). Ensuring the
      // plugin's isolated Dexie DB is open and schema-synced first avoids
      // "Table <id>:<name> does not exist" on activation.
      assertPluginDataVersion(
        pluginId,
        Number.parseInt(plugin.manifest.version.split(".")[0], 10),
        (await getPluginDexieMeta(pluginId))?.appliedMigrationVersion
      )
      if (plugin.manifest.dexie) {
        await applyPluginTables(
          () => getDb() as unknown as import("dexie").default,
          pluginId,
          plugin.manifest.dexie,
          Number.parseInt(plugin.manifest.version.split(".")[0], 10)
        )
      }

      // Load next when not currently active in runtime. Re-read the live
      // status so the just-applied error recovery (or any concurrent enable) is
      // reflected here rather than the stale captured snapshot.
      // Phase 4/7 — runtime. The long one: loadPlugin does signature
      // verification, the resilient module load, and the 30 s activate()
      // timeout. This is where the 10–45 s of a cold start actually goes.
      advancePluginActivationProgress(pluginId, "runtime")
      const currentStatus = store.plugins[pluginId]?.status ?? plugin.status
      if (
        currentStatus === "installed" ||
        currentStatus === "disabled" ||
        this.waitingPlugins.has(pluginId) ||
        !this.loader.isLoaded(pluginId)
      ) {
        await this.loadPluginInner(pluginId)
      }

      if (
        this.runtimeServicesEnabled() &&
        (await this.getPluginLifecycleState(pluginId)).actual === "waiting"
      ) {
        cancelPluginActivationProgress(pluginId, "waiting-for-service")
        return
      }

      // Revalidate after activation: a provider may have started draining
      // while this plugin was loading. The provider-side reservation sees our
      // activating state, so one side deterministically wins without a
      // multi-plugin lock.
      if (this.activationWithdrawn(pluginId)) return
      this.assertDependencyProvidersAccepting(plugin, options)

      await store.enablePlugin(pluginId, { viaManager: false, prepareOnly: true })

      // Phase 5/7 — contributions.
      if (this.activationWithdrawn(pluginId)) return
      advancePluginActivationProgress(pluginId, "contributions")
      await this.registerPluginContributions(pluginId)
      if (this.activationWithdrawn(pluginId)) return
      const { hasPluginExternalServices, reconcilePluginExternalServiceConnections } =
        await import("@/lib/external-services/lifecycle")
      if (await hasPluginExternalServices(pluginId, plugin.manifest)) {
        await reconcilePluginExternalServiceConnections(pluginId, plugin.manifest)
      }
      if (this.activationWithdrawn(pluginId)) return

      // Phase 6/7 — hooks.
      advancePluginActivationProgress(pluginId, "hooks")
      // Notify the plugin it is now enabled. A throw here propagates into the
      // catch below, which rolls back the contributions just registered — the
      // plugin reports enable failure rather than silently half-enabling.
      await this.hooksManager.dispatchOnEnable(pluginId)

      // Phase 7/7 — commit.
      if (!(await this.commitPluginActivation(plugin, "enable"))) return
      if (plugin.manifest.skills?.length) {
        await this.attachPluginSkillsToCharacters(pluginId, plugin.manifest.skills)
      }
      await this.releaseRuntimeWork(pluginId)
      // Clear any stale resilience breakers from a prior lifecycle so the
      // freshly-enabled plugin starts with closed circuits.
      resetPluginBreakers(pluginId)
      await this.syncBackendStatus(pluginId, "enabled")
      this.emitLifecycleEvent(SystemEvents.PLUGIN_ENABLED, pluginId)
      // Start the idle sweep if this plugin opted in and the sweep isn't running
      // yet (covers plugins enabled after initialize()). Idempotent.
      if (this.allowsIdleSuspension(plugin.manifest)) this.startIdleSweep()
      this.recordPluginVerification(pluginId, {
        status: "enabled",
        action: "enable",
        stage: "activation",
        successful: true,
        metadata: { reason },
      })
      loggers.manager.debug(`[plugin:${pluginId}] enabled (${reason})`)
      // 7/7 — every phase entered and the transaction committed.
      completePluginActivationProgress(pluginId)
    } catch (error) {
      // Rollback: if `registerPluginContributions` (or anything after it)
      // threw partway, registries may have entries we never cleaned up.
      // Running `unregisterPluginContributions` here is safe — every
      // `unregister*ByPlugin` is idempotent and a no-op for plugins that
      // never registered. Without this, a failed activation leaks skill /
      // tool / preset / character-attachment state into the next enable.
      try {
        await this.unregisterPluginContributions(pluginId, "rollback")
        const { suspendPluginExternalServices } = await import("@/lib/external-services/lifecycle")
        await suspendPluginExternalServices(pluginId)
      } catch (rollbackError) {
        loggers.manager.warn(
          `[plugin:${pluginId}] rollback after failed enable also failed:`,
          rollbackError
        )
      }
      if (this.runtimeServicesEnabled()) {
        this.serviceRegistry.removeProvider(
          pluginId,
          this.activationLeases.get(pluginId)?.generation
        )
      }
      await this.deactivatePluginRuntime(pluginId, { unloadModule: true }).catch((cleanupError) => {
        this.runtimeCleanupFailures.set(pluginId, {
          runtime: this.runtimeKindForPlugin(plugin),
          error: cleanupError,
        })
      })
      await this.releasePersistentProcesses(plugin.manifest)
      this.contexts.delete(pluginId)
      this.unregisterPluginHooks(pluginId)
      store.setPluginError(pluginId, String(error))
      store.setPluginStatus?.(pluginId, "error")
      const dirty = this.hasUnresolvedActivationResources(pluginId)
      await this.setActualState(pluginId, dirty ? "dirty" : "error", {
        lastError: (error instanceof Error ? error.message : String(error)).slice(0, 512),
        ...(dirty
          ? { dirty: this.buildDirtyDiagnostic(pluginId, "Enable rollback was not confirmed") }
          : { dirty: undefined }),
      })
      if (!dirty) this.releaseActivationLease(pluginId)
      this.recordPluginVerification(pluginId, {
        status: "error",
        action: "enable",
        stage: "activation",
        successful: false,
        diagnostics: [
          {
            code: "plugin.enable.failed",
            severity: "error",
            message: error instanceof Error ? error.message : String(error),
          },
        ],
        metadata: { reason },
      })
      // PR-A — route the failure through the shared diagnostics store
      // so the devtools panel surfaces it alongside other plugin-point
      // diagnostics (existing flow only wrote to per-plugin error
      // state via `setPluginError`, which the audit panel doesn't
      // read). The verification entry above is for the verification
      // log; this is for the audit timeline.
      recordSilentFailure(
        pluginId,
        {
          site: "manager.enablePlugin",
          message: `Failed to enable plugin: ${reason}`,
          expected: false,
        },
        error
      )
      // Toast UX (PR-A backlog). The manager can't reach
      // `useTranslations()` directly from .ts code; we emit a typed
      // CustomEvent that `PluginEnableFailureToaster` (React) listens
      // for, translates via next-intl, and renders via sonner. SSR
      // and Tauri-isolated worker contexts where `window` is missing
      // are safe no-ops.
      const failure =
        error instanceof PluginDataVersionError ? error : new PluginEnableError(pluginId, error)
      if (typeof window !== "undefined") {
        const detail: PluginEnableFailedEventDetail = {
          pluginId,
          pluginName: plugin.manifest.name || pluginId,
          errorMessage: error instanceof Error ? error.message : String(error),
          reason,
        }
        window.dispatchEvent(new CustomEvent(PLUGIN_ENABLE_FAILED_EVENT, { detail }))
        this.notifiedEnableFailures.set(failure, pluginId)
      }
      throw failure
    } finally {
      await this.rollbackWithdrawnSchedules(pluginId)
    }
  }

  /**
   * A disabled plugin's queued, held and running integration jobs are
   * cancelled (ES-14); a running executor sees the persisted state and aborts.
   * Only disable does this: activation re-registers contributions and must not
   * drop a durable queue, and uninstall deletes the plugin's jobs outright.
   */
  private async disablePluginIntegrations(pluginId: string): Promise<void> {
    const { suspendPluginExternalServices } = await import("@/lib/external-services/lifecycle")
    await suspendPluginExternalServices(pluginId)
    try {
      const { cancelIntegrationActionJobsByPlugin } = await import("@/lib/db/integrations")
      await cancelIntegrationActionJobsByPlugin(pluginId)
    } catch (error) {
      loggers.manager.warn(`[plugin:${pluginId}] integration job cancellation failed:`, error)
    }
  }

  private hasPluginSchedules(plugin: Plugin): boolean {
    const { id, scheduledTasks, capabilities } = plugin.manifest
    return (
      scheduledTasks !== undefined ||
      !!capabilities?.includes("scheduler") ||
      !!scheduledTaskRegistrationId(id) ||
      hasDetachedPluginSchedules(id)
    )
  }

  private async hasSavedPluginSchedules(pluginId: string): Promise<boolean> {
    if (typeof indexedDB === "undefined") return false
    // A package can drop scheduling while this account is closed. Share the
    // indexed read across activations, never across database epochs.
    if (!this.savedScheduleOwners?.scope.isActive()) {
      const scope = captureDatabaseScope()
      const ids = import("@/lib/scheduler/scheduler-db").then(async ({ schedulerDb }) => {
        const db = schedulerDb.pinned(scope.databaseName, scope.databaseEpoch)
        const owners = new Set<string>()
        for (const task of await db.getTasksByType("plugin")) {
          const id = task.payload?.pluginId
          if (
            typeof id === "string" &&
            (!task.createdBy ||
              (task.createdBy.kind === "plugin" && task.createdBy.pluginId === id))
          )
            owners.add(id)
        }
        return owners
      })
      this.savedScheduleOwners = { scope, ids }
    }
    const snapshot = this.savedScheduleOwners
    try {
      const owners = await snapshot.ids
      snapshot.scope.assertActive()
      return owners.has(pluginId)
    } catch (error) {
      if (this.savedScheduleOwners === snapshot) this.savedScheduleOwners = undefined
      throw error
    }
  }

  private detachRuntimeWork(plugin: Plugin): void {
    detachPluginRuntimeWork(
      plugin.manifest.id,
      captureDatabaseScope(),
      this.hasPluginSchedules(plugin),
      skillAttachments(
        plugin.status === "enabled" || plugin.status === "suspended"
          ? plugin.manifest.skills
          : undefined
      )
    )
  }

  private async releaseRuntimeWork(pluginId: string): Promise<void> {
    if (!hasDetachedPluginSchedules(pluginId)) {
      releasePluginRuntimeWork(pluginId)
      return
    }
    const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    const tasks = releasePluginRuntimeWork(pluginId)
    if (tasks) await getTaskScheduler().releasePluginTasks(pluginId, tasks)
  }

  private async retireDetachedContributions(plugin: Plugin): Promise<void> {
    if (
      this.hasPluginSchedules(plugin) ||
      (await this.hasSavedPluginSchedules(plugin.manifest.id))
    ) {
      await MODULE_BRIDGE_CAPABILITIES.scheduler.unregister(plugin.manifest.id, undefined)
    }
    await this.retireSavedContributions(plugin)
  }

  private async retireSavedContributions(plugin: Plugin): Promise<void> {
    const { id: pluginId, skills } = plugin.manifest
    try {
      await getTemplateRuntime().service.tombstoneCatalogSource(`plugin:${pluginId}`)
    } catch (error) {
      loggers.manager.warn(
        `[plugin:${pluginId}] failed to persist template source tombstones during teardown:`,
        error
      )
    }
    if (skills?.length) await this.detachPluginSkillsFromCharacters(skills)
    try {
      const { deletePluginSkillUsageByPlugin } = await import("@/lib/db/plugin-skill-usage")
      await deletePluginSkillUsageByPlugin(pluginId)
    } catch (err) {
      loggers.manager.warn(`[plugin:${pluginId}] failed to purge skill usage rows:`, err)
    }
  }

  async disablePlugin(
    pluginId: string,
    reason: string = "manual",
    options: RuntimeStopOptions = {}
  ): Promise<void> {
    try {
      await this.withLifecycleLock(pluginId, () =>
        this.disablePluginInner(pluginId, reason, options)
      )
    } finally {
      await this.flushOptionalServiceConsumers(pluginId)
    }
  }

  private async disablePluginInner(
    pluginId: string,
    reason: string = "manual",
    options: RuntimeStopOptions = {}
  ): Promise<void> {
    // A terminal op queued behind a failed or superseded enable leaves an
    // entry `running` forever otherwise. `withLifecycleLock` serializes these
    // against enable, so this never races a live advance.
    cancelPluginActivationProgress(pluginId, "disable")
    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]

    if (!plugin) {
      throw new Error(`Plugin not found: ${pluginId}`)
    }

    if (plugin.status === "suspended") {
      const blockedBy = await this.getRuntimeBlockingDependentIds(pluginId, options)
      if (blockedBy.length > 0) throw new PluginDependencyInUseError(pluginId, blockedBy)
      if (options.temporary) this.detachRuntimeWork(plugin)
      await this.releasePersistentProcesses(plugin.manifest)
      if (!options.temporary) {
        await this.disablePluginIntegrations(pluginId)
        await this.retireDetachedContributions(plugin)
        await this.releaseRuntimeWork(pluginId)
      }
      store.setPluginStatus?.(pluginId, "disabled")
      await this.syncBackendStatus(pluginId, "disabled")
      await this.setActualState(pluginId, "inactive", {
        dirty: undefined,
        lastError: undefined,
        ...(!options.temporary && { suspendedSchedules: undefined }),
      })
      this.releaseActivationLease(pluginId)
      return
    }

    if (plugin.status !== "enabled") {
      const lifecycle = await this.getPluginLifecycleState(pluginId)
      if (options.temporary && lifecycle.actual === "waiting") return
      if (lifecycle.actual === "dirty" && lifecycle.dirty?.scheduleCleanup) {
        if (!(await this.recoverPluginRuntimeInner(pluginId))) {
          throw new PluginDirtyRuntimeError(pluginId)
        }
        store.setPluginStatus?.(pluginId, "disabled")
      }
      if (
        !options.temporary &&
        (isPluginRuntimeDetached(pluginId) ||
          plugin.status === "installed" ||
          plugin.status === "loaded" ||
          lifecycle.actual === "waiting")
      ) {
        const blockedBy = await this.getRuntimeBlockingDependentIds(pluginId, options)
        if (blockedBy.length > 0) throw new PluginDependencyInUseError(pluginId, blockedBy)
        await this.disablePluginIntegrations(pluginId)
        await this.retireDetachedContributions(plugin)
        await this.releaseRuntimeWork(pluginId)
        if (lifecycle.suspendedSchedules) {
          await this.updatePluginLifecycleState(pluginId, { suspendedSchedules: undefined })
        }
      }
      if (lifecycle.actual === "waiting" || lifecycle.actual === "error") {
        await this.setActualState(pluginId, "inactive", { lastError: undefined })
        if (plugin.status === "error") {
          store.setPluginError(pluginId, null)
          store.setPluginStatus?.(pluginId, "disabled")
        }
      }
      return
    }

    const reservation = this.lifecycleCoordinator.reserveProviderDrain(this.managerId, pluginId)
    try {
      const blockedBy = await this.getRuntimeBlockingDependentIds(pluginId, options)
      if (blockedBy.length > 0) throw new PluginDependencyInUseError(pluginId, blockedBy)

      // Service quiesce is a pre-teardown gate. If a consumer cannot prove a
      // clean stop, it restores this provider's availability and rejects before
      // the provider runtime or contributions are touched.
      if (this.runtimeServicesEnabled()) {
        await this.quiesceServiceConsumers(pluginId)
      }

      try {
        await this.setActualState(pluginId, "stopping")
        if (options.temporary) this.detachRuntimeWork(plugin)
        // Notify the plugin it is about to be disabled BEFORE we tear anything
        // down, so its handler can still flush state through its live APIs. A
        // throw must not abort the teardown — log it and continue (the plugin
        // doesn't get to veto disable).
        await this.safeDispatchLifecycleHook(pluginId, "onDisable")

        // Fully deactivate runtime resources for deterministic cleanup.
        await this.deactivatePluginRuntime(pluginId, { unloadModule: true }).finally(() =>
          this.releasePersistentProcesses(plugin.manifest)
        )
        if (this.runtimeServicesEnabled()) {
          this.serviceRegistry.removeProvider(
            pluginId,
            this.activationLeases.get(pluginId)?.generation
          )
        }

        const scheduleFailure = await this.unregisterPluginContributions(
          pluginId,
          options.temporary ? "detach" : "disable"
        )
        if (!options.temporary) await this.disablePluginIntegrations(pluginId)

        // Drop plugin-provided i18n bundles so the merged messages object no
        // longer surfaces `plugin.<id>.*` keys after disable.
        unregisterPluginI18n(pluginId)

        await store.disablePlugin(pluginId, { viaManager: false })

        this.unregisterPluginHooks(pluginId)
        this.contexts.delete(pluginId)

        await this.revokePluginPermissions(pluginId, plugin.manifest.permissions || [])
        // Drop any "always allow this session" consent grants so disabling a
        // plugin actually revokes them — otherwise a dangerous-permission grant
        // (e.g. shell:execute) silently outlives disable and is inherited on
        // re-enable within the same app session.
        getPluginConsentBroker().clearSessionGrantsForPlugin(pluginId)
        // Drop the plugin's resilience circuit breakers so a re-enable starts
        // from a clean (closed) state rather than inheriting a tripped breaker.
        resetPluginBreakers(pluginId)
        await this.syncBackendStatus(pluginId, "disabled")
        if (scheduleFailure) throw scheduleFailure.error
        if (!options.temporary) await this.releaseRuntimeWork(pluginId)
        this.emitLifecycleEvent(SystemEvents.PLUGIN_DISABLED, pluginId)
        this.recordPluginVerification(pluginId, {
          status: "disabled",
          action: "disable",
          stage: "cleanup",
          successful: true,
          metadata: { reason },
        })
        await this.settleStoppedRuntime(pluginId, "Disable cleanup was not confirmed")
        loggers.manager.debug(`[plugin:${pluginId}] disabled (${reason})`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.contexts.delete(pluginId)
        this.unregisterPluginHooks(pluginId)
        store.setPluginStatus?.(pluginId, "error")
        store.setPluginError(pluginId, message)
        const dirty = Boolean(
          this.disposableScopes.get(pluginId)?.hasUnresolvedResources() ||
          this.loader.getDirtyTeardown(pluginId) ||
          this.runtimeCleanupFailures.has(pluginId)
        )
        await this.setActualState(pluginId, dirty ? "dirty" : "error", {
          lastError: message.slice(0, 512),
          ...(dirty
            ? {
                dirty: this.buildDirtyDiagnostic(pluginId, message),
              }
            : { dirty: undefined }),
        })
        if (!dirty) this.releaseActivationLease(pluginId)
        this.recordPluginVerification(pluginId, {
          status: "error",
          action: "disable",
          stage: "cleanup",
          successful: false,
          diagnostics: [
            {
              code: "plugin.disable.failed",
              severity: "error",
              message,
            },
          ],
          metadata: { reason },
        })
        loggers.manager.error(`[plugin:${pluginId}] disable failed (${reason})`, error)
        throw error
      }
    } finally {
      this.lifecycleCoordinator.releaseProviderDrain(reservation)
    }
  }

  async unloadPlugin(pluginId: string, options: RuntimeStopOptions = {}): Promise<void> {
    // A terminal op queued behind a failed or superseded enable leaves an
    // entry `running` forever otherwise. `withLifecycleLock` serializes these
    // against enable, so this never races a live advance.
    cancelPluginActivationProgress(pluginId, "unload")
    try {
      await this.withLifecycleLock(pluginId, () => this.unloadPluginInner(pluginId, options))
    } finally {
      await this.flushOptionalServiceConsumers(pluginId)
    }
  }

  private async unloadPluginInner(
    pluginId: string,
    options: RuntimeStopOptions = {}
  ): Promise<void> {
    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]

    if (!plugin) {
      return
    }

    const reservation = this.lifecycleCoordinator.reserveProviderDrain(this.managerId, pluginId)
    try {
      const blockedBy = await this.getRuntimeBlockingDependentIds(pluginId, options)
      if (blockedBy.length > 0) throw new PluginDependencyInUseError(pluginId, blockedBy)

      try {
        // Notify the plugin its module is being unloaded. Fired here — before any
        // teardown — because this is the only point where the plugin's hooks are
        // still registered on every unload path (the enabled→unload path below
        // unregisters them inside disablePlugin). Log-only: unload cannot be vetoed.
        await this.safeDispatchLifecycleHook(pluginId, "onUnload")

        // Disable first if enabled
        if (plugin.status === "enabled") {
          // Inner variant — we already hold this plugin's lifecycle lock (W6.4).
          await this.disablePluginInner(pluginId, "unload", options)
        } else {
          if (options.temporary) this.detachRuntimeWork(plugin)
          await this.deactivatePluginRuntime(pluginId, { unloadModule: true }).finally(() =>
            this.releasePersistentProcesses(plugin.manifest)
          )
          await this.unregisterPluginContributions(
            pluginId,
            options.temporary ? "detach" : "retire"
          )
        }

        // A loaded provider reserved its services without ever running
        // disablePluginInner. Retire only this generation's reservations.
        const generation = this.activationLeases.get(pluginId)?.generation
        if (this.runtimeServicesEnabled() && generation !== undefined) {
          this.serviceRegistry.removeProvider(pluginId, generation)
        }

        // Terminal isolation cleanup — runs on EVERY unload path so a plugin
        // returning to "installed" never leaks permission-guard registration,
        // i18n bundles, or live WASM capability grants. `disablePlugin` already drops
        // i18n + revokes grants on the enabled→unload path; these calls are
        // idempotent and additionally cover the loaded→unload / disabled→unload
        // paths (and clear guard tiers + denials, which previously only happened
        // on uninstall).
        getPermissionGuard().unregisterPlugin(pluginId)
        getPluginIPC().unregisterPlugin(pluginId)
        unregisterPluginI18n(pluginId)
        // Durable preopen approvals survive reload/update/rollback. The guard
        // and runtime above are revoked; uninstall/revoke-all owns deleting
        // the persisted WASM grant decision.
        getPluginConsentBroker().clearSessionGrantsForPlugin(pluginId)

        this.unregisterPluginHooks(pluginId)

        this.contexts.delete(pluginId)

        // Unload from loader (awaited so a hung runtime teardown can't
        // race the store update — PR-B of the plugin optimization plan).
        await this.loader.unload(pluginId)

        // Update store
        await store.unloadPlugin(pluginId, { viaManager: false })
        await this.syncBackendStatus(pluginId, "installed")
        this.emitLifecycleEvent(SystemEvents.PLUGIN_UNLOADED, pluginId)
        this.recordPluginVerification(pluginId, {
          status: "installed",
          action: "unload",
          stage: "cleanup",
          successful: true,
        })
        await this.settleStoppedRuntime(pluginId, "Unload cleanup was not confirmed")
        if (!options.temporary) await this.releaseRuntimeWork(pluginId)
      } catch (error) {
        const lifecycle = await this.getPluginLifecycleState(pluginId)
        if (store.plugins[pluginId]?.status === "enabled" && lifecycle.actual === "active") {
          // A dependency/service drain gate failed before provider teardown.
          // Preserve the still-live generation; the caller can retry after the
          // blocking consumer is cleanly stopped.
          throw error
        }
        const message = error instanceof Error ? error.message : String(error)
        await this.deactivatePluginRuntime(pluginId, { unloadModule: true }).catch(() => undefined)
        await this.unregisterPluginContributions(
          pluginId,
          options.temporary ? "detach" : "retire"
        ).catch(() => undefined)
        this.contexts.delete(pluginId)
        this.unregisterPluginHooks(pluginId)
        store.setPluginError(pluginId, message)
        store.setPluginStatus?.(pluginId, "error")
        const dirty = Boolean(
          this.disposableScopes.get(pluginId)?.hasUnresolvedResources() ||
          this.loader.getDirtyTeardown(pluginId) ||
          this.runtimeCleanupFailures.has(pluginId)
        )
        await this.setActualState(pluginId, dirty ? "dirty" : "error", {
          lastError: message.slice(0, 512),
          ...(dirty
            ? {
                dirty: this.buildDirtyDiagnostic(pluginId, message),
              }
            : { dirty: undefined }),
        })
        if (!dirty) this.releaseActivationLease(pluginId)
        this.recordPluginVerification(pluginId, {
          status: "error",
          action: "unload",
          stage: "cleanup",
          successful: false,
          diagnostics: [
            {
              code: "plugin.unload.failed",
              severity: "error",
              message,
            },
          ],
        })
        loggers.manager.error(`[plugin:${pluginId}] unload failed`, error)
        throw error
      }
    } finally {
      this.lifecycleCoordinator.releaseProviderDrain(reservation)
    }
  }

  async uninstallPlugin(pluginId: string, options?: { purgeData?: boolean }): Promise<void> {
    // A terminal op queued behind a failed or superseded enable leaves an
    // entry `running` forever otherwise. `withLifecycleLock` serializes these
    // against enable, so this never races a live advance.
    cancelPluginActivationProgress(pluginId, "uninstall")
    try {
      await this.withLifecycleLock(pluginId, () => this.uninstallPluginInner(pluginId, options))
    } finally {
      await this.flushOptionalServiceConsumers(pluginId)
      // Consumers parked by the provider's drain either resume on another
      // compatible provider or record the service they now wait for.
      if (this.runtimeServicesEnabled()) await this.resumeWaitingServiceConsumers()
    }
  }

  private async uninstallPluginInner(
    pluginId: string,
    options?: { purgeData?: boolean }
  ): Promise<void> {
    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]

    if (!plugin) {
      throw new Error(`Plugin not found: ${pluginId}`)
    }

    // Teardown and file removal can take a while; the tables dropped after them
    // are the ones of the account the uninstall was confirmed on.
    const scope = captureDatabaseScope()
    const reservation = this.lifecycleCoordinator.reserveProviderDrain(this.managerId, pluginId)
    try {
      const blockedBy = this.getRequiredDependentIds(pluginId)
      if (blockedBy.length > 0) throw new PluginDependencyInUseError(pluginId, blockedBy)

      try {
        // Last-chance notification BEFORE teardown + file removal, while the
        // plugin's hooks are still registered (unloadPlugin below unregisters
        // them). A never-activated ("installed"-only) plugin has no live handler,
        // so this is a no-op for it. Log-only: uninstall cannot be vetoed.
        await this.safeDispatchLifecycleHook(pluginId, "onUninstall")

        // Providers must still be registered to revoke vendor grants. Disable
        // is temporary; terminal uninstall alone destroys Host credentials.
        const { getConnectionManager } = await import("@/lib/plugin/auth/connection-manager")
        await getConnectionManager().uninstallProviderConnections(pluginId)
        const { removePluginConnectionAccess } = await import("@/lib/external-services/lifecycle")
        await removePluginConnectionAccess(pluginId, options?.purgeData)

        // Unload first
        if (["loaded", "enabled", "disabled"].includes(plugin.status)) {
          // Inner variant — we already hold this plugin's lifecycle lock (W6.4).
          await this.unloadPluginInner(pluginId)
        } else {
          await this.retireDetachedContributions(plugin)
        }

        // Before its files go: a process may run from them.
        await this.releasePersistentProcesses(plugin.manifest, true)

        // Drop plugin-provided i18n bundles in case disable didn't run (e.g.,
        // direct uninstall from "installed" state). Idempotent.
        unregisterPluginI18n(pluginId)

        // External accounts are terminal plugin-owned state: unlike disable,
        // uninstall removes connections, grants, provider caches, credentials,
        // managed MCP rows, integration accounts, and browser profiles.
        const { purgePluginExternalServices } = await import("@/lib/external-services/lifecycle")
        await purgePluginExternalServices(pluginId)

        // Remove the install directory. Only a native host has one: a builtin
        // lives in the bundle, and a browser / mobile host has no plugin
        // directory to delete — invoking there threw, and a successful
        // uninstall was recorded as a failure with the plugin left in error.
        if (this.canInvokeNativeHost() && !plugin.path?.startsWith("builtin://")) {
          // The same choice as the Dexie tables below: `ctx.db`, `ctx.fs` files
          // and an extension's saved state stay for a reinstall unless purged.
          const purgeData = options?.purgeData === true
          if (plugin.manifest.type === "vscode-extension") {
            // The extension's own install root and its globalState /
            // workspaceState live beside the plugin directory, not in it;
            // only the VS Code host knows them.
            await this.invokeNativeHost("plugin_vscode_uninstall", { pluginId, purgeData })
            const { getVscodeHostSupervisor } =
              await import("@/lib/plugin/vscode-shim/host-supervisor")
            getVscodeHostSupervisor().reset(pluginId)
          }
          await this.invokeNativeHost("plugin_uninstall", { pluginId, purgeData })
        }

        // Remove from store
        await store.uninstallPlugin(pluginId, { skipFileRemoval: true, viaManager: false })

        await this.forgetUninstalledPlugin(
          pluginId,
          plugin.manifest,
          options?.purgeData === true,
          scope
        )
        this.firstCommands.delete(pluginId)
        this.registeredSlashCommandsByPlugin.delete(pluginId)
        this.activationCompletions.delete(pluginId)
        this.recordPluginVerification(pluginId, {
          status: "installed",
          action: "uninstall",
          stage: "cleanup",
          successful: true,
        })
        await this.settleStoppedRuntime(pluginId, "Uninstall cleanup was not confirmed")
        await this.releaseRuntimeWork(pluginId)
      } catch (error) {
        const lifecycle = await this.getPluginLifecycleState(pluginId)
        if (store.plugins[pluginId]?.status === "enabled" && lifecycle.actual === "active") {
          // unloadPluginInner rejected at a pre-teardown drain gate. Uninstall
          // must not convert that live provider into an error or remove files.
          throw error
        }
        const message = error instanceof Error ? error.message : String(error)
        await this.deactivatePluginRuntime(pluginId, { unloadModule: true }).catch(() => undefined)
        await this.unregisterPluginContributions(pluginId).catch(() => undefined)
        this.contexts.delete(pluginId)
        this.unregisterPluginHooks(pluginId)
        // Post-removal cleanup may fail. Store setters spread the existing
        // entry, so using them after removal would recreate a partial plugin.
        const current = usePluginStore.getState()
        if (current.plugins[pluginId]) {
          current.setPluginError(pluginId, message)
          current.setPluginStatus?.(pluginId, "error")
        }
        const dirty = Boolean(
          this.disposableScopes.get(pluginId)?.hasUnresolvedResources() ||
          this.loader.getDirtyTeardown(pluginId) ||
          this.runtimeCleanupFailures.has(pluginId)
        )
        await this.setActualState(pluginId, dirty ? "dirty" : "error", {
          lastError: message.slice(0, 512),
          ...(dirty
            ? {
                dirty: this.buildDirtyDiagnostic(pluginId, message),
              }
            : { dirty: undefined }),
        })
        if (!dirty) this.releaseActivationLease(pluginId)
        this.recordPluginVerification(pluginId, {
          status: "error",
          action: "uninstall",
          stage: "cleanup",
          successful: false,
          diagnostics: [
            {
              code: "plugin.uninstall.failed",
              severity: "error",
              message,
            },
          ],
        })
        loggers.manager.error(`[plugin:${pluginId}] uninstall failed`, error)
        throw error
      }
    } finally {
      this.lifecycleCoordinator.releaseProviderDrain(reservation)
    }
  }

  /**
   * Fire a no-veto lifecycle hook used on teardown / host-driven paths. A
   * throwing plugin handler must never abort host cleanup, so the error is
   * logged + recorded as a silent failure and swallowed.
   */
  private async safeDispatchLifecycleHook(
    pluginId: string,
    hook: "onDisable" | "onUnload" | "onUninstall" | "onSuspend" | "onResume"
  ): Promise<void> {
    try {
      // Bound every hook: a hook that never resolves must not wedge the caller
      // (a hung `onSuspend` would otherwise stall the sequential idle sweep and
      // strand the plugin `enabled`). withTimeout rejects → the catch below
      // records a silent failure and the lifecycle transition continues.
      const dispatch = (): Promise<void> => {
        switch (hook) {
          case "onDisable":
            return this.hooksManager.dispatchOnDisable(pluginId)
          case "onUnload":
            return this.hooksManager.dispatchOnUnload(pluginId)
          case "onUninstall":
            return this.hooksManager.dispatchOnUninstall(pluginId)
          case "onSuspend":
            return this.hooksManager.dispatchOnSuspend(pluginId)
          case "onResume":
            return this.hooksManager.dispatchOnResume(pluginId)
        }
      }
      const execution = pluginExecutionContext(pluginId)
      const pending = execution
        ? withPluginExecutionContext(pluginId, execution, dispatch)
        : dispatch()
      await withTimeout(pending, LIFECYCLE_HOOK_TIMEOUT_MS, `plugin.${hook}:${pluginId}`)
    } catch (error) {
      loggers.manager.warn(`[plugin:${pluginId}] ${hook} hook threw (ignored):`, error)
      recordSilentFailure(
        pluginId,
        { site: `manager.${hook}`, message: `${hook} lifecycle hook threw`, expected: false },
        error
      )
    }
  }

  /**
   * After a successful load, fire `onInstall` (first load ever) or `onUpdate`
   * (manifest version changed since the last activated version) exactly once,
   * tracking state on the Dexie row so it survives restarts. Plugins without a
   * persisted row (cannot track) are skipped to avoid re-firing every launch.
   * Never throws — a misbehaving handler must not fail the load.
   */
  private async fireInstallOrUpdateHooks(pluginId: string, currentVersion: string): Promise<void> {
    if (this.mirroredCatalog) return
    try {
      const row = await getPlugin(pluginId)
      if (!row) return
      if (row.installHookFiredAt == null) {
        await this.hooksManager.dispatchOnInstall(pluginId)
        await updatePlugin(pluginId, {
          installHookFiredAt: Date.now(),
          lastActivatedVersion: currentVersion,
        })
        return
      }
      const lastVersion = row.lastActivatedVersion
      if (lastVersion && lastVersion !== currentVersion) {
        await this.hooksManager.dispatchOnUpdate(pluginId, {
          fromVersion: lastVersion,
          toVersion: currentVersion,
        })
      }
      if (lastVersion !== currentVersion) {
        await updatePlugin(pluginId, { lastActivatedVersion: currentVersion })
      }
    } catch (error) {
      loggers.manager.warn(
        `[plugin:${pluginId}] install/update hook dispatch failed (ignored):`,
        error
      )
    }
  }

  /**
   * Idle-suspend an enabled plugin: tear down its contributions + runtime to
   * reclaim resources while preserving the user's enabled intent (the store
   * `enabled` flag stays true; status becomes "suspended"; permissions + i18n
   * stay registered so resume is cheap). Fires `onSuspend`. No-op unless the
   * plugin is currently enabled. Resume happens on the next activation event.
   */
  async suspendPlugin(
    pluginId: string,
    reason: string = "idle",
    options: PluginGraphOperationOptions = {}
  ): Promise<void> {
    // Serialize with every other lifecycle transition (enable/disable/unload
    // and resume) so the status check-and-act is atomic — otherwise a suspend
    // can interleave with an in-flight tool call or a concurrent resume.
    try {
      await this.withLifecycleLock(pluginId, () =>
        this.suspendPluginInner(pluginId, reason, options)
      )
    } finally {
      await this.flushOptionalServiceConsumers(pluginId)
    }
  }

  private async suspendPluginInner(
    pluginId: string,
    reason: string,
    options: PluginGraphOperationOptions = {}
  ): Promise<void> {
    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]
    if (!plugin || plugin.status !== "enabled") {
      return
    }
    const blockedBy = await this.getRuntimeBlockingDependentIds(pluginId, options)
    if (blockedBy.length > 0) throw new PluginDependencyInUseError(pluginId, blockedBy)
    try {
      if (this.runtimeServicesEnabled()) {
        await this.quiesceServiceConsumers(pluginId)
      }
      this.detachRuntimeWork(plugin)
      // Fire while hooks are still registered, before any teardown.
      await this.safeDispatchLifecycleHook(pluginId, "onSuspend")
      // Deactivate plugin runtime BEFORE unregistering host contributions
      // (matching `disablePluginInner`) so deactivate() still sees its context
      // and disposers run cleanly before registry teardown.
      await this.deactivatePluginRuntime(pluginId, { unloadModule: true })
      const scheduleFailure = await this.unregisterPluginContributions(pluginId, "suspend")
      if (this.runtimeServicesEnabled()) {
        this.serviceRegistry.removeProvider(
          pluginId,
          this.activationLeases.get(pluginId)?.generation
        )
      }
      this.unregisterPluginHooks(pluginId)
      this.contexts.delete(pluginId)
      store.setPluginStatus?.(pluginId, "suspended")
      // The backend ledger has no "suspended" state — treat it as inactive.
      await this.syncBackendStatus(pluginId, "disabled")
      await this.settleStoppedRuntime(pluginId, "Suspend cleanup was not confirmed")
      if (scheduleFailure) throw scheduleFailure.error
      this.recordPluginVerification(pluginId, {
        status: "suspended",
        action: "suspend",
        stage: "cleanup",
        successful: true,
        metadata: { reason },
      })
      loggers.manager.debug(`[plugin:${pluginId}] suspended (${reason})`)
    } catch (error) {
      store.setPluginError(pluginId, String(error))
      loggers.manager.error(`[plugin:${pluginId}] suspend failed (${reason})`, error)
      throw error
    }
  }

  /**
   * Reactivate a suspended plugin: re-load its module and re-register its
   * contributions, mirroring the enable activation path, then fire `onResume`.
   * Permissions + i18n were never torn down on suspend, so they are still live.
   * No-op unless the plugin is currently suspended.
   */
  async resumePlugin(pluginId: string, reason: string = "activation"): Promise<void> {
    // Serialize with every other lifecycle transition. This is the fix for the
    // double-wake race: two concurrent activation triggers both used to observe
    // `status === "suspended"` before either flipped to `enabled`, double-
    // loading the module. Under the lock the second call sees `enabled` and
    // no-ops.
    await this.withLifecycleLock(pluginId, () => this.resumePluginInner(pluginId, reason))
    if (this.activationWithdrawn(pluginId)) return
    if (this.runtimeServicesEnabled()) {
      await this.notifyServiceConsumers(pluginId)
    }
  }

  private async resumePluginInner(pluginId: string, reason: string): Promise<void> {
    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]
    if (!plugin || plugin.status !== "suspended") {
      return
    }
    const lifecycle = await this.lifecycleState.read(pluginId)
    if (lifecycle.intent === "disabled") return
    const start = globalThis.performance?.now()
    try {
      await this.loadPluginInner(pluginId)
      const { actual } = await this.lifecycleState.read(pluginId)
      if (actual === "waiting" || this.activationWithdrawn(pluginId)) return
      await this.registerPluginContributions(pluginId)
      if (!(await this.commitPluginActivation(plugin, "resume"))) return
      await this.releaseRuntimeWork(pluginId)
      await this.syncBackendStatus(pluginId, "enabled")
      await this.safeDispatchLifecycleHook(pluginId, "onResume")
      this.recordPluginVerification(pluginId, {
        status: "enabled",
        action: "resume",
        stage: "activation",
        successful: true,
        metadata: { reason },
      })
      loggers.manager.debug(`[plugin:${pluginId}] resumed (${reason})`)
    } catch (error) {
      if (this.activationSchedules.has(pluginId)) {
        if (this.runtimeServicesEnabled()) {
          this.serviceRegistry.removeProvider(
            pluginId,
            this.activationLeases.get(pluginId)?.generation
          )
        }
        await this.cleanupFailedActivation(pluginId, error)
        store.setPluginStatus?.(pluginId, "error")
      } else {
        await this.unregisterPluginContributions(pluginId, "rollback").catch((cleanupError) => {
          loggers.manager.warn(`[plugin:${pluginId}] resume rollback failed`, cleanupError)
        })
      }
      store.setPluginError(pluginId, String(error))
      this.recordPluginVerification(pluginId, {
        status: "error",
        action: "resume",
        stage: "activation",
        successful: false,
        diagnostics: [
          {
            code: "plugin.resume.failed",
            severity: "error",
            message: error instanceof Error ? error.message : String(error),
          },
        ],
        metadata: { reason },
      })
      loggers.manager.error(`[plugin:${pluginId}] resume failed (${reason})`, error)
      throw error
    } finally {
      await this.rollbackWithdrawnSchedules(pluginId)
      if (start !== undefined) measureRange(`plugin:resume:${pluginId}`, start, performance.now())
    }
  }

  private allowsIdleSuspension(manifest: PluginManifest): boolean {
    return (
      manifest.idleSuspend === true &&
      !this.parseActivationSpec(manifest).startup &&
      !manifest.scheduledTasks?.length &&
      !manifest.connectors?.length &&
      !manifest.capabilities?.includes("scheduler") &&
      !manifest.capabilities?.includes("connectors")
    )
  }

  /**
   * Suspend every enabled plugin that opted in (`manifest.idleSuspend === true`)
   * and has been idle past the threshold, except one a running plugin needs for a
   * service nothing else provides. Pure-policy decision is delegated to
   * `lib/plugin/core/idle-policy.ts`; this method performs the suspends. Returns
   * the ids it suspended. Safe to call on an interval or scheduler tick.
   */
  async suspendIdlePlugins(nowMs: number = Date.now()): Promise<string[]> {
    const store = usePluginStore.getState()
    const suspended: string[] = []
    for (const plugin of Object.values(store.plugins)) {
      if (plugin.status !== "enabled") continue
      if (!this.allowsIdleSuspension(plugin.manifest)) continue
      const id = plugin.manifest.id
      // A suspended plugin has no panel, and its process would have no face.
      if (hasLivePersistentProcess(id)) continue
      const lastUsedAt =
        (typeof getPluginLastUsedAt === "function" ? getPluginLastUsedAt(id) : undefined) ??
        plugin.lastUsedAt
      const enabledAt =
        plugin.enabledAt instanceof Date
          ? plugin.enabledAt.getTime()
          : typeof plugin.enabledAt === "number"
            ? plugin.enabledAt
            : undefined
      if (!isPluginSuspendEligible({ lastUsedAt, enabledAt, nowMs })) continue
      try {
        if (await this.holdsRequiredService(id)) continue
        await this.suspendPlugin(id, "idle")
        suspended.push(id)
      } catch (error) {
        loggers.manager.warn(`[plugin:${id}] idle suspend failed (ignored):`, error)
      }
    }
    // A consumer that started while its provider was being suspended missed it.
    for (const id of [...this.waitingPlugins]) {
      const consumer = usePluginStore.getState().plugins[id]
      if (consumer && this.runtimeServicesEnabled()) await this.wakeServiceProviders(consumer)
    }
    return suspended
  }

  /**
   * Start the periodic idle sweep, but only when at least one plugin opted into
   * `idleSuspend` (no timer otherwise). Idempotent. The timer is `unref`'d so it
   * never keeps the Node/Tauri process or a test runner alive.
   */
  startIdleSweep(): void {
    if (this.idleSweepTimer) return
    const anyOptIn = Object.values(usePluginStore.getState().plugins).some((plugin) =>
      this.allowsIdleSuspension(plugin.manifest)
    )
    if (!anyOptIn || typeof setInterval !== "function") return
    this.idleSweepTimer = setInterval(() => {
      if (this.idleSweepRunning) return
      this.idleSweepRunning = true
      void this.suspendIdlePlugins().finally(() => {
        this.idleSweepRunning = false
      })
    }, IDLE_SWEEP_INTERVAL_MS)
    ;(this.idleSweepTimer as { unref?: () => void }).unref?.()
  }

  /**
   * Refresh the idle-suspend clock for a plugin (records "used now"). Called by
   * the tool-invocation seam on every dispatch so a plugin driven purely by
   * agent tools isn't idle-suspended mid-use — the slash-command handler does
   * the same on command invocation. No-op for an unknown plugin.
   */
  recordPluginToolUse(pluginId: string): void {
    usePluginStore.getState().updateLastUsedAt(pluginId)
  }

  /** Stop the periodic idle sweep (lifecycle teardown / tests). Idempotent. */
  stopIdleSweep(): void {
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer)
      this.idleSweepTimer = null
    }
    // Put the default identity resolver back. A disposed manager whose closure
    // stayed installed would keep answering for leases it no longer owns, and
    // the next manager's registrations would inherit a dead generation.
    this.interceptorIdentityDisposer?.()
    this.interceptorIdentityDisposer = undefined
  }

  /** Release the manager only after its lifecycle queues and plugin leases are empty. */
  dispose(): Promise<void> {
    const outstanding = new Set([
      ...this.activationLeases.keys(),
      ...this.lifecycleQueues.keys(),
      ...this.lifecycleCoordinator.getIntentOperationPluginIds(this.managerId),
    ])
    if (outstanding.size > 0) {
      throw new PluginManagerTeardownError(
        `plugins still own runtime resources: ${[...outstanding].join(", ")}`
      )
    }
    this.cancelBoot()
    this.slashCatalog?.dispose()
    this.slashCatalog = undefined
    this.hostServicesStop?.()
    this.hostServicesStop = undefined
    for (const registration of this.hostServiceRegistrations.values()) registration.dispose()
    this.hostServiceRegistrations.clear()
    this.vscodeActivationTriggersStop?.()
    this.vscodeActivationTriggersStop = undefined
    this.vscodeWebviewRestorationStop?.()
    this.vscodeWebviewRestorationStop = undefined
    this.pythonEventsUnlisten?.()
    this.pythonEventsUnlisten = null
    this.pythonHostRequestsUnlisten?.()
    this.pythonHostRequestsUnlisten = null
    this.syncedShellAllowlists.clear()
    this.userOverridesUnsubscribe?.()
    this.userOverridesUnsubscribe = null
    this.securityPostureUnsubscribe?.()
    this.securityPostureUnsubscribe = null
    this.initialized = false
    this.disposed = true
    return retirePluginObservers()
  }

  /**
   * Identity for an interceptor registration, read off the activation lease.
   *
   * `scopeId` is the instance id: it changes on every activation, which is what
   * makes a stale handler from a previous generation distinguishable from the
   * live one rather than merely "the same plugin, again".
   */
  private resolveInterceptorIdentity(pluginId: string): InterceptorIdentity {
    const scope = this.disposableScopes.get(pluginId)
    const lease = this.activationLeases.get(pluginId)
    const manifestType = usePluginStore.getState().plugins[pluginId]?.manifest?.type
    return {
      pluginInstanceId: scope?.token.scopeId ?? pluginId,
      generation: lease?.generation ?? scope?.token.generation ?? 0,
      realmId: scope?.token.realmId ?? "global",
      runtime: pluginApiRuntimeForType(manifestType),
    }
  }

  /**
   * Whether the user has explicitly trusted this plugin: the renderer-JS
   * execution of a `frontend`/`hybrid` plugin from a non-inherently-trusted
   * source (frontend trust boundary), or a VS Code extension no Open VSX
   * signature vouches for.
   */
  isFrontendTrusted(pluginId: string): boolean {
    return readPolicy().trustedFrontendPlugins.includes(pluginId)
  }

  /**
   * Grant or revoke the user's renderer-JS trust for one plugin.
   *
   * Revocation takes effect immediately: a plugin whose un-sandboxed JS is
   * already running in the renderer is disabled (or unloaded when it was
   * loaded but never enabled) — otherwise flipping the switch off would only
   * matter on the next load while the untrusted code keeps running.
   */
  async setFrontendTrust(pluginId: string, next: boolean): Promise<void> {
    writeFrontendTrust(pluginId, next)
    if (next) return

    const plugin = usePluginStore.getState().plugins[pluginId]
    if (!plugin || !this.requiresExplicitFrontendTrust(plugin)) return
    if (plugin.status === "enabled") {
      await this.disablePlugin(pluginId, "frontend-trust-revoked")
    } else if (this.loader.isLoaded(pluginId)) {
      await this.unloadPlugin(pluginId)
    }
  }

  /**
   * Whether the frontend trust boundary (ADR 0013) blocks this plugin from
   * loading right now: renderer-JS type, non-inherently-trusted source, and
   * no explicit user grant.
   */
  private requiresExplicitFrontendTrust(plugin: Plugin): boolean {
    if (isInherentlyTrustedFrontendSource(plugin.source)) return false
    if (this.isFrontendTrusted(plugin.manifest.id)) return false
    if (plugin.manifest.type === "vscode-extension") {
      // The manifest's hint; enabling checks the host's receipt.
      return plugin.manifest.vscodeExtension?.signedBy !== "openvsx"
    }
    return runsRendererCode(plugin.manifest.type)
  }

  /**
   * A VS Code extension starts when the host verified its Open VSX signature
   * at install (its receipt), when it is a development folder, or when the
   * user trusted it. Otherwise the user is asked to trust it.
   */
  private async requireVscodeExtensionTrust(plugin: Plugin): Promise<void> {
    const pluginId = plugin.manifest.id
    if (isInherentlyTrustedFrontendSource(plugin.source) || this.isFrontendTrusted(pluginId)) {
      return
    }
    const receipt = await getPluginSignatureVerifier().readVscodeExtensionReceipt(pluginId)
    if (receipt?.verifiedVia === "signature") return
    throw new PluginFrontendTrustError(pluginId, plugin.source, "unsigned-vscode-extension")
  }

  private async verifyPluginSignature(pluginPath: string, pluginId: string): Promise<boolean> {
    try {
      const verifier = getPluginSignatureVerifier()
      const config = verifier.getConfig()

      // Skip verification entirely when the policy neither requires signatures
      // nor forbids untrusted plugins. NOTE: the default policy is
      // requireSignatures:true (ADR 0016 P0-3), so this short-circuit only
      // applies once the user has explicitly relaxed the policy in Settings.
      if (!config.requireSignatures && config.allowUntrusted) {
        return true
      }

      const result = await verifier.verify(pluginPath)
      if (!result.valid) {
        loggers.manager.warn(`Signature verification failed for ${pluginId}:`, result.reason)
      }
      return result.valid
    } catch (error) {
      // If signature verification fails due to missing backend support,
      // allow loading if signatures are not strictly required
      const verifier = getPluginSignatureVerifier()
      const config = verifier.getConfig()
      if (!config.requireSignatures) {
        loggers.manager.warn(
          `Signature verification skipped for ${pluginId}: verification backend unavailable; allowing load because requireSignatures is disabled.`,
          { pluginId, error: error instanceof Error ? error.message : String(error) }
        )
        return true
      }
      loggers.manager.warn(`Signature verification error for ${pluginId}:`, error)
      return false
    }
  }

  private registerPluginPermissions(pluginId: string, permissions: PluginPermission[]): void {
    const guard = getPermissionGuard()
    guard.registerPlugin(pluginId, permissions)
  }

  /**
   * Push silent-tier declared permissions to the Rust ledger via
   * `plugin_permission_grant`, so the host-side gates (Python exec, WASM caps,
   * the native API gateway) see them. Called on ENABLE — declared permissions
   * become host grants only when the plugin is actually active, not at mere
   * discovery/scan time. Dangerous (confirm-tier) permissions are NOT
   * pre-granted host-side — they require interactive consent, which writes the
   * ledger with `grantedBy: "user"` on approval. Idempotent (the Rust command
   * de-dupes on re-enable). No-op in web mode.
   *
   * A permission the person revoked is never mirrored, and one they revoked,
   * forbade or moved to "ask" (by a saved choice, or the strict posture
   * without a saved "allow") is withdrawn from the ledger if an earlier
   * generation or a consent left it granted: the native gates cannot ask, so
   * they must hold exactly what the guard would allow without asking.
   */
  private async mirrorDeclaredPermissionsToLedger(
    pluginId: string,
    permissions: PluginPermission[]
  ): Promise<void> {
    if (!this.canInvokeNativeHost()) return
    const guard = getPermissionGuard()
    const durable = guard.getDurableDecisions(pluginId)
    const withdrawn = permissions.filter(
      (permission) =>
        guard.isRevoked(pluginId, permission) ||
        guard.getTier(pluginId, permission) === "forbid" ||
        durable?.tiers.get(permission) === "confirm" ||
        guard.isPostureConfirmed(pluginId, permission)
    )
    if (withdrawn.length > 0) await this.withdrawPermissionsFromLedger(pluginId, withdrawn)
    for (const permission of permissions) {
      if (guard.isRevoked(pluginId, permission)) continue
      if (guard.getTier(pluginId, permission) !== "silent") continue
      try {
        if (this.config.nodeHostInvoker) {
          await this.invokeNativeHost("plugin_permission_grant", {
            pluginId,
            permission,
            grantedBy: "manifest",
            expiresAt: null,
          })
        } else {
          await grantPluginPermission(pluginId, permission, "manifest")
        }
      } catch (error) {
        // NOT a runtime-cleanup failure. `runtimeCleanupFailures` means "the
        // previous generation's runtime effects could not be confirmed gone",
        // and it feeds `hasUnresolvedActivationResources` — so recording a
        // failed ledger RPC here classified the next activation failure as
        // `dirty` rather than `error`, stamped `runtime: "node"` on it (the
        // headless brain sets `nodeHostInvoker`), and left no
        // `runtimeGeneration`. `confirmIsolatedRuntimeAbsent` needs a
        // generation to probe, so that record was unrecoverable by
        // construction: every first-party plugin declaring a permission
        // refused to activate on every subsequent launch, and the Recover
        // button could not clear it either.
        //
        // Mirroring owns no runtime resources. It is an idempotent host RPC
        // that re-runs on the next enable, so a failure is reported and left
        // behind rather than escalated into runtime dirt.
        recordPluginPointDiagnostic(pluginId, {
          code: "plugin.permission.mirror-failed",
          severity: "warning",
          pointKind: "runtime",
          pointId: permission,
          message: `Declared permission "${permission}" was not mirrored to the host ledger; host-side gates fall back to the renderer guard until the next enable.`,
        })
        recordSilentFailure(
          pluginId,
          {
            site: "manager.registerPluginPermissions.mirror",
            message: `Could not mirror declared permission "${permission}" to the host ledger.`,
            expected: !this.canInvokeNativeHost(),
          },
          error
        )
      }
    }
  }

  /**
   * Revoke from the native ledger whichever of `permissions` it still holds.
   * A failure leaves the stale grant for the next enable to retry and is
   * reported like a failed mirror.
   */
  private async withdrawPermissionsFromLedger(
    pluginId: string,
    permissions: PluginPermission[]
  ): Promise<void> {
    let held: Set<string>
    try {
      held = await this.listLedgerPermissions(pluginId)
    } catch (error) {
      // Unknown ledger state: revoke every withdrawn permission (idempotent).
      recordSilentFailure(
        pluginId,
        {
          site: "manager.withdrawPermissions.list",
          message: "Could not list native permission grants; revoking every withdrawn permission.",
          expected: false,
        },
        error
      )
      held = new Set(permissions)
    }
    for (const permission of permissions) {
      if (!held.has(permission)) continue
      try {
        await this.revokeLedgerPermission(pluginId, permission)
      } catch (error) {
        recordPluginPointDiagnostic(pluginId, {
          // Same code as a failed mirror: the ledger is out of line with the guard.
          code: "plugin.permission.mirror-failed",
          severity: "warning",
          pointKind: "runtime",
          pointId: permission,
          message: `Permission "${permission}" is still granted in the host ledger although it was revoked or set to ask; the next enable retries.`,
        })
        recordSilentFailure(
          pluginId,
          {
            site: "manager.withdrawPermissions.revoke",
            message: `Could not withdraw permission "${permission}" from the host ledger.`,
            expected: false,
          },
          error
        )
      }
    }
  }

  /**
   * Push a plugin's declared `manifest.shellCommands` to the Rust host so the
   * deny-by-default `shell:execute` gate can enforce the allowlist. Called on
   * ENABLE alongside the permission mirror. Best-effort; no-op in web mode
   * (where there is no shell backend at all).
   */
  private async syncShellAllowlistToHost(pluginId: string, commands: string[]): Promise<void> {
    if (!this.canInvokeNativeHost()) return
    // Most plugins declare no shell commands; avoid a redundant IPC roundtrip
    // on every load unless clearing a previously pushed allowlist.
    if (commands.length === 0 && !this.syncedShellAllowlists.has(pluginId)) return
    try {
      await this.invokeNativeHost("plugin_set_shell_allowlist", { pluginId, commands })
      if (commands.length > 0) {
        this.syncedShellAllowlists.add(pluginId)
      } else {
        this.syncedShellAllowlists.delete(pluginId)
      }
    } catch (error) {
      recordSilentFailure(
        pluginId,
        {
          site: "manager.syncShellAllowlistToHost",
          message: "Could not push the shell-command allowlist to the host.",
          expected: !this.canInvokeNativeHost(),
        },
        error
      )
    }
  }

  /**
   * Hand the declared persistent processes to the desktop Host, after the
   * permissions they need (ADR-0277). Whether the plugin can start any here.
   */
  private async declarePersistentProcesses(
    pluginId: string,
    manifest: PluginManifest
  ): Promise<boolean> {
    const declarations = manifest.persistentProcesses ?? []
    if (declarations.length === 0 || !(await persistentProcessesSupported())) return false
    try {
      await followPersistentProcesses()
      const records = await declarePersistentProcesses(
        pluginId,
        declarations,
        manifest.networkAccess?.processes ?? []
      )
      records.forEach(noteProcessRecord)
      return true
    } catch (error) {
      recordSilentFailure(
        pluginId,
        {
          site: "manager.declarePersistentProcesses",
          message: "Could not hand the persistent processes to the host.",
          expected: false,
        },
        error
      )
      return false
    }
  }

  /** Run a teardown that is followed by a new start without ending the processes. */
  private async keepPersistentProcesses(pluginId: string, run: () => Promise<void>): Promise<void> {
    this.keepingProcesses.add(pluginId)
    try {
      await run()
    } finally {
      this.keepingProcesses.delete(pluginId)
      const plugin = usePluginStore.getState().plugins[pluginId]
      // It did not come back, so nothing owns the processes any more.
      if (plugin && plugin.status !== "enabled" && plugin.manifest.persistentProcesses?.length) {
        await this.releasePersistentProcesses(plugin.manifest)
        if (this.canInvokeNativeHost()) {
          await this.revokeLedgerPermission(pluginId, PERSISTENT_PROCESS_PERMISSION).catch(
            () => undefined
          )
        }
      }
    }
  }

  /**
   * Stop the plugin's persistent processes. `forget` also drops their rows, their
   * output and what the user agreed to. The native side cannot tell a disabled
   * plugin from a suspended one, so it has to be told.
   */
  private async releasePersistentProcesses(
    manifest: PluginManifest,
    forget = false
  ): Promise<void> {
    const pluginId = manifest.id
    if (this.keepingProcesses.has(pluginId) && !forget) return
    declineProcessApprovals(pluginId)
    if (!manifest.persistentProcesses?.length && !hasLivePersistentProcess(pluginId)) return
    if (!(await persistentProcessesSupported())) return
    try {
      await releasePersistentProcesses(pluginId, forget)
      if (forget) {
        await refreshPersistentProcesses()
      }
    } catch (error) {
      recordSilentFailure(
        pluginId,
        {
          site: "manager.releasePersistentProcesses",
          message: "Could not stop the persistent processes of the plugin.",
          expected: false,
        },
        error
      )
    }
  }

  /**
   * Push the allowlist the person's edits leave (`effectivePluginNetworkAccess`)
   * into the Rust host. A plugin with no declaration and no edits pushes
   * nothing at load (the host denies it by default); `clearWhenUndeclared`
   * pushes an empty list instead, which withdraws a grant the person just
   * took back from a running plugin.
   */
  private async syncEffectiveNetworkAllowlistToHost(
    pluginId: string,
    manifest: PluginManifest,
    clearWhenUndeclared: boolean
  ): Promise<void> {
    const network = effectivePluginNetworkAccess(pluginId, manifest.networkAccess)
    if (network?.allowedDomains || network?.rules) {
      const rules = network.rules ?? []
      await this.syncNetworkAllowlistToHost(
        pluginId,
        network.allowedDomains ?? rules.map((rule) => rule.domain),
        rules
      )
      return
    }
    if (clearWhenUndeclared) await this.syncNetworkAllowlistToHost(pluginId, [], [])
  }

  /**
   * A person changed a plugin's overrides in settings. Things decided per call
   * (agent tool lists, `ctx.network`, host-tool clamps, config reads) follow
   * on their own; the Rust egress allowlist was pushed at load, so a running
   * plugin gets the edited one now.
   */
  private async applyUserOverridesToRunningPlugin(pluginId: string): Promise<void> {
    const plugin = usePluginStore.getState().plugins[pluginId]
    if (!plugin || (plugin.status !== "enabled" && !this.isPluginActivating(pluginId))) return
    await this.syncEffectiveNetworkAllowlistToHost(pluginId, plugin.manifest, true)
  }

  /**
   * The security posture changed. The guard and `ctx.network` read it on
   * every call; the native host holds what was pushed at load. For every
   * running plugin, re-mirror the declared permissions (strict withdraws the
   * silent grants that now ask each call, balanced grants them back) and push
   * the effective egress allowlist again (strict takes `*` out of it).
   * A webview CSP or Node scope fixed at load follows at the next reload
   * ({@link listPostureReloadCandidates}).
   */
  private async applySecurityPostureToRunningPlugins(): Promise<void> {
    const plugins = usePluginStore.getState().plugins
    await Promise.all(
      Object.entries(plugins)
        .filter(
          ([pluginId, plugin]) => plugin.status === "enabled" || this.isPluginActivating(pluginId)
        )
        .map(async ([pluginId, plugin]) => {
          await this.mirrorDeclaredPermissionsToLedger(pluginId, plugin.manifest.permissions || [])
          await this.syncEffectiveNetworkAllowlistToHost(pluginId, plugin.manifest, true)
        })
    )
  }

  /**
   * Enabled plugins whose webview CSP or Node scope was fixed at load from
   * an allowlist the security posture changes (`*` entries): after a posture
   * change they keep the old list until they reload, so the Governance view
   * offers the reload.
   */
  listPostureReloadCandidates(): string[] {
    return Object.entries(usePluginStore.getState().plugins)
      .filter(
        ([pluginId, plugin]) =>
          plugin.status === "enabled" &&
          postureChangesFixedNetworkSurface(pluginId, plugin.manifest)
      )
      .map(([pluginId]) => pluginId)
      .sort()
  }

  /** Push the manifest's domain/method/path policy into the Rust host. */
  private async syncNetworkAllowlistToHost(
    pluginId: string,
    domains: string[],
    rules: NonNullable<PluginManifest["networkAccess"]>["rules"] = []
  ): Promise<void> {
    if (!this.canInvokeNativeHost()) return
    try {
      await this.invokeNativeHost("plugin_set_network_allowlist", { pluginId, domains, rules })
    } catch (error) {
      recordSilentFailure(
        pluginId,
        {
          site: "manager.syncNetworkAllowlistToHost",
          message: "Could not push the network egress allowlist to the host.",
          expected: !this.canInvokeNativeHost(),
        },
        error
      )
    }
  }

  /** Tell the Host which endpoints the plugin may ask the user for (ADR-0279). */
  private async syncEndpointsToHost(pluginId: string, manifest: PluginManifest): Promise<void> {
    if (!manifest.endpoints?.length || !this.canInvokeNativeHost()) return
    try {
      await this.invokeNativeHost("plugin_endpoint_host", {
        request: endpointDeclareRequest(pluginId, manifest),
      })
    } catch (error) {
      recordSilentFailure(
        pluginId,
        {
          site: "manager.syncEndpointsToHost",
          message: "Could not hand the declared endpoints to the host.",
          expected: false,
        },
        error
      )
    }
  }

  private commandActivationEvents(events: readonly PluginActivationEvent[]): string[] {
    return events
      .filter((event) => typeof event === "string" && event.startsWith("onCommand:"))
      .map((event) => event.slice("onCommand:".length))
      .filter(Boolean)
  }

  private parseActivationSpec(manifest: PluginManifest): ParsedActivationSpec {
    const cached = this.activationSpecCache.get(manifest)
    if (cached) return cached
    const rawEvents = [
      ...(manifest.activationEvents || []),
      ...(manifest.extensions ?? []).map((extension) => `onView:${extension.point}` as const),
    ].filter((event): event is PluginActivationEvent => typeof event === "string")

    const startup = Boolean(
      manifest.activateOnStartup || rawEvents.includes("startup") || rawEvents.includes("onStartup")
    )

    const commandEvents = this.commandActivationEvents(rawEvents)

    const toolEvents = rawEvents
      .filter((event) => event.startsWith("onTool:") || event.startsWith("onAgentTool:"))
      .map((event) =>
        event.startsWith("onTool:")
          ? event.slice("onTool:".length)
          : event.slice("onAgentTool:".length)
      )
      .filter(Boolean)

    const viewEvents = rawEvents
      .filter((event) => event.startsWith("onView:"))
      .map((event) => event.slice("onView:".length))
      .filter(Boolean)

    // VS Code-style `onUri`: the plugin activates when a deep-link addressed to
    // it arrives. Accept the bare `onUri` and the `onUri:*` wildcard form.
    const uriActivation = rawEvents.some((event) => event === "onUri" || event.startsWith("onUri:"))

    const languageEvents = rawEvents
      .filter((event) => event.startsWith("onLanguage:"))
      .map((event) => event.slice("onLanguage:".length))
      .filter(Boolean)

    const workspaceContains = rawEvents.some(
      (event) =>
        event.startsWith("workspaceContains:") && event.length > "workspaceContains:".length
    )

    const authenticationEvents = rawEvents
      .filter(
        (event) =>
          event === "onAuthenticationRequest" || event.startsWith("onAuthenticationRequest:")
      )
      .map((event) =>
        event === "onAuthenticationRequest" ? "*" : event.slice("onAuthenticationRequest:".length)
      )
      .filter(Boolean)

    for (const event of rawEvents) {
      const validation = validateActivationEvent(event, {
        governanceMode: this.pluginPointGovernanceMode,
      })

      for (const diagnostic of validation.diagnostics) {
        const diagnosticKey = `${manifest.id}:${event}:${diagnostic.code}`
        if (this.warnedActivationEvents.has(diagnosticKey)) {
          continue
        }
        this.warnedActivationEvents.add(diagnosticKey)
        recordPluginPointDiagnostic(manifest.id, diagnostic)
        const message = `[plugin:${manifest.id}] ${diagnostic.message}`
        if (diagnostic.severity === "error") {
          loggers.manager.error(message)
        } else {
          loggers.manager.warn(message)
        }
      }

      if (!validation.allowed) {
        throw new Error(
          `Activation event "${event}" is blocked by plugin point governance mode "${this.pluginPointGovernanceMode}".`
        )
      }
    }

    const parsed = {
      managedEvents: rawEvents.filter((event) =>
        /^(onCustomEditor|onFileSystem|onDebugResolve|onNotebook|onWalkthrough):/.test(event)
      ),
      webviewPanels: rawEvents
        .filter((event) => event.startsWith("onWebviewPanel:"))
        .map((event) => event.slice("onWebviewPanel:".length))
        .filter(Boolean),
      terminalProfiles: rawEvents
        .filter((event) => event.startsWith("onTerminalProfile:"))
        .map((event) => event.slice("onTerminalProfile:".length))
        .filter(Boolean),
      terminal: rawEvents.includes("onTerminal"),
      chatParticipants: rawEvents
        .filter((event) => event.startsWith("onChatParticipant:"))
        .map((event) => event.slice("onChatParticipant:".length))
        .filter(Boolean),
      languageModelTools: rawEvents
        .filter((event) => event.startsWith("onLanguageModelTool:"))
        .map((event) => event.slice("onLanguageModelTool:".length))
        .filter(Boolean),
      taskTypes: rawEvents
        .filter((event) => event.startsWith("onTaskType:"))
        .map((event) => event.slice("onTaskType:".length))
        .filter(Boolean),
      startup,
      commandEvents,
      toolEvents,
      viewEvents,
      uriActivation,
      languageEvents,
      workspaceContains,
      authenticationEvents,
      rawEvents,
    }
    this.activationSpecCache.set(manifest, parsed)
    return parsed
  }

  /**
   * A VS Code extension the user enabled still starts only when its activation
   * events say so, as in VS Code: at launch for `startup`, otherwise on the
   * event (`lib/plugin/vscode-shim/activation-triggers.ts` fires the ones the
   * editor and the workspace produce). View-only contributions also wait
   * for their surface. Other explicit enables restore at launch.
   */
  private startsOnItsEvents(manifest: PluginManifest): boolean {
    if (manifest.type === "vscode-extension")
      return manifest.vscodeExtension?.activationPlanned === true
    const events = manifest.activationEvents
    return (
      !manifest.activateOnStartup &&
      !!events?.length &&
      events.every((event) => event.startsWith("onView:"))
    )
  }

  private isInStartupScope(plugin: Plugin): boolean {
    return this.startupScope?.(plugin) ?? true
  }

  /**
   * Start what {@link PluginManagerConfig.startupScope} left out of the boot,
   * for a host that turns out to need all of it. Does nothing the second time.
   */
  async startRemainingPlugins(): Promise<void> {
    if (!this.startupScope) return
    this.startupScope = undefined
    await this.restorePluginStates()
    await this.handleActivationEvent("startup")
  }

  private shouldActivateOnStartup(manifest: PluginManifest): boolean {
    try {
      return this.parseActivationSpec(manifest).startup
    } catch (error) {
      loggers.manager.warn(`[plugin:${manifest.id}] startup activation evaluation failed:`, error)
      return false
    }
  }

  private matchesActivation(eventPattern: string, value: string): boolean {
    const normalizedPattern = eventPattern.trim().toLowerCase()
    const normalizedValue = value.trim().toLowerCase()
    if (normalizedPattern === "*") return true
    if (!normalizedPattern.includes("*")) {
      return normalizedPattern === normalizedValue
    }

    let compiled = this.activationPatternCache.get(normalizedPattern)
    if (!compiled) {
      const escaped = normalizedPattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const wildcardPattern = escaped.replace(/\\\*/g, ".*")
      compiled = new RegExp(`^${wildcardPattern}$`)
      this.activationPatternCache.set(normalizedPattern, compiled)
    }
    return compiled.test(normalizedValue)
  }

  private shouldActivateForEvent(
    manifest: PluginManifest,
    event: PluginActivationRuntimeEvent
  ): boolean {
    const spec = this.parseActivationSpec(manifest)

    if (event === "startup") {
      return spec.startup
    }
    if (event === "onTerminal") return spec.terminal
    if (/^(onCustomEditor|onFileSystem|onDebugResolve|onNotebook|onWalkthrough):/.test(event))
      return spec.managedEvents.some((pattern) => this.matchesActivation(pattern, event))
    if (event.startsWith("onTaskType:")) {
      const type = event.slice("onTaskType:".length)
      return type === "*"
        ? spec.taskTypes.length > 0
        : spec.taskTypes.some((pattern) => this.matchesActivation(pattern, type))
    }

    for (const [prefix, patterns] of [
      ["onChatParticipant:", spec.chatParticipants],
      ["onLanguageModelTool:", spec.languageModelTools],
      ["onWebviewPanel:", spec.webviewPanels],
      ["onTerminalProfile:", spec.terminalProfiles],
    ] as const) {
      if (event.startsWith(prefix)) {
        const value = event.slice(prefix.length)
        return value === "*"
          ? patterns.length > 0
          : patterns.some((pattern) => this.matchesActivation(pattern, value))
      }
    }

    if (event.startsWith("onCommand:")) {
      const command = event.slice("onCommand:".length)
      const matches = (name: string) =>
        spec.commandEvents.some((pattern) => this.matchesActivation(pattern, name))
      if (matches(command)) return true
      return (
        manifest.commands?.some((def) => {
          const names = commandNames(def.id, manifestSlashCommands(manifest.id, def))
          return names.includes(command) && names.some(matches)
        }) ?? false
      )
    }

    if (event.startsWith("onTool:")) {
      const tool = event.slice("onTool:".length)
      return spec.toolEvents.some((pattern) => this.matchesActivation(pattern, tool))
    }

    if (event.startsWith("onView:")) {
      const view = event.slice("onView:".length)
      return spec.viewEvents.some((pattern) => this.matchesActivation(pattern, view))
    }

    if (event.startsWith("onUri:")) {
      // The router fires `onUri:<pluginId>`; only the addressed plugin that
      // declared `onUri` activates.
      const targetPluginId = event.slice("onUri:".length)
      return spec.uriActivation && targetPluginId === manifest.id
    }

    if (event.startsWith("onLanguage:")) {
      const language = event.slice("onLanguage:".length)
      return spec.languageEvents.some((pattern) => this.matchesActivation(pattern, language))
    }

    if (event.startsWith("workspaceContains:")) {
      // The host evaluates a plugin's globs itself and addresses the plugin
      // whose glob matched, as `onUri:` addresses the plugin a link names.
      return spec.workspaceContains && event.slice("workspaceContains:".length) === manifest.id
    }

    if (event.startsWith("onAuthenticationRequest:")) {
      const providerId = event.slice("onAuthenticationRequest:".length)
      return spec.authenticationEvents.some(
        (pattern) => pattern === "*" || this.matchesActivation(pattern, providerId)
      )
    }

    // Unknown runtime event prefix — never activate (previously this fell
    // through to an `onTool:` slice, mis-matching non-tool events).
    return false
  }

  /** A verified live Pro IDE proxy must not reinstall itself while its callback waits. */
  async activateManagedIdeContribution(
    pluginId: string,
    event: PluginActivationRuntimeEvent
  ): Promise<void> {
    if ((await this.lifecycleState.read(pluginId)).intent === "disabled")
      throw new Error(`Managed IDE plugin ${pluginId} is disabled`)
    this.managedIdeWakeups.set(pluginId, (this.managedIdeWakeups.get(pluginId) ?? 0) + 1)
    try {
      await this.handleActivationEvent(event, { targetPluginId: pluginId })
      const separator = event.indexOf(":")
      const prefix = `cognia.${pluginId}.`
      const suffix = event.slice(separator + 1)
      if (separator > 0 && suffix.startsWith(prefix))
        await this.handleActivationEvent(
          `${event.slice(0, separator + 1)}${suffix.slice(prefix.length)}` as PluginActivationRuntimeEvent,
          { targetPluginId: pluginId }
        )
    } finally {
      const remaining = (this.managedIdeWakeups.get(pluginId) ?? 1) - 1
      if (remaining) this.managedIdeWakeups.set(pluginId, remaining)
      else this.managedIdeWakeups.delete(pluginId)
    }
  }

  isPluginActivating(pluginId: string): boolean {
    return this.activationCompletions.has(pluginId)
  }

  async handleActivationEvent(
    event: PluginActivationRuntimeEvent,
    options?: { initiatorPluginId?: string; targetPluginId?: string; hostCommandContext?: object }
  ): Promise<void> {
    const store = usePluginStore.getState()
    if (this.disposed || this.bootCancelled) return
    const initiator = options?.initiatorPluginId
      ? store.plugins[options.initiatorPluginId]
      : undefined
    const reentrantActivation = Boolean(
      options?.initiatorPluginId &&
      (this.isPluginActivating(options.initiatorPluginId) ||
        this.enableInFlight.has(options.initiatorPluginId) ||
        initiator?.status === "loading" ||
        initiator?.status === "enabling")
    )
    const plugins = Object.values(store.plugins)
    const pluginsById = new Map(plugins.map((plugin) => [plugin.manifest.id, plugin]))

    const candidates = plugins.filter((plugin) => {
      const id = plugin.manifest.id
      if (options?.targetPluginId && id !== options.targetPluginId) return false
      if (reentrantActivation && id === options?.initiatorPluginId) return false
      if (plugin.status === "enabled" && !this.isPluginActivating(id)) return false
      if (
        this.shouldActivateForEvent(plugin.manifest, event) &&
        (event !== "startup" || this.isInStartupScope(plugin))
      )
        return true
      if (plugin.status !== "suspended" && !this.isPluginActivating(id)) return false
      // An owner may have registered its tool dynamically at startup. An
      // explicit target always wins, even without a lazy activation declaration.
      if (options?.targetPluginId) return true
      if (event.startsWith("onView:")) return false
      if (event.startsWith("onTool:")) {
        const toolName = event.slice("onTool:".length)
        return plugin.manifest.tools?.some((tool) => tool.name === toolName)
      }
      if (event.startsWith("onCommand:")) {
        const commandId = event.slice("onCommand:".length)
        return plugin.manifest.commands?.some((command) =>
          commandNames(command.id, manifestSlashCommands(id, command)).includes(commandId)
        )
      }
      return plugin.status === "suspended"
    })
    // An unaddressed tool with no known owner can only be rediscovered by
    // waking suspended runtimes. Owner-addressed invocations never fan out.
    if (!candidates.length && !options?.targetPluginId && event.startsWith("onTool:")) {
      for (const plugin of plugins) {
        if (
          plugin.status === "suspended" &&
          !(reentrantActivation && plugin.manifest.id === options?.initiatorPluginId)
        )
          candidates.push(plugin)
      }
    }

    // Read only the matched dependency closures. A user-disabled leaf
    // prevents activating even a sibling of that leaf on an automatic path.
    const required = this.requiredPluginClosure(candidates.map((plugin) => plugin.manifest.id))
    const intents = new Map(
      await Promise.all(
        [...required].map(async (id) => [id, (await this.lifecycleState.read(id)).intent] as const)
      )
    )

    const activateCandidate = async (plugin: Plugin) => {
      const pluginId = plugin.manifest.id
      if (this.activationWithdrawn(pluginId)) return
      // ADR-0260: a held plugin must never reach the breaker or error surfaces.
      if (!this.startupVerdict(plugin).admitted) return
      if (this.isAutomaticActivationBlocked(plugin, pluginsById, intents)) return

      // Independent requests need the committed registrations. A query from
      // inside activate() can consume only already registered contributions.
      const pending = this.activationCompletions.get(pluginId)
      if (pending) {
        if (!reentrantActivation) await pending
        return
      }
      if (usePluginStore.getState().plugins[pluginId]?.status === "enabled") return
      // Activation circuit breaker: a plugin that throws on every matching
      // event would otherwise be re-attempted (and toast-spammed) on every
      // tool call / command forever. After repeated failures the breaker opens
      // and we skip re-running its activation until the cooldown half-opens it
      // (automatic recovery if the plugin was fixed/reloaded). Gate lives ONLY
      // here, so a manual user-initiated enablePlugin is never breaker-suppressed.
      const breaker = getOrCreateBreaker(activationBreakerKey(pluginId), {
        failureThreshold: LOAD_RESILIENCE.breaker.failureThreshold,
        cooldownMs: LOAD_RESILIENCE.breaker.cooldownMs,
        successThreshold: LOAD_RESILIENCE.breaker.successThreshold,
      })
      if (!breaker.canPass()) {
        loggers.manager.debug(
          `[plugin:${pluginId}] activation suppressed for "${event}" (circuit open)`
        )
        return
      }

      let complete!: () => void
      const completion = new Promise<void>((resolve) => {
        complete = resolve
      })
      this.activationCompletions.set(pluginId, completion)
      try {
        // A suspended plugin is resumed (fires onResume, reuses its preserved
        // permissions/i18n) rather than re-enabled, so it sees a transparent
        // wake — not a fresh enable.
        const activate = async () => {
          if (plugin.status === "suspended") {
            await this.resumePlugin(pluginId, `activation:${event}`)
          } else {
            await this.enablePlugin(pluginId, `activation:${event}`)
          }
        }
        const execution =
          hostCommandExecution(options?.hostCommandContext) ??
          (options?.initiatorPluginId
            ? pluginExecutionContext(options.initiatorPluginId)
            : undefined)
        if (execution) await withPluginExecutionContext(pluginId, execution, activate)
        else await activate()
        breaker.recordSuccess()
      } catch (error) {
        // No longer swallowed: surface the failure everywhere the user/auditor
        // can see it, and feed the breaker so chronic failures self-suppress.
        breaker.recordFailure()
        const message = error instanceof Error ? error.message : String(error)
        recordActivationFailure(pluginId, event, error, Date.now())
        usePluginStore.getState().setPluginError(pluginId, message)
        if (!(error instanceof Error && this.notifiedEnableFailures.get(error) === pluginId)) {
          dispatchPluginError({
            pluginId,
            pluginName: plugin.manifest.name || pluginId,
            stage: "activation",
            message,
            severity: "error",
            recoverable: true,
          })
        }
        recordSilentFailure(
          pluginId,
          {
            site: "manager.handleActivationEvent",
            message: `activation failed for "${event}"`,
            expected: false,
          },
          error
        )
        loggers.manager.warn(`[plugin:${pluginId}] activation failed for event "${event}":`, error)
      } finally {
        if (this.activationCompletions.get(pluginId) === completion)
          this.activationCompletions.delete(pluginId)
        complete()
      }
    }
    const limit = this.config.maxLoadConcurrency ?? DEFAULT_MAX_LOAD_CONCURRENCY
    const parallel = candidates.filter((plugin) => !this.activatesAlone(plugin.manifest.id))
    await runWithConcurrency(parallel, limit, activateCandidate)
    for (const plugin of candidates) {
      if (this.activatesAlone(plugin.manifest.id)) await activateCandidate(plugin)
    }
  }

  /**
   * Reconcile the plugin store against the native runtime's status ledger.
   *
   * The ledger is deliberately narrow, so this pass is too. Rust returns
   * `PluginRuntimeSnapshot { plugin_id, version, status, last_error,
   * loaded_at, install_path }` (crates/cognia-plugin-runtime/src/lib.rs) —
   * there is no manifest and no source on it, so nothing can be *discovered*
   * from here. `scanPlugins()` owns discovery and every caller
   * (`initialize`, the rollback refresh, the updater refresh) runs it
   * immediately before this, so a ledger id the store has never seen is
   * skipped rather than materialized into a manifest-less ghost record.
   *
   * Two traps constrain what may be adopted:
   *
   * 1. The ledger is IN-MEMORY. `PluginRuntimeState::new` starts with an empty
   *    map and nothing seeds it from disk (pinned by the Rust
   *    `state_starts_empty` test), so on a genuine cold start this is a no-op.
   *    It only carries entries inside a live host process — after a renderer
   *    reload, and on the rollback/updater refresh paths.
   * 2. Because of that reload case, a live-claiming status must never be
   *    adopted. `restorePluginStates()` only enables plugins still marked
   *    `installed`, and `handleActivationEvent()` skips anything already
   *    marked `enabled` — so writing a stale `enabled` back into the store
   *    after a reload would strand the plugin in BOTH restore paths: rendered
   *    as enabled, never actually loaded into the fresh JS context. The JS
   *    runtime, not the native ledger, is the authority on whether a plugin
   *    instance exists here.
   *
   * What survives both constraints is `error`: a terminal, native-side
   * failure the store would otherwise render as a healthy `installed` plugin.
   * Adopting it cannot strand anything, because `enablePlugin()` gates on
   * intent/dirty/already-enabled and never on `error`, so the user can still
   * enable the plugin by hand. Every other ledger status either asserts
   * liveness (unsafe per trap 2) or restates the persisted lifecycle intent
   * that `restorePluginStates()` already reads directly — where a stale
   * ledger value could only wrongly suppress a legitimate restore.
   */
  async syncRuntimeState(): Promise<void> {
    const store = usePluginStore.getState()
    // Persist the existing dirty/recovery projection even for disabled plugins,
    // so their detail header offers Retry Cleanup after an interrupted update.
    // Reading also settles a restart that an earlier Host asked for.
    for (const pluginId of Object.keys(store.plugins)) {
      if (
        getPluginBackupManager().getPendingUpdateRestore(pluginId) ||
        (await this.lifecycleState.read(pluginId)).restartRequired
      )
        await this.getPluginLifecycleState(pluginId)
    }

    // Only the Tauri shell has a backend status ledger to sync from; browser
    // and mobile have no native invoke bridge.
    if (this.runtimeProfile !== "tauri" || !canUseTauriInvoke()) {
      return
    }

    try {
      // `plugin_get_all` is the list-shaped command (src-tauri/src/lib.rs
      // generate_handler!); it takes no arguments. Its per-plugin sibling
      // `plugin_runtime_snapshot` REQUIRES a `pluginId` and returns a single
      // record, so it can never serve this pass.
      const snapshots = await invoke<PluginRuntimeSnapshot[]>("plugin_get_all")
      if (!Array.isArray(snapshots)) {
        loggers.manager.warn("plugin_get_all returned a non-array payload; skipping runtime sync")
        return
      }

      for (const snapshot of snapshots) {
        // Wire shape is snake_case: the Rust struct carries no
        // `serde(rename_all)`, so these field names are load-bearing.
        const pluginId = snapshot?.plugin_id
        if (!pluginId) continue

        const existing = store.plugins[pluginId]
        if (!existing) {
          // No manifest on the ledger, so this cannot be discovered here.
          loggers.manager.debug(
            `[plugin:${pluginId}] present in the runtime ledger but not in the store; skipping`
          )
          continue
        }

        // `status` is a free-form String on the Rust side (`upsert_status`
        // preserves any value verbatim), so it must be validated before it
        // reaches a typed store setter.
        if (snapshot.status === RESTART_REQUIRED_STATUS) continue
        if (!isPluginStatus(snapshot.status)) {
          loggers.manager.warn(
            `[plugin:${pluginId}] unrecognized runtime status "${snapshot.status}"; ignoring`
          )
          continue
        }

        if (snapshot.status !== "error" || existing.status === "error") continue

        store.setPluginError(pluginId, snapshot.last_error || "Plugin runtime reported an error")
      }
    } catch (error) {
      // Non-fatal: the command is absent on hosts without the plugin runtime.
      loggers.manager.debug("Runtime state sync skipped:", error)
    }
  }

  private async syncBackendStatus(pluginId: string, status: LedgerStatus): Promise<void> {
    if (!this.canInvokeNativeHost()) return
    const running = status === "loaded" || status === "enabled"
    const restart = !running && (await this.lifecycleState.read(pluginId)).restartRequired
    await this.writeBackendStatus(pluginId, restart ? RESTART_REQUIRED_STATUS : status)
  }

  private async writeBackendStatus(
    pluginId: string,
    status: LedgerStatus | typeof RESTART_REQUIRED_STATUS
  ): Promise<void> {
    try {
      // `plugin_set_status` writes the status ledger; `plugin_set_state`
      // (the previously-invoked command) only persists opaque runtime_state and
      // ignored the status entirely, so this sync was a silent no-op.
      await this.invokeNativeHost("plugin_set_status", { pluginId, status })
    } catch (error) {
      recordSilentFailure(
        pluginId,
        {
          site: "manager.syncBackendStatus",
          message: `Failed to sync plugin status to backend (${status}).`,
          expected: !this.canInvokeNativeHost(),
        },
        error
      )
    }
  }

  private async listLedgerPermissions(pluginId: string): Promise<Set<string>> {
    if (!this.config.nodeHostInvoker) return new Set(await listPluginPermissions(pluginId))
    const grants = await this.invokeNativeHost<Array<string | { permission?: unknown }>>(
      "plugin_permission_list",
      { pluginId }
    )
    const permissions = new Set<string>()
    for (const grant of grants) {
      const permission = typeof grant === "string" ? grant : grant?.permission
      if (typeof permission === "string" && permission) permissions.add(permission)
    }
    return permissions
  }

  private revokeLedgerPermission(pluginId: string, permission: string): Promise<unknown> {
    return this.config.nodeHostInvoker
      ? this.invokeNativeHost("plugin_permission_revoke", { pluginId, permission })
      : revokePluginPermission(pluginId, permission)
  }

  private async revokePluginPermissions(
    pluginId: string,
    permissions: PluginPermission[]
  ): Promise<void> {
    const guard = getPermissionGuard()
    if (typeof (guard as { revokeAll?: (id: string) => void }).revokeAll === "function") {
      ;(guard as { revokeAll: (id: string) => void }).revokeAll(pluginId)
    } else {
      guard.unregisterPlugin(pluginId)
      guard.registerPlugin(pluginId, [])
    }

    // A paired renderer owns its local grants. The old Host keeps its own
    // ledger when the renderer detaches, even when that Host is offline.
    if (!this.canInvokeNativeHost()) return
    const permissionSet = new Set<string>(permissions)
    try {
      const granted = await this.listLedgerPermissions(pluginId)
      for (const permission of granted) permissionSet.add(permission)
    } catch (error) {
      recordSilentFailure(
        pluginId,
        {
          site: "manager.revokePluginPermissions.list",
          message: "Could not enumerate granted permissions; revoking declared set only.",
          expected: false,
        },
        error
      )
    }

    // Taking this grant back ends the processes, and the plugin is about to
    // start again and get the same grant.
    if (this.keepingProcesses.has(pluginId)) permissionSet.delete(PERSISTENT_PROCESS_PERMISSION)

    const revokeFailures: Array<{ permission: string; error: unknown }> = []
    for (const permission of permissionSet) {
      try {
        await this.revokeLedgerPermission(pluginId, permission)
      } catch (error) {
        revokeFailures.push({ permission, error })
      }
    }
    if (revokeFailures.length > 0) {
      recordSilentFailure(
        pluginId,
        {
          site: "manager.revokePluginPermissions.revoke",
          message: `Failed to revoke ${revokeFailures.length} permission(s) on backend: ${revokeFailures
            .map((f) => f.permission)
            .join(", ")}.`,
          expected: false,
        },
        revokeFailures[0].error
      )
    }
  }

  private async deactivatePluginRuntime(
    pluginId: string,
    options: { unloadModule: boolean }
  ): Promise<void> {
    const plugin = usePluginStore.getState().plugins[pluginId]
    // A question of a plugin that stops has nobody left to answer to.
    declineEndpointRequests(pluginId)

    const definition = this.loader.getDefinition(pluginId)
    // No context means activate() never ran, so there is nothing of the
    // plugin's to tear down — and a deactivate() handed `undefined` is exactly
    // what taught plugins to write `ctx?.` on a fully mounted context.
    const deactivateContext = this.contexts.get(pluginId)
    if (definition?.deactivate && deactivateContext) {
      // Swallow-and-record (W6.2): a throwing deactivate() must not abort the
      // teardown below, or the plugin leaks permissions/IPC/WASM grants.
      //
      // The context MUST be passed: `PluginDefinition.deactivate` takes an
      // optional `PluginContext`, and every first-party plugin that owns a
      // resource the host cannot reclaim — a `setInterval` clipboard poller,
      // an imperatively-registered slash command — guards its teardown with
      // `if (ctx?.pluginId)`. Calling this with no argument made all of those
      // guards fail closed, so the resources survived disable/suspend
      // (a clipboard read loop outliving a revoked `clipboard:read` grant).
      // `this.contexts.delete(pluginId)` runs AFTER this in every caller, so
      // the entry is still live here.
      try {
        await withTimeout(
          Promise.resolve(definition.deactivate(deactivateContext)),
          LIFECYCLE_HOOK_TIMEOUT_MS,
          `plugin.deactivate:${pluginId}`
        )
      } catch (error) {
        const runtimeGeneration = this.loader.getRuntimeGeneration(pluginId)
        this.runtimeCleanupFailures.set(pluginId, {
          runtime: plugin ? this.runtimeKindForPlugin(plugin) : "frontend",
          error,
          ...(runtimeGeneration ? { runtimeGeneration } : {}),
        })
        recordSilentFailure(
          pluginId,
          {
            site: "manager.deactivatePluginRuntime.deactivate",
            message: "Plugin deactivate() threw; continuing teardown.",
            expected: false,
          },
          error
        )
      }
    }

    // Only a bound generation proves a Python runtime was loaded. Without one
    // (web/test hosts, or a load that failed before the host replied) there is
    // nothing to unload, and recording a cleanup failure would leave the plugin
    // dirty with no generation any retry could retire.
    if (
      plugin &&
      (plugin.manifest.type === "python" || plugin.manifest.type === "hybrid") &&
      this.pythonRuntimeGenerations.has(pluginId)
    ) {
      try {
        await this.unloadPythonPlugin(pluginId)
      } catch (error) {
        const runtimeGeneration = this.pythonRuntimeGenerations.get(pluginId)
        if (runtimeGeneration) {
          this.runtimeCleanupFailures.set(pluginId, {
            runtime: "python",
            error,
            runtimeGeneration,
          })
        }
        recordSilentFailure(
          pluginId,
          {
            site: "manager.deactivatePluginRuntime.python.unload",
            message: "Failed to unload Python plugin module.",
            expected: false,
          },
          error
        )
      }
    }

    // Drop the plugin's live inter-plugin messaging so a deactivated plugin
    // stops receiving IPC/events and a re-enable/resume doesn't accumulate
    // duplicate subscriptions. This is the non-destructive clear (subscriptions
    // + exposed methods + event-bus listeners) shared by disable / unload /
    // suspend — it deliberately leaves the IPC registration + permissions in
    // place. Full unload additionally calls `getPluginIPC().unregisterPlugin`
    // to drop registration/permissions/breakers (see `unloadPlugin`).
    getPluginIPC().unsubscribe(pluginId)
    getPluginIPC().unexpose(pluginId)
    getMessageBus().offAll(pluginId)

    if (options.unloadModule) {
      await this.loader.unload(pluginId)
    }
  }

  private async dispatchManifestCommand(
    pluginId: string,
    command: string,
    args: string[],
    context?: PluginCommandContext
  ) {
    const start = this.firstCommands.has(pluginId) ? undefined : globalThis.performance?.now()
    this.firstCommands.add(pluginId)
    try {
      return await this.hooksManager.dispatchOnCommand(command, args, context, pluginId)
    } finally {
      if (start !== undefined)
        measureRange(`plugin:first-command:${pluginId}`, start, performance.now())
    }
  }

  private toRuntimePluginCommand(
    pluginId: string,
    manifestCommand: PluginManifestCommandDef
  ): PluginCommand {
    const namespacedId = `${pluginId}.${manifestCommand.id}`
    return {
      id: namespacedId,
      name: manifestCommand.name,
      description: manifestCommand.description,
      icon: manifestCommand.icon,
      execute: async () => {
        // Palette invocation has no chat session to answer into, so a
        // structured result's `message` has nowhere to go here; the slash path
        // below is the surface that renders it.
        await this.dispatchManifestCommand(pluginId, manifestCommand.id, [])
      },
    }
  }

  private async registerPluginSlashCommand(
    pluginId: string,
    manifestCommand: PluginManifestCommandDef,
    namespacedId: string
  ): Promise<void> {
    const commandName = manifestCommand.id.toLowerCase()
    const registrationList = this.registeredSlashCommandsByPlugin.get(pluginId) || []

    try {
      const { getSlashCommand, registerSlashCommand } =
        await import("@/lib/slash-commands/registry")
      if (getSlashCommand(namespacedId)) {
        loggers.manager.warn(
          `[plugin:${pluginId}] slash command conflict "${commandName}" - keeping existing registration`
        )
        this.registeredSlashCommandsByPlugin.set(pluginId, registrationList)
        return
      }

      const handler = async (args: string, ctx?: SlashCommandContext) => {
        // Refresh the idle-suspend clock on command invocation (mirrors the
        // tool-dispatch refresh) so command-driven plugins aren't suspended
        // between uses.
        usePluginStore.getState().updateLastUsedAt(pluginId)
        // Manifest hooks expect `string[]` args; `dispatchSlashCommand` hands
        // us the post-`/cmd ` tail as a single string. Splitting on
        // whitespace mirrors how the chat composer used to forward them.
        const argv = args.trim().length > 0 ? args.trim().split(/\s+/) : []
        // Forward the invoking session/character. Without it a plugin has no
        // way to bill its model calls to the session the user typed in — and on
        // the CLI, where nothing is ambient, it simply cannot reach a provider.
        const invocation = {
          rawArgs: args,
          ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
          ...(ctx?.characterId ? { characterId: ctx.characterId } : {}),
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
          ...(ctx?.reportProgress ? { reportProgress: ctx.reportProgress } : {}),
          ...(ctx?.quickAction ? { quickAction: ctx.quickAction } : {}),
        }
        const dispatch = () =>
          this.dispatchManifestCommand(pluginId, manifestCommand.id, argv, invocation)
        const execution = hostCommandExecution(ctx) ?? pluginExecutionContext(pluginId)
        const result = execution
          ? await withHostCommandExecution(invocation, execution, dispatch)
          : await dispatch()
        if (!result) return { message: `Plugin command not handled: /${commandName}` }
        // A handler that returned its own message OWNS the response: the host's
        // generic acknowledgement would otherwise replace a real answer (a
        // cited report, a diff, a table) with "Command handled by plugin".
        return {
          message: result.message ?? `Command handled by plugin: /${commandName}`,
          ...(result.payload ? { payload: result.payload } : {}),
        }
      }

      for (const command of manifestSlashCommands(pluginId, manifestCommand)) {
        if (command.id !== namespacedId && getSlashCommand(command.id)) {
          loggers.manager.warn(
            `[plugin:${pluginId}] slash alias conflict "${command.name}" - keeping existing registration`
          )
          continue
        }
        registerSlashCommand({ ...command, handler })
        registrationList.push(command.id)
      }

      this.registeredSlashCommandsByPlugin.set(pluginId, registrationList)
    } catch (error) {
      loggers.manager.warn(
        `[plugin:${pluginId}] failed to register slash command "${commandName}":`,
        error
      )
    }
  }

  private async unregisterPluginSlashCommands(pluginId: string): Promise<void> {
    const commands = this.registeredSlashCommandsByPlugin.get(pluginId)
    if (!commands || commands.length === 0) {
      return
    }

    try {
      const { unregisterSlashCommand } = await import("@/lib/slash-commands/registry")
      for (const command of commands) {
        unregisterSlashCommand(command)
      }
    } catch (error) {
      loggers.manager.warn(`[plugin:${pluginId}] failed to unregister slash commands:`, error)
    } finally {
      this.registeredSlashCommandsByPlugin.delete(pluginId)
    }
  }

  // ===========================================================================
  // Plugin Contributions
  // ===========================================================================

  private async registerPluginContributions(pluginId: string): Promise<void> {
    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]
    const context = this.contexts.get(pluginId)

    if (!plugin || !context) return
    if (plugin.manifest.ide?.targets.includes("pro-ide") && !this.managedIdeWakeups.has(pluginId)) {
      const proxies = await import("@/lib/plugin/ide/proxy-manager")
      const { isDevModeActive } = await import("@/lib/plugin/ide/dev-mode")
      // Managed IDE Dev Mode: a local plugin's proxy goes in as a temporary
      // build, and its committed proxy comes back when Dev Mode ends.
      if (isDevModeActive() && (plugin.source === "local" || plugin.source === "dev")) {
        await proxies.activateTemporaryManagedIdeProxy(plugin)
      } else {
        await proxies.prepareManagedIdeProxy(plugin)
      }
    }

    // Note: Tool implementations are provided by the plugin's activate function
    // through the context.agent.registerTool API

    // Note: A2UI component implementations are provided by the plugin
    // and registered via context.a2ui.registerComponent API

    if (plugin.manifest.templatePackages?.length) {
      await registerPluginTemplatePackages(
        pluginId,
        plugin.manifest.templatePackages,
        getTemplateRuntime().catalog
      )
    }
    if (plugin.manifest.agentTeamTemplates?.length || plugin.manifest.workflowTemplates?.length) {
      await registerLegacyPluginTemplateCompatibility({
        pluginId,
        agentTeams: plugin.manifest.agentTeamTemplates,
        workflows: plugin.manifest.workflowTemplates,
        catalog: getTemplateRuntime().catalog,
      })
      recordPluginPointDiagnostic(pluginId, {
        code: "plugin.point.deprecated",
        severity: "warning",
        pointKind: "runtime",
        pointId: "template-compatibility",
        message:
          "agentTeamTemplates/workflowTemplates are deprecated; use templatePackages or ctx.templates.register().",
        hint: "Migrate the contribution through @cognia/plugin-sdk/templates.",
      })
    }

    // Register modes
    if (plugin.manifest.modes) {
      for (const modeDef of plugin.manifest.modes) {
        const mode = {
          id: `${pluginId}:${modeDef.id}`,
          type: "custom" as const,
          name: modeDef.name,
          description: modeDef.description,
          icon: modeDef.icon,
          systemPrompt: modeDef.systemPrompt,
          tools: modeDef.tools,
          ...(modeDef.permissionMode === "plan" ? { permissionMode: modeDef.permissionMode } : {}),
          outputFormat: modeDef.outputFormat,
          previewEnabled: modeDef.previewEnabled,
        }
        this.registry.registerMode(pluginId, mode)
        store.registerPluginMode(pluginId, mode)
      }
    }

    // Register manifest command metadata for UI and slash command execution.
    if (plugin.manifest.commands?.length) {
      for (const manifestCommand of plugin.manifest.commands) {
        const command = this.toRuntimePluginCommand(pluginId, manifestCommand)
        this.registry.registerCommand(pluginId, command)
        store.registerPluginCommand(pluginId, command)
        await this.registerPluginSlashCommand(pluginId, manifestCommand, command.id)
      }
    }

    // M1·T5 — Plugin-first Computer Use capability contributions.
    //
    // PR-D consolidated the 4 overlay-registry capabilities
    // (skills / mcp-server-preset / native-anthropic-tool /
    // external-agent-preset) into `OVERLAY_REGISTRY_CAPABILITIES`.
    // Each entry's per-entry register failures stay isolated so a
    // single malformed def can't block the rest of the plugin's
    // contributions — matching the original hand-rolled behaviour.
    for (const cap of OVERLAY_REGISTRY_CAPABILITY_KEYS) {
      const descriptor = OVERLAY_REGISTRY_CAPABILITIES[cap]
      const entries = plugin.manifest[descriptor.manifestField] as
        ReadonlyArray<{ id: string }> | undefined
      if (!entries?.length) continue
      for (const entry of entries) {
        try {
          descriptor.registerEntry(bindPluginCallbacks(pluginId, entry), {
            pluginId,
            installRoot: plugin.path ?? "",
            manifestIcon: plugin.manifest.icon,
          })
        } catch (err) {
          loggers.manager.warn(`[plugin:${pluginId}] failed to register ${cap} ${entry.id}:`, err)
        }
      }
    }

    // Async module-bridge capabilities (ai/ocr/workspace/message-renderer/
    // connectors/fonts/wallpapers). Each bridge dynamic-imports a lazy
    // factory module or reads the plugin's loaded exports, so this is an
    // awaited loop. Field-gated; per-descriptor try/catch keeps one bad
    // bridge from blocking the rest (each bridge also isolates per-entry
    // failures internally). This is the wiring these bridges always lacked.
    if (
      !this.activationSchedules.has(pluginId) &&
      (this.hasPluginSchedules(plugin) || (await this.hasSavedPluginSchedules(pluginId)))
    ) {
      this.beginScheduleActivation(pluginId)
    }
    const scheduleActivation = this.activationSchedules.get(pluginId)
    scheduleActivation?.scope.assertActive()
    const moduleBridgeCtx = {
      pluginId,
      scheduleActivation: scheduleActivation?.plan,
      onScheduleCreated: (id: string) => this.recordCreatedSchedule(pluginId, id),
      onSchedulesSuspended: (paused: SuspendedSchedules) =>
        this.recordSuspendedSchedules(pluginId, paused),
      suspendedSchedules: plugin.manifest.scheduledTasks?.length
        ? (await this.getPluginLifecycleState(pluginId)).suspendedSchedules
        : undefined,
      manifest: plugin.manifest,
      installRoot: plugin.path ?? "",
      importer: async (entry: string) =>
        bindPluginCallbacks(pluginId, await this.loader.importEntry(entry, pluginId, plugin.path)),
      resolveAsset: await createPluginAssetResolver(pluginId),
      moduleExports: bindPluginCallbacks(pluginId, this.loader.getModuleExports(pluginId) ?? {}),
      pluginContext: this.contexts.get(pluginId),
      hasPermission: (permission: string) =>
        pluginHoldsPermission(pluginId, permission as PluginPermission),
      registerAgentTool: (tool: PluginTool) => {
        this.registry.registerTool(pluginId, tool)
        if (this.registry.getTool(tool.name) !== tool) return () => {}
        usePluginStore.getState().registerPluginTool(pluginId, tool)
        return () => {
          if (this.registry.getTool(tool.name)?.pluginId === pluginId) {
            this.registry.unregisterTool(tool.name)
            usePluginStore.getState().unregisterPluginTool(pluginId, tool.name)
          }
        }
      },
    }
    // Theme contributions and theme packs (ADR-0007, ADR-0029): the appearance
    // module answers both bridges (`pluginApi.bridges`). Each collects and logs
    // its per-contribution failures; one that cannot load is logged and
    // skipped, so a bad theme never blocks the rest of the plugin.
    for (const [capability, field] of [
      ["themes", "themes"],
      ["theme-pack", "themePacks"],
    ] as const) {
      if (!plugin.manifest[field]?.length || !pluginHostHasScreen()) continue
      try {
        const bridge = await moduleBridge(capability)
        if (!bridge) throw new Error(`no module answers the ${capability} module bridge`)
        await bridge.register(moduleBridgeCtx)
      } catch (err) {
        loggers.manager.warn(`[plugin:${pluginId}] failed to register ${capability} bridge:`, err)
      }
    }
    for (const cap of MODULE_BRIDGE_CAPABILITY_KEYS) {
      const descriptor = MODULE_BRIDGE_CAPABILITIES[cap]
      const entries = plugin.manifest[descriptor.manifestField] as
        ReadonlyArray<unknown> | undefined
      const reconcileSchedules = cap === "scheduler" && !!scheduleActivation
      if (!entries?.length && !reconcileSchedules) continue
      if (descriptor.needsScreen && !pluginHostHasScreen()) continue
      try {
        if (reconcileSchedules) {
          if (this.activationWithdrawn(pluginId)) return
          scheduleActivation.scope.assertActive()
          holdAccountSwitchUntil(
            new Promise<void>((resolve) => {
              scheduleActivation.releaseWrite = resolve
            })
          )
        }
        await descriptor.register(moduleBridgeCtx)
      } catch (err) {
        if (cap === "scheduler") throw err
        loggers.manager.warn(`[plugin:${pluginId}] failed to register ${cap} bridge:`, err)
      }
    }

    if (plugin.manifest.subscriptionProviders?.length) {
      try {
        const { registerSubscriptionUsageParsersForPlugin } =
          await import("@/lib/subscription/limits/usage-parser-registry")
        const parserResult = await registerSubscriptionUsageParsersForPlugin(
          plugin.manifest,
          moduleBridgeCtx.importer,
          moduleBridgeCtx.installRoot
        )
        for (const err of parserResult.errors) {
          loggers.manager.warn(
            `[plugin:${pluginId}] failed to register subscription usage parser for ${err.providerId}: ${err.message}`
          )
        }
      } catch (err) {
        loggers.manager.warn(`[plugin:${pluginId}] failed to load subscription usage parsers:`, err)
      }
    }

    // External services are a control-plane composition over existing provider
    // contributions. Register them only after provider bridges so discovery
    // never exposes a service whose native runtime failed to activate.
    if (plugin.manifest.services?.length || plugin.manifest.integrations?.length) {
      const { registerExternalServicesForPlugin } =
        await import("@/lib/plugin/bridge/external-services-bridge")
      registerExternalServicesForPlugin(pluginId, plugin.manifest)
      if (plugin.manifest.integrations?.length) {
        const { reprojectIntegrationAccountsForPlugin } = await import("@/lib/db/integrations")
        await reprojectIntegrationAccountsForPlugin(pluginId)
      }
    }

    // Phase B of the LSP reuse work — `manifest.lspServers[]`. Kept
    // outside the map because the registry awaits the binary-policy
    // gate per entry and spawns each server through an injected
    // client adapter — bespoke wiring that doesn't fit the uniform
    // overlay-registry shape.
    if (plugin.manifest.lspServers?.length) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { registerPluginLspServers } = require("@/lib/plugin/lsp/lsp-registry") as {
          registerPluginLspServers: (input: {
            pluginId: string
            pluginPath: string
            servers: NonNullable<typeof plugin.manifest.lspServers>
          }) => Promise<unknown>
        }
        // NOTE: `manifest.vscodeExtension.publisherKeyFingerprint` is
        // deliberately NOT forwarded. It is a value the extension asserts
        // about itself; forwarding it once let a hostile `.vsix` name a
        // seeded `"placeholder:*"` fingerprint and earn a prompt-free spawn.
        // The policy resolves consent from its own `approvedBinaries` ledger
        // (v109) using only pluginId + path + the bytes on disk.
        await registerPluginLspServers({
          pluginId,
          pluginPath: plugin.path ?? "",
          servers: plugin.manifest.lspServers,
        })
      } catch (err) {
        loggers.manager.warn(
          `[plugin:${pluginId}] failed to register LSP servers (registry not configured?):`,
          err
        )
      }
    }

    // VS Code `contributes.languages[]` projected onto the manifest
    // (`manifest.vscodeLanguages`). Registered through languages-bridge so the
    // ids surface in Monaco + cognia's filename → language detection. Bespoke
    // (not in the overlay/module bridge maps) because it has no capability key
    // and the renderer-side Monaco sync (vscode-loader) consumes the registry.
    if (plugin.manifest.vscodeLanguages?.length) {
      try {
        const { registerLanguagesForPlugin } = await import("@/lib/plugin/bridge/languages-bridge")
        registerLanguagesForPlugin(pluginId, plugin.manifest.vscodeLanguages)
      } catch (err) {
        loggers.manager.warn(`[plugin:${pluginId}] failed to register VS Code languages:`, err)
      }
    }

    // VS Code `contributes.grammars[]` (`manifest.vscodeGrammars`, W5.1) —
    // TextMate grammars read from the plugin dir and registered through
    // grammars-bridge; the shiki highlight seam consumes them.
    if (plugin.manifest.vscodeGrammars?.length) {
      try {
        const { registerGrammarsForPlugin } = await import("@/lib/plugin/bridge/grammars-bridge")
        const result = await registerGrammarsForPlugin(
          pluginId,
          plugin.manifest.vscodeGrammars,
          plugin.path ?? ""
        )
        if (result.errors.length > 0) {
          loggers.manager.warn(
            `[plugin:${pluginId}] ${result.errors.length} grammar contribution(s) failed: ${result.errors.join("; ")}`
          )
        }
      } catch (err) {
        loggers.manager.warn(`[plugin:${pluginId}] failed to register VS Code grammars:`, err)
      }
    }

    // VS Code `contributes.iconThemes[]` (`manifest.vscodeIconThemes`, W5.1) —
    // registered through icons-bridge; the project file tree resolves icons.
    if (plugin.manifest.vscodeIconThemes?.length) {
      try {
        const { registerIconThemesForPlugin } = await import("@/lib/plugin/bridge/icons-bridge")
        const result = await registerIconThemesForPlugin(
          pluginId,
          plugin.manifest.vscodeIconThemes,
          plugin.path ?? ""
        )
        if (result.errors.length > 0) {
          loggers.manager.warn(
            `[plugin:${pluginId}] ${result.errors.length} icon theme contribution(s) failed: ${result.errors.join("; ")}`
          )
        }
      } catch (err) {
        loggers.manager.warn(`[plugin:${pluginId}] failed to register VS Code icon themes:`, err)
      }
    }

    // VS Code `contributes.snippets[]` (`manifest.vscodeSnippets`, W5.1) —
    // registered through snippets-bridge; the Monaco completion source
    // (`lib/monaco/snippets.ts:listSnippetsForLanguage`) already reads it.
    if (plugin.manifest.vscodeSnippets?.length) {
      try {
        const { registerSnippetsForPlugin } = await import("@/lib/plugin/bridge/snippets-bridge")
        const result = await registerSnippetsForPlugin(
          pluginId,
          plugin.manifest.vscodeSnippets,
          plugin.path ?? ""
        )
        if (result.errors.length > 0) {
          loggers.manager.warn(
            `[plugin:${pluginId}] ${result.errors.length} snippet contribution(s) failed: ${result.errors.join("; ")}`
          )
        }
      } catch (err) {
        loggers.manager.warn(`[plugin:${pluginId}] failed to register VS Code snippets:`, err)
      }
    }

    // Declarative CLI wrapper tools (`manifest.cliTools`) — materialized
    // into ordinary registry tools whose execute() runs the safety pipeline
    // in `lib/plugin/cli-tools/execute-cli-tool.ts` (consent → binary
    // trust → injection-proof argv → audit). Registered through the same
    // registry + store as runtime tools, so both the in-process and the
    // sidecar dispatch paths pick them up, and the disable-side
    // `plugin.tools` cleanup loop unregisters them for free.
    if (plugin.manifest.cliTools?.length) {
      const scope = this.getPluginDisposableScope(pluginId)
      const owner = capturePluginRuntimeOwner()
      scope.track(owner.dispose, "cli.owner")
      const activationSignal = AbortSignal.any([scope.signal, owner.signal])
      const requiresBinaries = plugin.manifest.requires?.binaries ?? []
      // NOTE: `manifest.author.publicKey` is deliberately NOT forwarded — see
      // the LSP registration above. Same self-assertion flaw, same fix: the
      // CLI binary policy resolves consent from the `approvedBinaries` ledger.
      for (const def of plugin.manifest.cliTools) {
        const cliTool: PluginTool = {
          name: `${pluginId}:${def.name}`,
          pluginId,
          definition: {
            name: def.name,
            description: def.description,
            parametersSchema: def.parameters,
            // Declared budget → resilience backstop + sidecar relay ceiling;
            // access class + path params → sidecar workspace confinement.
            timeoutMs: def.timeoutMs,
            access: def.access,
            pathParams: def.confinedPathParams,
          },
          execute: async (toolArgs: Record<string, unknown>, context: PluginToolContext) => {
            const { executeCliTool } = await import("@/lib/plugin/cli-tools/execute-cli-tool")
            return executeCliTool(pluginId, def, toolArgs, {
              pluginPath: plugin.path ?? "",
              requiresBinaries,
              invocationId: context.invocationId,
              signal: context.signal,
              activationSignal,
            })
          },
        }
        this.registry.registerTool(pluginId, cliTool)
        store.registerPluginTool(pluginId, cliTool)
      }
    }
  }

  /**
   * Append each plugin skill's id to the `pluginSkillIds` list on every
   * character it declares via `attachToCharacterIds`. Idempotent — running
   * twice doesn't duplicate the entry. Skill rows that don't declare
   * `attachToCharacterIds` (or declare an empty list) are no-ops here.
   */
  private async attachPluginSkillsToCharacters(
    pluginId: string,
    skills: readonly PluginSkillDef[]
  ): Promise<void> {
    const { resolveCharacterById, updateCharacter } = await import("@/lib/db/characters")
    // Replaying an old declaration would undo a user's manual removal.
    const previous = detachedSkillAttachments(pluginId)
    for (const [characterId, skillIds] of skillAttachments(skills)) {
      for (const id of previous?.get(characterId) ?? []) skillIds.delete(id)
      if (!skillIds.size) continue
      try {
        const row = await resolveCharacterById(characterId)
        if (!row) {
          loggers.manager.warn(
            `[plugin:${pluginId}] attachToCharacterIds references missing character ${characterId}`
          )
          continue
        }
        const existing = new Set(row.pluginSkillIds ?? [])
        const before = existing.size
        for (const id of skillIds) existing.add(id)
        if (existing.size !== before)
          await updateCharacter(characterId, { pluginSkillIds: [...existing] })
      } catch (err) {
        loggers.manager.warn(
          `[plugin:${pluginId}] failed to attach skill(s) to character ${characterId}:`,
          err
        )
      }
    }
  }

  /**
   * Remove each plugin skill's id from every character that referenced it.
   * Mirrors `attachPluginSkillsToCharacters` so disable / re-enable is a
   * clean round-trip.
   */
  private async detachPluginSkillsFromCharacters(
    skills: ReadonlyArray<
      import("@cognia/plugin-contract/types/plugin/plugin-skill").PluginSkillDef
    >
  ): Promise<void> {
    const { listResolvedCharacters, updateCharacter } = await import("@/lib/db/characters")
    const drop = new Set(skills.map((s) => s.id))
    if (drop.size === 0) return
    const all = await listResolvedCharacters()
    for (const character of all) {
      if (!character.pluginSkillIds?.length) continue
      const before = character.pluginSkillIds
      const after = before.filter((id) => !drop.has(id))
      if (after.length === before.length) continue
      try {
        await updateCharacter(character.id, {
          pluginSkillIds: after.length > 0 ? after : undefined,
        })
      } catch (err) {
        loggers.manager.warn(
          `failed to detach plugin skill(s) from character ${character.id}:`,
          err
        )
      }
    }
  }

  /**
   * Import a module relative to a plugin's install root using the loader's
   * proven 3-strategy resolver (Tauri asset-protocol → fetch+eval → script
   * tag). Public so non-manager hosts — e.g. the `configComponent` renderer
   * in the settings panel — can resolve a plugin's lazy entry the same way
   * the module-bridge loop does, instead of a bare `import()` that mishandles
   * Tauri asset paths.
   */
  importPluginEntry(entry: string, pluginId?: string): Promise<Record<string, unknown>> {
    if (!pluginId) return this.loader.importEntry(entry)
    const plugin = usePluginStore.getState().plugins[pluginId]
    if (!plugin) throw new Error(`Plugin not found: ${pluginId}`)
    return this.loader.importEntry(entry, pluginId, plugin.path)
  }

  private async unregisterPluginContributions(
    pluginId: string,
    reason: "rollback" | "disable" | "retire" | "suspend" | "detach" = "retire"
  ): Promise<{ error: unknown } | undefined> {
    if (!this.ownsCurrentGeneration(pluginId)) {
      loggers.manager.warn(
        `[plugin:${pluginId}] ignored stale-generation cleanup from ${this.managerId}`
      )
      return
    }
    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]

    const activationTasks = this.activationSchedules.get(pluginId)
    if (reason === "detach") {
      unregisterScheduledTaskDefsByPlugin(pluginId)
    } else if (
      (activationTasks || (plugin && this.hasPluginSchedules(plugin))) &&
      !this.disposableScopes.get(pluginId)?.signal.aborted
    ) {
      this.trackScheduleCleanup(
        pluginId,
        reason === "rollback"
          ? (activationTasks?.plan ?? [])
          : reason === "suspend"
            ? "suspend"
            : "all",
        activationTasks?.scope
      )
    }
    let scheduleFailure: { error: unknown } | undefined
    const scope = this.disposableScopes.get(pluginId)
    this.activationSchedules.delete(pluginId)
    if (scope) {
      const report = await scope.dispose().finally(activationTasks?.releaseWrite)
      scheduleFailure = report.failures.find((failure) => failure.label === "scheduler.rows")
      if (!scope.hasUnresolvedResources()) {
        this.disposableScopes.delete(pluginId)
      }
      if (report.failures.length > 0) {
        recordSilentFailure(
          pluginId,
          {
            site: "manager.unregisterPluginContributions.disposableScope",
            message: `Failed to dispose ${report.failures.length} plugin registration(s).`,
            expected: false,
          },
          report.failures[0].error
        )
      }
    } else activationTasks?.releaseWrite?.()

    const { clearSyncForPlugin } = await import("@/lib/plugin/api/sync-api")
    clearSyncForPlugin(pluginId)

    if (!plugin) return

    // What the plugin registered through module-built namespaces (the A2UI
    // components and templates of `ctx.a2ui`).
    try {
      await unloadModulePluginApis(pluginId, modulePluginApiHostOf(this))
    } catch (error) {
      recordSilentFailure(
        pluginId,
        {
          site: "manager.unregisterPluginContributions.modulePluginApis",
          message: "Failed to drop what the plugin registered through module plugin APIs.",
          expected: false,
        },
        error
      )
    }
    // The appearance module's theme bridges drop the plugin's manifest themes
    // and theme packs; dropping `themes` also deletes the `CustomTheme` rows it
    // created through `ctx.theme.registerCustomTheme`, persisted ones included,
    // so none linger after disable. Both load on demand and are idempotent.
    for (const capability of ["themes", "theme-pack"]) {
      try {
        await (await moduleBridge(capability))?.unregister(pluginId)
      } catch (error) {
        recordSilentFailure(
          pluginId,
          {
            site: "manager.unregisterPluginContributions.themeBridges",
            message: `Failed to drop the plugin's ${capability} contributions.`,
            expected: false,
          },
          error
        )
      }
    }
    if (reason === "disable" || reason === "retire") await this.retireSavedContributions(plugin)
    const templateRuntime = getTemplateRuntime()
    clearTemplatesForPluginContext(pluginId, templateRuntime.catalog)
    // Drop the `manifest.styles` sheet injected by registerPluginContributions.
    // Unconditional: cheaper than reading the manifest back, and a disabled
    // plugin leaving live CSS behind would keep restyling its old subtree.
    removePluginStyles(pluginId)
    clearPluginExtensions(pluginId)
    const { contextPanelRegistry } = await import("@/lib/context-workbench/panel-registry")
    contextPanelRegistry.unregisterPlugin(pluginId)
    // Drop the plugin's imperatively-registered deep-link handler (C2).
    unregisterUriHandlersByPlugin(pluginId)
    // Drop its remote desktop providers (ADR-0234); open sessions keep the
    // Host bridge, but no new one can pick a provider that is gone.
    unregisterRemoteDesktopProvidersOf(pluginId)
    // Drop the prompt slots it declared through `ctx.prompts.register`
    // (ADR-0236). The user's overrides stay and are listed as unavailable.
    unregisterPluginPrompts(pluginId)
    // Async module-bridge capabilities — drop every contribution, including
    // what the plugin registered at runtime in the same registries.
    for (const cap of MODULE_BRIDGE_CAPABILITY_KEYS) {
      if (cap !== "scheduler") await MODULE_BRIDGE_CAPABILITIES[cap].unregister(pluginId)
    }
    // The service catalog is host-owned and must disappear with the plugin;
    // provider-native persistent connections are suspended separately.
    try {
      const { unregisterExternalServicesForPlugin } =
        await import("@/lib/plugin/bridge/external-services-bridge")
      unregisterExternalServicesForPlugin(pluginId)
    } catch {
      // Best effort during early teardown; no provider execution is routed
      // without a live service catalog entry.
    }
    // Drop runtime-registered AI providers (ctx.ai.registerProvider). The
    // module-bridge teardown above only covers the DECLARATIVE
    // ai-providers path; the imperative registrations were previously
    // reachable after disable (W4.3).
    try {
      const { clearCustomAIProvidersByPlugin } = await import("@/lib/plugin/api/ai-provider-api")
      clearCustomAIProvidersByPlugin(pluginId)
    } catch {
      // best effort — early-teardown import failures must not abort cleanup
    }

    // Drop runtime-registered importers — the same asymmetry as the AI
    // providers above, and the last two imperative registries with no bulk
    // cleanup. `ctx.import.registerChatImporter` left the plugin's importer
    // live inside `detectFormat` / `importChatExport`, and
    // `ctx.import.registerImporter` left it matching filenames in
    // `getCustomImporterOwnersForFile` — which is what authorizes chat
    // ATTACHMENT BYTES to an importer's owner. Both survived disable and
    // uninstall unless the plugin happened to call its own disposer.
    try {
      const { unregisterImportersByPlugin } = await import("@/lib/data/import-registry")
      unregisterImportersByPlugin(pluginId)
      const { clearCustomImportersByPlugin } = await import("@/lib/plugin/api/import-api")
      clearCustomImportersByPlugin(pluginId)
    } catch {
      // best effort — early-teardown import failures must not abort cleanup
    }

    // Drop the cached `manifest.configComponent` module so a re-enable (or a
    // hot-reload during dev) re-imports the component instead of serving a
    // stale closure. The settings host falls back to the schema form until
    // the plugin re-registers.
    invalidateConfigComponentForPlugin(pluginId)

    // Drop VS Code language contributions; the Monaco sync (vscode-loader)
    // subscribes to the registry and disposes the corresponding monaco
    // registration when this emits an `unregister` event.
    if (plugin.manifest.vscodeLanguages?.length) {
      try {
        const { unregisterLanguagesByPlugin } = await import("@/lib/plugin/bridge/languages-bridge")
        unregisterLanguagesByPlugin(pluginId)
      } catch {
        // Bridge import can fail in extremely early teardown — best effort.
      }
    }

    // Drop VS Code grammar / icon theme / snippet contributions (W5.1).
    if (plugin.manifest.vscodeGrammars?.length) {
      try {
        const { unregisterGrammarsByPlugin } = await import("@/lib/plugin/bridge/grammars-bridge")
        unregisterGrammarsByPlugin(pluginId)
      } catch {
        // best effort
      }
    }
    if (plugin.manifest.vscodeIconThemes?.length) {
      try {
        const { unregisterIconThemesByPlugin } = await import("@/lib/plugin/bridge/icons-bridge")
        unregisterIconThemesByPlugin(pluginId)
      } catch {
        // best effort
      }
    }
    if (plugin.manifest.vscodeSnippets?.length) {
      try {
        const { unregisterSnippetsByPlugin } = await import("@/lib/plugin/bridge/snippets-bridge")
        unregisterSnippetsByPlugin(pluginId)
      } catch {
        // best effort
      }
    }

    // Unregister all tools
    if (plugin.tools) {
      for (const tool of plugin.tools) {
        this.registry.unregisterTool(tool.name)
        store.unregisterPluginTool(pluginId, tool.name)
      }
    }

    // Unregister all components
    if (plugin.components) {
      for (const component of plugin.components) {
        this.registry.unregisterComponent(component.type)
        store.unregisterPluginComponent(pluginId, component.type)
      }
    }

    // Unregister all modes
    if (plugin.modes) {
      for (const mode of plugin.modes) {
        this.registry.unregisterMode(mode.id)
        store.unregisterPluginMode(pluginId, mode.id)
      }
    }

    // Unregister all commands
    if (plugin.commands) {
      for (const command of plugin.commands) {
        this.registry.unregisterCommand(command.id)
        store.unregisterPluginCommand(pluginId, command.id)
      }
    }

    await this.unregisterPluginSlashCommands(pluginId)

    // M1·T5 — Bulk-drop Plugin-first Computer Use overlay contributions.
    // PR-D — routed through `OVERLAY_REGISTRY_CAPABILITIES` so adding
    // a new uniform-shape capability picks up disable cleanup for free.
    // Skills are intentionally handled below the
    // `detachPluginSkillsFromCharacters` hook to preserve ordering.
    for (const cap of OVERLAY_REGISTRY_CAPABILITY_KEYS) {
      if (cap === "skills") continue
      OVERLAY_REGISTRY_CAPABILITIES[cap].unregisterAllByPlugin(pluginId)
    }
    // Workflow node executors + plugin triggers are a bespoke (non-overlay)
    // capability registered through `ctx.workflow.registerNode/registerTrigger`.
    // Tear them down here so a disabled plugin's node kinds disappear from the
    // editor + runtime. Previously this was never called from the disable flow,
    // leaking executors (a disabled plugin's code kept running on its kinds).
    await teardownPluginWorkflowRegistrations(pluginId)
    // Abort any in-flight background agents the plugin fired-and-forgot
    // (ctx.agent.run/runStreamed). Matches the "bulk cleanup is automatic"
    // contract in context.ts; previously cancelByPlugin had no caller and a
    // disabled plugin's agents kept running.
    try {
      const { getBackgroundAgentManager } = await import("@/lib/ai/agent/background-agent-manager")
      getBackgroundAgentManager().cancelByPlugin(pluginId)
    } catch {
      // Best-effort — disable must never fail on background-agent cleanup.
    }
    // Tear down any LSP servers this plugin contributed. The registry's
    // adapter handles the actual sidecar stop; failures are logged but
    // never block the disable flow.
    if (plugin.manifest.lspServers?.length) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { unregisterByOwner } = require("@/lib/plugin/lsp/lsp-registry") as {
          unregisterByOwner: (ownerId: string) => Promise<number>
        }
        await unregisterByOwner(pluginId)
      } catch (err) {
        loggers.manager.warn(`[plugin:${pluginId}] LSP unregister failed:`, err)
      }
    }
    // Skill bulk-drop happens after the per-character detach hook so
    // a re-enable starts from a fully clean slate (PR-D ordering).
    unregisterSkillsByPlugin(pluginId)
    refreshAllPackWarnings()
    // Every overlay capability this plugin contributed is now gone — re-run
    // the agent-team capability audit so any team/teammate that referenced a
    // dropped id surfaces a stale-capability warning. Fire-and-forget: the
    // disable flow must not block on the (async, Dexie-backed) sweep.
    try {
      const { refreshAllInstanceCapabilityWarnings } = await import("@/lib/squads/capability-audit")
      void refreshAllInstanceCapabilityWarnings().catch((err) => {
        loggers.manager.warn(`[plugin:${pluginId}] capability-audit refresh failed:`, err)
      })
    } catch (err) {
      loggers.manager.warn(`[plugin:${pluginId}] capability-audit refresh failed:`, err)
    }
    // External-agent presets get dropped via the
    // OVERLAY_REGISTRY_CAPABILITIES loop above (PR-D).

    // System-tray cleanup — drops any items the plugin contributed via
    // `ctx.tray.register(...)`. Mirrors the slash-command teardown above so
    // the disable lifecycle stays uniform across registries.
    try {
      const trayModule = await import("@/lib/tray/registry")
      trayModule.unregisterTrayItemsByPlugin(pluginId)
      // Bulk-drop the Rust-side records as well so a re-enable starts fresh.
      const { invoke } = await import("@tauri-apps/api/core")
      await invoke("plugin_tray_item_unregister_by_plugin", { pluginId }).catch(() => {})
    } catch {
      // optional dep — non-Tauri builds and tests without the modules wired
    }

    // Shortcut cleanup — unbinds every chord the plugin registered via
    // `ctx.shortcuts.register(...)` or a quick-action `accelerator`. The
    // bridge unbinds the OS rail + removes wrapper commands in one pass.
    try {
      const { unbindAllPluginShortcuts } =
        await import("@/lib/plugin/shortcuts/plugin-shortcut-bridge")
      unbindAllPluginShortcuts(pluginId)
    } catch {
      // optional dep — tests without the bridge wired
    }

    // Context-menu cleanup — drops every renderer-side item the plugin
    // registered via `ctx.contextMenu.register(...)`.
    try {
      const { unregisterContextMenuItemsByPlugin } =
        await import("@/lib/plugin/context-menu/registry")
      unregisterContextMenuItemsByPlugin(pluginId)
    } catch {
      // optional dep — tests without the registry wired
    }

    // Guardrail cleanup (Package B) — drop every guardrail the plugin
    // registered via `ctx.agent.guardrails.register(...)`.
    try {
      const { unregisterGuardrailsByPlugin } =
        await import("@/lib/plugin/registries/guardrail-registry")
      unregisterGuardrailsByPlugin(pluginId)
    } catch {
      // optional dep — tests without the registry wired
    }

    // Context-provider cleanup (Package E) — drop every provider the plugin
    // registered via `ctx.agent.context.registerProvider(...)`.
    try {
      const { unregisterContextProvidersByPlugin } =
        await import("@/lib/plugin/registries/context-provider-registry")
      unregisterContextProvidersByPlugin(pluginId)
    } catch {
      // optional dep — tests without the registry wired
    }

    // Media video-clip & configuration listener cleanup — reclaim per-plugin
    // state so unloaded plugins never leak clips or onChange subscriptions.
    try {
      const { clearPluginVideoClips } = await import("@/lib/plugin/api/media-api")
      clearPluginVideoClips(pluginId)
    } catch {
      // optional dep
    }
    try {
      const { clearPluginConfigListeners } = await import("@/lib/plugin/api/config-api")
      clearPluginConfigListeners(pluginId)
    } catch {
      // optional dep
    }

    // Command-safety cleanup — drop every command rule the plugin contributed
    // via `ctx.terminal.registerCommandSafetyRule(...)`. Idempotent no-op for
    // plugins that never registered any.
    try {
      const { unregisterPluginCommandRules } =
        await import("@/lib/plugin/registries/command-safety-registry")
      unregisterPluginCommandRules(pluginId)
    } catch {
      // optional dep — safe to ignore in environments without it wired
    }

    // VS Code shim cleanup — lm provider registrations + chat participants.
    // For non-vscode-extension plugins these are no-ops (the maps will be
    // empty); for VS Code extensions they tear down every recorded handle.
    try {
      const lmModule = await import("@/lib/plugin/vscode-shim/lm-handler")
      lmModule.unregisterAllLmFor(pluginId)
      const chatModule = await import("@/lib/plugin/vscode-shim/chat-participant-registry")
      await chatModule.disposeAllParticipantsFor(pluginId)
      const monacoModule = await import("@/lib/plugin/vscode-shim/monaco-bridge")
      monacoModule.unregisterByExtension(pluginId)
    } catch {
      // VS Code shim modules are optional; ignore when not present in tests.
    }

    this.registry.unregisterAll(pluginId)
    if (reason === "disable" || reason === "suspend") return scheduleFailure
    if (scheduleFailure) throw scheduleFailure.error
  }

  private async cleanupFailedActivation(pluginId: string, cause: unknown): Promise<void> {
    let cleanupError: unknown
    try {
      await this.unregisterPluginContributions(pluginId, "rollback")
    } catch (error) {
      cleanupError = error
    }
    try {
      await this.deactivatePluginRuntime(pluginId, { unloadModule: true })
    } catch (error) {
      cleanupError ??= error
    }

    this.unregisterPluginHooks(pluginId)
    // Belt and braces over the per-surface cleanups above: whatever authoring
    // surface a registration came through, an unloaded plugin must have nothing
    // left on any chain. A handler that outlives its scope closes over a torn
    // down context and would rewrite a live request from a dead generation.
    unregisterInterceptorsForPlugin(pluginId)
    this.contexts.delete(pluginId)
    getPluginIPC().unsubscribe(pluginId)
    getPluginIPC().unexpose(pluginId)
    getPluginIPC().unregisterPlugin(pluginId)
    getMessageBus().offAll(pluginId)
    getPermissionGuard().unregisterPlugin(pluginId)
    getPluginConsentBroker().clearSessionGrantsForPlugin(pluginId)

    const scope = this.disposableScopes.get(pluginId)
    const runtimeDirty = this.loader.getDirtyTeardown(pluginId)
    const unresolved = Boolean(
      cleanupError ||
      scope?.hasUnresolvedResources() ||
      runtimeDirty ||
      this.runtimeCleanupFailures.has(pluginId)
    )
    if (unresolved) {
      const plugin = usePluginStore.getState().plugins[pluginId]
      const manifestType = runtimeDirty?.manifestType ?? plugin?.manifest.type ?? "frontend"
      const runtime: PluginDirtyDiagnostic["runtime"] =
        this.runtimeCleanupFailures.get(pluginId)?.runtime ??
        (manifestType === "vscode-extension"
          ? "vscode"
          : manifestType === "hybrid" || manifestType === "python"
            ? "python"
            : manifestType === "wasm"
              ? "wasm"
              : "frontend")
      await this.setActualState(pluginId, "dirty", {
        dirty: {
          ...this.buildDirtyDiagnostic(pluginId, String(cleanupError ?? cause)),
          runtime,
        },
        lastError: String(cause).slice(0, 512),
      })
      return
    }

    await this.setActualState(pluginId, "error", {
      lastError: String(cause).slice(0, 512),
      dirty: undefined,
    })
    this.releaseActivationLease(pluginId)
  }

  // ===========================================================================
  // Python Plugin Support
  // ===========================================================================

  async loadPythonPlugin(pluginId: string): Promise<void> {
    if (!this.config.enablePython) {
      throw new PythonRuntimeDisabledError(pluginId)
    }

    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]

    if (!plugin || plugin.manifest.type === "frontend") {
      throw new Error(`Plugin ${pluginId} is not a Python plugin`)
    }

    try {
      const effectiveHostSettings = await this.effectivePythonHostSettings(pluginId)

      // ENV01: the Host says whether the environment it built still matches
      // the plugin; it no longer guesses import names at load. A reply this
      // build cannot read refuses nothing.
      const readiness = await this.queryPythonReadiness(pluginId, effectiveHostSettings)
      if (readiness && readinessBlocksLoad(readiness.readiness)) {
        throw new PythonDependenciesNotReadyError(pluginId, readiness.readiness)
      }

      // Load Python plugin via the subprocess host. The reply surfaces the
      // plugin's declared @hook handlers for TS-side dispatch.
      const loadResult = await this.invokeNativeHost<PythonLoadResult | null>(
        "plugin_python_load",
        {
          pluginId,
          pluginPath: plugin.path,
          mainModule: plugin.manifest.pythonMain,
          config: resolvePluginRuntimeConfig(pluginId, plugin.manifest, plugin.config),
          hostSettings: effectiveHostSettings,
        }
      )
      const pythonGeneration = loadResult?.generation
      if (!pythonGeneration) {
        throw new Error(`Python host did not return a runtime generation for ${pluginId}`)
      }
      this.bindPythonGeneration(pluginId, pythonGeneration)
      // ENV03: the interpreter it loaded on, and the Host's warning about it.
      recordPythonInterpreterReport(pluginId, readPythonInterpreterReport(loadResult))

      const callableFunctions = new Set(
        Array.isArray(loadResult.callable_functions) ? loadResult.callable_functions : []
      )
      for (const [method, declaration] of Object.entries(plugin.manifest.library?.rpc ?? {})) {
        if (declaration.handler && !callableFunctions.has(declaration.handler)) {
          // Keep the generation bound until teardown acknowledges success, so
          // failed cleanup can be retried by the activation rollback.
          await this.unloadPythonPlugin(pluginId)
          throw new Error(
            `Library method ${method} requires callable Python handler ${declaration.handler}`
          )
        }
      }

      // Get registered tools from Python
      const pythonTools = await this.invokeNativeHost<
        Array<{
          name: string
          description: string
          parameters: Record<string, unknown>
        }>
      >("plugin_python_get_tools", { pluginId, generation: pythonGeneration })

      // Register Python tools. The interpreter says what the tool is; a
      // manifest declaration of the same name carries its policy (retry,
      // timeout, confinement, approval), which the invoker reads from the
      // definition.
      const declaredTools = new Map(
        (plugin.manifest.tools ?? []).map((declared) => [declared.name, declared])
      )
      for (const toolDef of pythonTools) {
        const tool: PluginTool = {
          name: `${pluginId}:${toolDef.name}`,
          pluginId,
          definition: {
            ...declaredTools.get(toolDef.name),
            name: toolDef.name,
            description: toolDef.description,
            parametersSchema: toolDef.parameters,
          },
          execute: async (args: Record<string, unknown>, context: PluginToolContext) => {
            return this.invokeNativeHost(
              "plugin_python_call_tool",
              {
                pluginId,
                generation: pythonGeneration,
                toolName: toolDef.name,
                args,
                // Comes back with the `ctx` calls of the tool, so that the Host
                // knows which conversation and workspace they are for.
                ...(context.invocationId ? { invocationId: context.invocationId } : {}),
              },
              context.signal
            )
          },
        }
        this.registry.registerTool(pluginId, tool)
        store.registerPluginTool(pluginId, tool)
      }

      // Register python @hook handlers into the hooks system so host-side
      // dispatch reaches the interpreter.
      this.registerPythonHooks(pluginId, loadResult.hooks ?? [], pythonGeneration)
    } catch (error) {
      if (!this.pythonRuntimeGenerations.has(pluginId)) {
        this.pendingPythonEvents.delete(pluginId)
      }
      store.setPluginError(pluginId, String(error))
      throw error
    }
  }

  /**
   * Register a WASM plugin's declared `manifest.tools` as runnable tools whose
   * `execute` routes through the guest's `tool-execute` export. Mirrors the
   * Python tool registration but sources the definitions declaratively (the WIT
   * contract exposes no tool-listing export). Idempotent: the registry de-dupes
   * on tool name, and the store replaces any same-named entry.
   */
  private registerWasmTools(pluginId: string): void {
    const store = usePluginStore.getState()
    const plugin = store.plugins[pluginId]
    if (!plugin) return
    const generation = this.loader.getRuntimeGeneration(pluginId)
    if (!generation) {
      throw new Error(`WASM plugin ${pluginId} activated without a loaded runtime generation`)
    }
    for (const tool of buildWasmToolDefinitions(plugin.manifest, generation)) {
      this.registry.registerTool(pluginId, tool)
      store.registerPluginTool(pluginId, tool)
    }
    // Project the manifest's declared workflow nodes into executors that route
    // through the WASM `workflow-node-execute` export, and its triggers into
    // the registrations the guest's `workflow.emit-event` calls resolve to.
    // Both go through the SAME machinery as frontend plugins (kind-prefix +
    // catalog + per-plugin teardown via `teardownPluginWorkflowRegistrations`),
    // so a disabled WASM plugin's contributions disappear cleanly. Without this
    // the Rust dispatch + guest impl were unreachable (`No executor registered
    // for <kind>`).
    const workflowApi = createWorkflowAPI(pluginId)
    const contributions = [
      ...buildWasmNodeDefs(plugin.manifest, generation).map((def) => ({
        kind: def.kind,
        register: () => workflowApi.registerNode(def),
      })),
      ...buildWasmTriggerDefs(plugin.manifest).map((def) => ({
        kind: def.kind,
        register: () => workflowApi.registerTrigger(def),
      })),
    ]
    for (const { kind, register } of contributions) {
      try {
        register()
      } catch (error) {
        loggers.manager.warn("WASM workflow contribution registration failed", {
          pluginId,
          kind,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  /**
   * Bridge python `@hook` declarations into the JS hooks system: each
   * declared (event, name) pair becomes a `PluginHooks` entry whose
   * implementation RPCs `plugin_python_call_hook`. For hybrid plugins the
   * JS-side hooks win on name collision (python fills the gaps) — the JS
   * module is the richer runtime and already registered at activation.
   */
  private registerPythonHooks(
    pluginId: string,
    declarations: PythonHookDeclaration[],
    generation: string
  ): void {
    if (declarations.length === 0) {
      return
    }
    const pythonHooks: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
    for (const { event, name } of declarations) {
      if (typeof event !== "string" || event.length === 0 || typeof name !== "string") {
        continue
      }
      pythonHooks[event] = async (...args: unknown[]) =>
        this.invokeNativeHost("plugin_python_call_hook", {
          pluginId,
          generation,
          event,
          name,
          // call_hook carries one payload value; multi-arg hook signatures
          // pack their args as an array.
          payload: args.length <= 1 ? (args[0] ?? null) : args,
        })
    }
    if (Object.keys(pythonHooks).length === 0) {
      return
    }
    this.validateHookDeclarations(pluginId, pythonHooks as PluginHooks)

    const store = usePluginStore.getState()
    const existing = (store.plugins[pluginId]?.hooks ?? {}) as PluginHooks
    const merged = { ...pythonHooks, ...existing } as PluginHooks
    store.registerPluginHooks(pluginId, merged)
    this.hooksManager.registerHooks(pluginId, merged)
  }

  /**
   * Invoke one python `@hook` handler directly (used by hook dispatch and
   * tests; regular dispatch flows through the hooks system registration).
   */
  async callPythonHook<T>(
    pluginId: string,
    event: string,
    name: string,
    payload: unknown
  ): Promise<T> {
    return this.invokeNativeHost<T>("plugin_python_call_hook", {
      pluginId,
      generation: this.requirePythonGeneration(pluginId),
      event,
      name,
      payload: payload ?? null,
    })
  }

  /**
   * Deliver a plugin's persisted config to its live python host
   * (`on_config_updated`). A demoted host picks it up at respawn.
   */
  async pushPythonConfig(pluginId: string, config: Record<string, unknown>): Promise<void> {
    await this.invokeNativeHost("plugin_python_push_config", {
      pluginId,
      generation: this.requirePythonGeneration(pluginId),
      config,
    })
  }

  /**
   * Create the plugin's environment (if missing) and install its declared
   * dependencies, streaming progress into the log buffer. Callers MUST
   * obtain explicit user consent first (network + disk side effects).
   *
   * The environment may be shared with other plugins — the host only shares
   * when the whole contributor set still resolves together, and reports a
   * downgrade in the result rather than silently giving the plugin its own.
   *
   * A plugin locked with `uv.lock` (ENV02) is synced from its lock instead,
   * and `dependencies` are ignored. When the Host reported `needs-uv`, the
   * consent covered installing uv too: `options.installUv` installs it first,
   * as part of this preparation, so a failure there is the preparation's.
   *
   * Once it is ready, a plugin the user had switched on whose start was
   * refused for want of this environment starts again
   * (`resumeAfterPythonPreparation`). How it ended, restart included, is
   * recorded in `usePythonReadinessStore`.
   */
  async installPythonDeps(
    pluginId: string,
    dependencies: string[],
    options: { installUv?: boolean } = {}
  ): Promise<PythonInstallOutcome | null> {
    // Both of these are hints the backend can do without; neither is allowed
    // to turn a missing store or Dexie row into a failed install.
    const manifestScope = (() => {
      try {
        return usePluginStore.getState()?.plugins?.[pluginId]?.manifest?.pythonVenv ?? null
      } catch {
        return null
      }
    })()
    const hostSettings = await getPythonHostSettings(pluginId).catch(() => undefined)
    markPythonPreparing(pluginId)
    let outcome: PythonInstallOutcome | null
    try {
      if (options.installUv) await this.installUv()
      outcome = await this.invokeNativeHost<PythonInstallOutcome | null>(
        "plugin_python_install_deps",
        {
          pluginId,
          dependencies,
          venvScope: manifestScope,
          hostSettings: hostSettings ?? null,
        }
      )
    } catch (error) {
      recordPythonPreparation(pluginId, {
        status: "failed",
        message: error instanceof Error ? error.message : String(error),
      })
      // Failed or refused (one already running): what the Host recorded is
      // what the card shows next.
      await this.getPythonReadiness(pluginId).catch(() => undefined)
      throw error
    }
    // A failed refresh keeps the install's own outcome, and starts nothing.
    const readiness = await this.getPythonReadiness(pluginId).catch(() => null)
    const resumed = await this.resumeAfterPythonPreparation(pluginId, readiness)
    recordPythonPreparation(pluginId, { status: "succeeded", outcome: outcome ?? null, resumed })
    return outcome
  }

  /**
   * Start a plugin again once its environment is ready, when the user had
   * switched it on and its start was refused only because the environment was
   * not ready (ENV01, ADR-0258). That refusal is the plugin's last lifecycle
   * error; any other failure, a plugin nobody switched on (an install, an
   * on-demand activation) and one already running are left alone. Returns
   * whether it is running again.
   *
   * A failed restart reports itself the way every enable does (the plugin's
   * error, the enable-failed toast) and does not fail the preparation, which
   * did succeed.
   */
  private async resumeAfterPythonPreparation(
    pluginId: string,
    readiness: PythonReadinessReport | null
  ): Promise<boolean> {
    if (!readiness || readinessBlocksLoad(readiness.readiness)) return false
    const plugin = usePluginStore.getState()?.plugins?.[pluginId]
    if (!plugin || plugin.status === "enabled") return false
    const lifecycle = await this.getPluginLifecycleState(pluginId)
    if (lifecycle.intent !== "enabled" || lifecycle.actual === "active") return false
    if (readDependenciesNotReady(lifecycle.lastError)?.pluginId !== pluginId) return false
    try {
      await this.enablePlugin(pluginId, "python-environment-prepared")
      return true
    } catch (error) {
      console.warn(`[plugin:${pluginId}] restart after preparing its environment failed`, error)
      return false
    }
  }

  /**
   * Whether a Python plugin's environment can load it now (ENV01, ADR-0258),
   * recorded into `usePythonReadinessStore`. `null` for a plugin that is not
   * a Python plugin, when the Python runtime is off, or when the Host's
   * answer is not one this build can read.
   */
  async getPythonReadiness(pluginId: string): Promise<PythonReadinessReport | null> {
    if (!this.config.enablePython) return null
    const type = usePluginStore.getState()?.plugins?.[pluginId]?.manifest?.type
    if (type !== "python" && type !== "hybrid") return null
    return this.queryPythonReadiness(pluginId, await this.effectivePythonHostSettings(pluginId))
  }

  private async queryPythonReadiness(
    pluginId: string,
    hostSettings: PythonHostSettings | null
  ): Promise<PythonReadinessReport | null> {
    const plugin = usePluginStore.getState()?.plugins?.[pluginId]
    const reply = await this.invokeNativeHost<unknown>("plugin_python_readiness", {
      pluginId,
      dependencies: plugin?.manifest?.pythonDependencies ?? [],
      hostSettings,
    })
    const report = readPythonReadinessReport(reply)
    if (!report) {
      console.warn(`[plugin:${pluginId}] unreadable Python readiness reply`, reply)
    }
    recordPythonReadiness(pluginId, report)
    return report
  }

  /**
   * The host settings a load runs with: the plugin's own (user state on the
   * Dexie row; absent in tests/web mode is fine, backend defaults apply),
   * with the OS-sandbox flag defaulted from the global toggle when the plugin
   * has not chosen one (ADR-0028 Phase 3). `null` (backend defaults) when
   * neither is set, so the common no-config path is unchanged. Readiness is
   * asked with the same settings, so it describes the load that follows.
   */
  private async effectivePythonHostSettings(pluginId: string): Promise<PythonHostSettings | null> {
    const hostSettings = await getPythonHostSettings(pluginId).catch(() => undefined)
    let sandboxDefault = false
    try {
      const { useSettingsStore } = await import("@/stores/settings")
      sandboxDefault = useSettingsStore.getState().settings?.sandboxDefaultEnabled ?? false
    } catch {
      // Settings store unavailable (web/test) — leave the backend default.
    }
    return hostSettings || sandboxDefault
      ? { ...(hostSettings ?? {}), sandboxed: hostSettings?.sandboxed ?? sandboxDefault }
      : null
  }

  /** Host-level python settings (persisted on the Dexie plugins row). */
  async getPythonHostSettings(pluginId: string): Promise<PythonHostSettings | undefined> {
    return getPythonHostSettings(pluginId)
  }

  /**
   * Persist host-level python settings. Applied on the next (re)load of the
   * plugin's host — callers wanting them live immediately reload the plugin.
   */
  async setPythonHostSettings(pluginId: string, settings: PythonHostSettings): Promise<void> {
    await setPythonHostSettings(pluginId, settings)
  }

  /**
   * Config-change fan-out: dispatch the JS `onConfigChange` hook and push
   * the new config into a native WASM or python/hybrid plugin's host. Call after
   * persisting via `setPluginConfig`.
   */
  async notifyPluginConfigChanged(
    pluginId: string,
    config: Record<string, unknown>
  ): Promise<void> {
    // `config` is the saved form; the plugin's own hooks and runtimes get what
    // it reads (keychain secrets and the person's `$ENV:` references resolved).
    const plugin = usePluginStore.getState().plugins[pluginId]
    const runtimeConfig = resolvePluginRuntimeConfig(pluginId, plugin?.manifest, config)
    this.hooksManager.dispatchOnConfigChange(pluginId, runtimeConfig)
    // Fan out to imperative `ctx.configuration.onChange` subscribers (this is
    // the single choke for ALL config changes — settings form or ctx.update).
    emitPluginConfigChange(pluginId, config)
    const type = plugin?.manifest.type
    if (type === "wasm" && plugin?.status === "enabled") {
      await updateWasmPluginConfig(pluginId, runtimeConfig)
    }
    if (type === "python" || type === "hybrid") {
      try {
        await this.pushPythonConfig(pluginId, runtimeConfig)
      } catch (error) {
        // Not loaded / web mode — config still lands via import at next load.
        loggers.manager.warn(`[manager] python config push failed for ${pluginId}:`, String(error))
      }
    }
  }

  async callPythonFunction<T>(pluginId: string, functionName: string, args: unknown[]): Promise<T> {
    return this.invokeNativeHost<T>("plugin_python_call", {
      pluginId,
      generation: this.requirePythonGeneration(pluginId),
      functionName,
      args,
    })
  }

  async evalPython<T>(
    pluginId: string,
    code: string,
    locals?: Record<string, unknown>
  ): Promise<T> {
    return this.invokeNativeHost<T>("plugin_python_eval", {
      pluginId,
      generation: this.requirePythonGeneration(pluginId),
      code,
      locals: locals ?? {},
    })
  }

  async importPythonModule(pluginId: string, moduleName: string): Promise<void> {
    await this.invokeNativeHost("plugin_python_import", {
      pluginId,
      generation: this.requirePythonGeneration(pluginId),
      moduleName,
    })
  }

  async callPythonModule<T>(
    pluginId: string,
    moduleName: string,
    functionName: string,
    args: unknown[]
  ): Promise<T> {
    return this.invokeNativeHost<T>("plugin_python_module_call", {
      pluginId,
      generation: this.requirePythonGeneration(pluginId),
      moduleName,
      functionName,
      args,
    })
  }

  async getPythonModuleAttribute<T>(
    pluginId: string,
    moduleName: string,
    attrName: string
  ): Promise<T> {
    return this.invokeNativeHost<T>("plugin_python_module_getattr", {
      pluginId,
      generation: this.requirePythonGeneration(pluginId),
      moduleName,
      attrName,
    })
  }

  /**
   * Invoke a provider declared by `manifest.ide`.
   *
   * The generated VSIX contains no plugin business logic. This is the single
   * runtime seam used by Monaco and Pro IDE projections, so frontend, Python,
   * and WASM plugins execute their provider handler exactly once in Cognia.
   */
  async invokeIdeProvider<T>(pluginId: string, handler: string, args: unknown[]): Promise<T> {
    const plugin = usePluginStore.getState().plugins[pluginId]
    if (!plugin || plugin.status !== "enabled") {
      throw new Error(`IDE_PLUGIN_NOT_ACTIVE: ${pluginId}`)
    }
    if (plugin.manifest.type === "python") {
      return this.callPythonFunction<T>(pluginId, handler, args)
    }
    if (plugin.manifest.type === "wasm") {
      // A guest exports no function of that name: `on-event` is its named dispatch.
      return callWasmExport<T>(pluginId, "on-event", {
        kind: handler,
        payload: { arguments: args },
      })
    }
    const exported = this.loader.getModuleExports(pluginId)?.[handler]
    if (typeof exported !== "function") {
      throw new Error(`IDE_PROVIDER_HANDLER_MISSING: ${pluginId}.${handler}`)
    }
    return withPluginExecutionContext(pluginId, pluginDispatchContext(pluginId), () =>
      exported(...args)
    ) as Promise<T>
  }

  /**
   * Get Python runtime information
   */
  async getPythonRuntimeInfo(): Promise<PythonRuntimeInfo> {
    return this.invokeNativeHost<PythonRuntimeInfo>("plugin_python_runtime_info")
  }

  /**
   * Install `uv` with the probed interpreter's own pip, and return its version.
   *
   * Offered only when `getPythonRuntimeInfo().uv_version` is null. The host
   * deliberately installs a package rather than piping the vendor's shell
   * script — the same trust boundary it already crosses for every plugin that
   * declares `pythonDependencies`, not a new one.
   */
  async installUv(): Promise<string> {
    return this.invokeNativeHost<string>("plugin_python_install_uv")
  }

  /**
   * Check if a Python plugin is initialized
   */
  async isPythonPluginInitialized(pluginId: string): Promise<boolean> {
    return this.invokeNativeHost<boolean>("plugin_python_is_initialized", {
      pluginId,
      generation: this.requirePythonGeneration(pluginId),
    })
  }

  /**
   * Get Python plugin info (tool/hook counts)
   */
  async getPythonPluginInfo(pluginId: string): Promise<PythonPluginInfo | null> {
    const info = await this.invokeNativeHost<Record<string, unknown> | null>(
      "plugin_python_get_info",
      { pluginId, generation: this.requirePythonGeneration(pluginId) }
    )
    if (!info) return null
    const { normalizePluginRuntimeHandshake } = await import("./transport")
    return normalizePluginRuntimeHandshake(info, "python") as unknown as PythonPluginInfo
  }

  /**
   * Unload a Python plugin
   */
  async unloadPythonPlugin(pluginId: string): Promise<void> {
    const generation = this.requirePythonGeneration(pluginId)
    await this.invokeNativeHost("plugin_python_unload", {
      pluginId,
      generation,
    })
    if (this.pythonRuntimeGenerations.get(pluginId) === generation) {
      this.pythonRuntimeGenerations.delete(pluginId)
    }
    unbindPythonRuntimeGeneration(pluginId, generation)
    this.pendingPythonEvents.delete(pluginId)
  }

  /**
   * List all loaded Python plugins
   */
  async listPythonPlugins(): Promise<string[]> {
    return this.invokeNativeHost<string[]>("plugin_python_list")
  }

  // ===========================================================================
  // Utilities
  // ===========================================================================

  getPlugin(pluginId: string): Plugin | undefined {
    return usePluginStore.getState().plugins[pluginId]
  }

  getPluginContext(pluginId: string): PluginContext | undefined {
    return this.contexts.get(pluginId)
  }

  getRegistry(): PluginRegistry {
    return this.registry
  }

  getHooksManager(): PluginLifecycleHooks {
    return this.hooksManager
  }

  isInitialized(): boolean {
    return this.initialized
  }

  /**
   * Stop a running boot from starting any plugin it has not reached yet. Used
   * by {@link settlePluginManagerBoot} when the account is torn down mid-boot.
   */
  cancelBoot(): void {
    this.pageNavigation?.signal.removeEventListener("abort", this.retireDocument)
    this.initialized = false
    this.bootController.abort()
    this.stopIdleSweep()
    this.stopMirror?.()
    this.stopMirror = undefined
  }

  getPluginPointGovernanceMode(): PluginPointGovernanceMode {
    return this.pluginPointGovernanceMode
  }

  /**
   * Update the runtime governance mode. Used by the Settings → Plugins
   * Policy panel so toggling the switch takes effect without a page
   * reload. Validation paths that read `this.pluginPointGovernanceMode`
   * will pick up the new value on their next invocation; already-passed
   * manifests aren't re-validated retroactively. The Zustand store-level
   * persisted setting (`cognia.plugins.policy.governance`) survives
   * reloads — this setter only updates the live instance.
   */
  setPluginPointGovernanceMode(mode: PluginPointGovernanceMode): void {
    this.pluginPointGovernanceMode = mode
    this.activationSpecCache = new WeakMap()
  }

  private validateHookDeclarations(pluginId: string, hooks: PluginHooks): void {
    // Chat-interception hooks see (and can rewrite) every prompt, tool call,
    // and tool result. Registering any of them requires the high-risk
    // `hooks:chat-intercept` permission in the manifest (W3.2) — without it
    // the whole hook registration is refused, so a plugin cannot silently
    // wiretap the conversation.
    const declaredIntercepts = CHAT_INTERCEPT_HOOKS.filter(
      (name) => (hooks as Record<string, unknown>)[name] !== undefined
    )
    if (declaredIntercepts.length > 0) {
      const manifestPermissions =
        usePluginStore.getState().plugins[pluginId]?.manifest?.permissions ?? []
      if (!manifestPermissions.includes("hooks:chat-intercept")) {
        throw new Error(
          `Plugin "${pluginId}" declares chat-interception hook(s) ` +
            `${declaredIntercepts.join(", ")} without the "hooks:chat-intercept" permission.`
        )
      }
    }

    for (const [hookName, permission] of Object.entries(CONNECTOR_HOOK_PERMISSIONS)) {
      if ((hooks as Record<string, unknown>)[hookName] === undefined) continue
      const connectorPermissions: readonly string[] =
        usePluginStore.getState().plugins[pluginId]?.manifest?.permissions ?? []
      if (!connectorPermissions.includes(permission)) {
        throw new Error(
          `Plugin "${pluginId}" declares the ${hookName} hook without the "${permission}" permission.`
        )
      }
    }

    for (const hookName of Object.keys(hooks)) {
      const validation = validateHookPoint(hookName, {
        governanceMode: this.pluginPointGovernanceMode,
      })

      for (const diagnostic of validation.diagnostics) {
        recordPluginPointDiagnostic(pluginId, diagnostic)
        const message = `[plugin:${pluginId}] ${diagnostic.message}`
        if (diagnostic.severity === "error") {
          loggers.manager.error(message)
        } else {
          loggers.manager.warn(message)
        }
      }

      if (!validation.allowed) {
        throw new Error(
          `Hook declaration "${hookName}" is blocked by plugin point governance mode "${this.pluginPointGovernanceMode}".`
        )
      }
    }
  }
}
