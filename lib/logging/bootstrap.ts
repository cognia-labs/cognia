import { APP_VERSION } from "@/lib/app-version"
import { installPersonalLogEgressPolicy } from "@/lib/execution/personal-egress"
import {
  addTransport,
  emitLoggerDiagnostic,
  getLoggerConfig,
  getTransport,
  getTransports,
  initLogger,
  removeTransport,
  updateLoggerConfig,
} from "@cognia/logging/core"
import {
  IndexedDBObservabilitySpoolStore,
  ObservabilitySpool,
  ObservabilitySpoolTransport,
  createObservabilitySpoolTransport,
  installConsoleBridge,
  logContext,
} from "@cognia/logging"
import { DEFAULT_UNIFIED_CONFIG } from "@/types/logging"
import type {
  LogLevel,
  Transport,
  UnifiedLoggerConfig,
  RemoteTransportDetailSettings,
  LangfuseTraceSettings,
  NativeTransportDetailSettings,
  AgentTraceTransportDetailSettings,
  AgentTraceOtlpSettings,
  PostHogTelemetrySettings,
  LoggingTransportSettings,
  LoggingRetentionSettings,
  LoggingBootstrapState,
} from "@/types/logging"
import { replaceSampling } from "@cognia/logging/sampling"
import {
  AgentTraceTransport,
  createAgentTraceTransport,
  createBreadcrumbTransport,
  createConsoleTransport,
  createIndexedDBTransport,
  createLangfuseTransport,
  createNativeTransport,
  createOtlpHttpTransport,
  createOtlpLogTransport,
  createRemoteTransport,
  IndexedDBTransport,
  OtlpHttpTransport,
  OtlpLogTransport,
  type RemoteTransport,
} from "./transports"
import { setPlatformLoggingConfig } from "@/lib/native/native-logging"
import { setAgentTraceWriter, setAgentTracePendingWriter } from "@cognia/agent-trace/emitter"
import { spanToLogEntry } from "@cognia/agent-trace/span-to-log-entry"
import { isLocalOnlySpan } from "@cognia/agent-trace/span-locality"
import { hasNoLeakingPii } from "@cognia/redact"
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import { isTauri } from "@/lib/platform/detect"
import { hasHostRuntime } from "@/lib/platform/capabilities"
import { ingestLangfuseTraceBatch } from "@/lib/logging/langfuse-host"
import {
  configureTauriSidecarTelemetry,
  createTauriOtlpFetch,
  postTauriTelemetryJson,
} from "./transports/tauri-fetch-shim"
import { isCredentiallessOtlpEndpoint, resolveOtlpEgressPolicy } from "./otlp-egress-policy"
import { readOtlpExportOutcome } from "./transports/otlp-export-core"
import {
  type EvalOnlineTransport,
  createEvalOnlineTransport,
} from "./transports/eval-online-transport"
import { langfuseTransportBinding, type LangfuseTransport } from "./transports/langfuse-transport"
import {
  getCachedOnlineEvalPolicies,
  refreshOnlineEvalPolicyCache,
} from "@/lib/ai/eval/online/policy-cache"
import { enqueueOnlineEval } from "@/lib/db/eval-online"
import {
  configureBehaviorEventExporters,
  createOtlpBehaviorEventExporter,
  type BehaviorEventExporter,
} from "@/lib/telemetry/events/track-event"
import {
  buildPostHogProductExporters,
  isValidPostHogProject,
  normalizePostHogOrigin,
} from "@/lib/telemetry/posthog-product"
import {
  createObservabilityRuntimeScope,
  resolveObservabilityInstallationId,
  resolvePostHogProductDistinctId,
  resolveObservabilityRuntime,
} from "./observability-runtime"

export type {
  RemoteTransportDetailSettings,
  LangfuseTraceSettings,
  NativeTransportDetailSettings,
  AgentTraceTransportDetailSettings,
  AgentTraceOtlpSettings,
  PostHogTelemetrySettings,
  LoggingTransportSettings,
  LoggingRetentionSettings,
  LoggingBootstrapState,
} from "@/types/logging"

export const LOGGING_TRANSPORTS_STORAGE_KEY = "cognia-logging-transports"
export const LOGGING_RETENTION_STORAGE_KEY = "cognia-logging-retention"
export const LOGGING_CONFIG_STORAGE_KEY = "cognia-logging-config"
export const LOGGING_SAMPLING_STORAGE_KEY = "cognia-logging-sampling"
export const OBSERVABILITY_SPOOL_MAX_EVENTS = 50_000
export const OBSERVABILITY_SPOOL_MAX_BYTES = 250 * 1024 * 1024
export const OBSERVABILITY_SPOOL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

// Local sinks remain enabled by default. BYO Langfuse starts disabled because
// enabling it is an explicit account-level data export consent decision.
export const DEFAULT_TRANSPORT_SETTINGS: LoggingTransportSettings = {
  console: true,
  indexedDB: true,
  native: true,
  remote: true,
  langfuse: false,
  agentTrace: true,
  otlpLogs: false,
  nativeConfig: {
    minLevel: "warn",
    batchSize: 10,
    flushInterval: 2000,
  },
  remoteConfig: {
    endpoint: "",
    batchSize: 50,
    flushInterval: 5000,
    maxRetries: 3,
    retryDelay: 1000,
  },
  langfuseConfig: {
    enabled: false,
    baseUrl: "https://cloud.langfuse.com",
    publicKey: "",
    secretKeyConfigured: false,
    environment: "production",
    captureModelContent: false,
    captureToolContent: false,
  },
  agentTraceOtlp: false,
  agentTraceConfig: {
    captureContent: false,
    maxPreviewBytes: 4096,
  },
  agentTraceOtlpConfig: {
    preset: "off",
    endpoint: "",
    metricsEndpoint: "",
    headers: {},
    serviceName: "cognia-ai",
    environment: "",
    grafanaCloud: { instanceId: "", apiTokenConfigured: false },
  },
  posthogConfig: {
    managed: { productAnalytics: false, aiObservability: false },
    byo: {
      productAnalytics: false,
      aiObservability: false,
      host: "",
      projectToken: "",
    },
  },
}

export const DEFAULT_RETENTION_SETTINGS: LoggingRetentionSettings = {
  maxEntries: 10_000,
  maxAgeDays: 7,
}

/**
 * Accepted range for each retention bound, exported so the settings panel's
 * sliders cannot offer a value this module would clamp away behind the user's
 * back.
 */
export const RETENTION_BOUNDS = {
  maxEntries: { min: 1_000, max: 100_000 },
  maxAgeDays: { min: 1, max: 30 },
} as const

/**
 * Accepted range for every numeric field of the unified config, shared between
 * `sanitizeConfig()` below and the settings panel's sliders. Duplicating them
 * had let the panel offer narrower ranges than the sanitizer accepts — a
 * ceiling of 20 000 queued entries against a real limit of 100 000, and 50 MB
 * against 100 MB — so a value set anywhere else silently snapped down the
 * first time the user touched the control.
 */
export const CONFIG_BOUNDS = {
  bufferSize: { min: 1, max: 1_000 },
  flushInterval: { min: 250, max: 60_000 },
  remoteQueueMaxEntries: { min: 100, max: 100_000 },
  remoteQueueMaxBytes: { min: 1024 * 1024, max: 100 * 1024 * 1024 },
  diagnosticRateLimitMs: { min: 250, max: 60_000 },
  redactionMaxDepth: { min: 1, max: 16 },
} as const

/**
 * A suggested sampling preset for the high-frequency modules — **not** a
 * default. `readSamplingSettings()` returns `{}` when nothing is stored and
 * `applySamplingSettings()` then configures nothing, so an unconfigured
 * install samples everything at 100%.
 *
 * It lives here rather than in the settings panel because the panel used to
 * own an identical list and *rendered it as the current state*: five rules
 * shown as active while the runtime had none. The panel now offers this as an
 * explicit "apply the recommended preset" action, which is the only thing that
 * ever writes it.
 */
export const RECOMMENDED_SAMPLING_RATES: Readonly<Record<string, number>> = Object.freeze({
  mouse: 0.01,
  keyboard: 0.1,
  scroll: 0.05,
  animation: 0.01,
  error: 1,
})

const VALID_LOG_LEVELS: ReadonlySet<LogLevel> = new Set([
  "trace",
  "debug",
  "info",
  "warn",
  "error",
  "fatal",
])

let hasBootstrapped = false
let currentState: LoggingBootstrapState | null = null

const LOGGING_STORAGE_KEYS = new Set<string>([
  LOGGING_CONFIG_STORAGE_KEY,
  LOGGING_TRANSPORTS_STORAGE_KEY,
  LOGGING_RETENTION_STORAGE_KEY,
  LOGGING_SAMPLING_STORAGE_KEY,
])

const LOGGING_STORAGE_SYNC_SYMBOL = Symbol.for("cognia.logging.storageSyncCleanup")
const loggingStateListeners = new Set<(state: LoggingBootstrapState) => void>()

export function subscribeLoggingBootstrapState(
  listener: (state: LoggingBootstrapState) => void
): () => void {
  loggingStateListeners.add(listener)
  return () => {
    loggingStateListeners.delete(listener)
  }
}

function notifyLoggingStateListeners(state: LoggingBootstrapState): void {
  for (const listener of loggingStateListeners) {
    try {
      listener(state)
    } catch {
      // Never let a subscriber break logger bootstrap or settings persistence.
    }
  }
}

type StorageOverride = Readonly<{ key: string; raw: string | null }>

function readStorageJSON<T>(key: string, override?: StorageOverride): Partial<T> | null {
  if (override && override.key === key) {
    if (!override.raw) return null
    try {
      return JSON.parse(override.raw) as Partial<T>
    } catch {
      return null
    }
  }
  if (typeof window === "undefined") {
    return null
  }

  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    return JSON.parse(raw) as Partial<T>
  } catch {
    return null
  }
}

function readTransportSettings(override?: StorageOverride): LoggingTransportSettings {
  const raw = readStorageJSON<LoggingTransportSettings>(LOGGING_TRANSPORTS_STORAGE_KEY, override)
  if (!raw) {
    return {
      ...DEFAULT_TRANSPORT_SETTINGS,
      nativeConfig: { ...DEFAULT_TRANSPORT_SETTINGS.nativeConfig },
      remoteConfig: { ...DEFAULT_TRANSPORT_SETTINGS.remoteConfig },
      langfuseConfig: { ...DEFAULT_TRANSPORT_SETTINGS.langfuseConfig },
      agentTraceConfig: { ...DEFAULT_TRANSPORT_SETTINGS.agentTraceConfig },
      agentTraceOtlpConfig: { ...DEFAULT_TRANSPORT_SETTINGS.agentTraceOtlpConfig },
      posthogConfig: {
        managed: { ...DEFAULT_TRANSPORT_SETTINGS.posthogConfig.managed },
        byo: { ...DEFAULT_TRANSPORT_SETTINGS.posthogConfig.byo },
      },
    }
  }

  const remoteConfig: Partial<RemoteTransportDetailSettings> =
    raw.remoteConfig && typeof raw.remoteConfig === "object"
      ? (raw.remoteConfig as Partial<RemoteTransportDetailSettings>)
      : {}
  const nativeConfig: Partial<NativeTransportDetailSettings> =
    raw.nativeConfig && typeof raw.nativeConfig === "object"
      ? (raw.nativeConfig as Partial<NativeTransportDetailSettings>)
      : {}
  const langfuseConfig: Partial<LangfuseTraceSettings> & { minLevel?: unknown } =
    raw.langfuseConfig && typeof raw.langfuseConfig === "object"
      ? (raw.langfuseConfig as Partial<LangfuseTraceSettings> & { minLevel?: unknown })
      : {}
  const agentTraceConfig: Partial<AgentTraceTransportDetailSettings> =
    raw.agentTraceConfig && typeof raw.agentTraceConfig === "object"
      ? (raw.agentTraceConfig as Partial<AgentTraceTransportDetailSettings>)
      : {}
  const agentTraceOtlpConfig: Partial<AgentTraceOtlpSettings> =
    raw.agentTraceOtlpConfig && typeof raw.agentTraceOtlpConfig === "object"
      ? (raw.agentTraceOtlpConfig as Partial<AgentTraceOtlpSettings>)
      : {}
  const posthogConfig = sanitizePostHogConfig(raw.posthogConfig)

  const langfusePublicKey =
    typeof langfuseConfig.publicKey === "string" ? langfuseConfig.publicKey : ""
  const langfuseSecretConfigured = langfuseConfig.secretKeyConfigured === true
  const langfuseEnabled = raw.langfuse !== false && langfuseConfig.enabled === true
  const langfuseBaseUrl =
    typeof langfuseConfig.baseUrl === "string" && langfuseConfig.baseUrl.trim().length > 0
      ? langfuseConfig.baseUrl
      : DEFAULT_TRANSPORT_SETTINGS.langfuseConfig.baseUrl

  return {
    console: typeof raw.console === "boolean" ? raw.console : DEFAULT_TRANSPORT_SETTINGS.console,
    indexedDB:
      typeof raw.indexedDB === "boolean" ? raw.indexedDB : DEFAULT_TRANSPORT_SETTINGS.indexedDB,
    native: typeof raw.native === "boolean" ? raw.native : DEFAULT_TRANSPORT_SETTINGS.native,
    remote: typeof raw.remote === "boolean" ? raw.remote : DEFAULT_TRANSPORT_SETTINGS.remote,
    langfuse: langfuseEnabled,
    agentTrace:
      typeof raw.agentTrace === "boolean" ? raw.agentTrace : DEFAULT_TRANSPORT_SETTINGS.agentTrace,
    agentTraceOtlp:
      typeof raw.agentTraceOtlp === "boolean"
        ? raw.agentTraceOtlp
        : DEFAULT_TRANSPORT_SETTINGS.agentTraceOtlp,
    otlpLogs:
      typeof raw.otlpLogs === "boolean" ? raw.otlpLogs : DEFAULT_TRANSPORT_SETTINGS.otlpLogs,
    nativeConfig: {
      minLevel:
        typeof nativeConfig.minLevel === "string" &&
        VALID_LOG_LEVELS.has(nativeConfig.minLevel as LogLevel)
          ? (nativeConfig.minLevel as LogLevel)
          : DEFAULT_TRANSPORT_SETTINGS.nativeConfig.minLevel,
      batchSize: clampNumber(
        nativeConfig.batchSize,
        1,
        100,
        DEFAULT_TRANSPORT_SETTINGS.nativeConfig.batchSize
      ),
      flushInterval: clampNumber(
        nativeConfig.flushInterval,
        250,
        30_000,
        DEFAULT_TRANSPORT_SETTINGS.nativeConfig.flushInterval
      ),
    },
    remoteConfig: {
      endpoint:
        typeof remoteConfig.endpoint === "string"
          ? remoteConfig.endpoint
          : DEFAULT_TRANSPORT_SETTINGS.remoteConfig.endpoint,
      batchSize: clampNumber(
        remoteConfig.batchSize,
        10,
        200,
        DEFAULT_TRANSPORT_SETTINGS.remoteConfig.batchSize
      ),
      flushInterval: clampNumber(
        remoteConfig.flushInterval,
        1000,
        30_000,
        DEFAULT_TRANSPORT_SETTINGS.remoteConfig.flushInterval
      ),
      maxRetries: clampNumber(
        remoteConfig.maxRetries,
        0,
        10,
        DEFAULT_TRANSPORT_SETTINGS.remoteConfig.maxRetries
      ),
      retryDelay: clampNumber(
        remoteConfig.retryDelay,
        500,
        10_000,
        DEFAULT_TRANSPORT_SETTINGS.remoteConfig.retryDelay
      ),
    },
    langfuseConfig: {
      enabled: langfuseEnabled,
      publicKey: langfusePublicKey,
      secretKeyConfigured: langfuseSecretConfigured,
      baseUrl: langfuseBaseUrl,
      environment:
        typeof langfuseConfig.environment === "string" &&
        langfuseConfig.environment.trim().length > 0
          ? langfuseConfig.environment
          : DEFAULT_TRANSPORT_SETTINGS.langfuseConfig.environment,
      captureModelContent: langfuseConfig.captureModelContent === true,
      captureToolContent: langfuseConfig.captureToolContent === true,
    },
    agentTraceConfig: {
      captureContent:
        typeof agentTraceConfig.captureContent === "boolean"
          ? agentTraceConfig.captureContent
          : DEFAULT_TRANSPORT_SETTINGS.agentTraceConfig.captureContent,
      maxPreviewBytes: clampNumber(
        agentTraceConfig.maxPreviewBytes,
        256,
        65_536,
        DEFAULT_TRANSPORT_SETTINGS.agentTraceConfig.maxPreviewBytes
      ),
    },
    agentTraceOtlpConfig: {
      preset: isValidOtlpPreset(agentTraceOtlpConfig.preset)
        ? agentTraceOtlpConfig.preset
        : DEFAULT_TRANSPORT_SETTINGS.agentTraceOtlpConfig.preset,
      endpoint:
        typeof agentTraceOtlpConfig.endpoint === "string"
          ? agentTraceOtlpConfig.endpoint
          : DEFAULT_TRANSPORT_SETTINGS.agentTraceOtlpConfig.endpoint,
      metricsEndpoint:
        typeof agentTraceOtlpConfig.metricsEndpoint === "string"
          ? agentTraceOtlpConfig.metricsEndpoint
          : DEFAULT_TRANSPORT_SETTINGS.agentTraceOtlpConfig.metricsEndpoint,
      headers: sanitizeOtlpHeaders(agentTraceOtlpConfig.headers),
      serviceName:
        typeof agentTraceOtlpConfig.serviceName === "string" &&
        agentTraceOtlpConfig.serviceName.trim().length > 0
          ? agentTraceOtlpConfig.serviceName
          : DEFAULT_TRANSPORT_SETTINGS.agentTraceOtlpConfig.serviceName,
      environment:
        typeof agentTraceOtlpConfig.environment === "string"
          ? agentTraceOtlpConfig.environment
          : DEFAULT_TRANSPORT_SETTINGS.agentTraceOtlpConfig.environment,
      grafanaCloud: sanitizeGrafanaCloud(agentTraceOtlpConfig.grafanaCloud),
    },
    posthogConfig,
  }
}

function sanitizePostHogConfig(value: unknown): PostHogTelemetrySettings {
  const source =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  const managed =
    source.managed && typeof source.managed === "object" && !Array.isArray(source.managed)
      ? (source.managed as Record<string, unknown>)
      : {}
  const byo =
    source.byo && typeof source.byo === "object" && !Array.isArray(source.byo)
      ? (source.byo as Record<string, unknown>)
      : {}
  return {
    managed: {
      productAnalytics: managed.productAnalytics === true,
      aiObservability: managed.aiObservability === true,
    },
    byo: {
      productAnalytics: byo.productAnalytics === true,
      aiObservability: byo.aiObservability === true,
      host: typeof byo.host === "string" ? byo.host.trim() : "",
      projectToken: typeof byo.projectToken === "string" ? byo.projectToken.trim() : "",
    },
  }
}

function sanitizeGrafanaCloud(value: unknown): AgentTraceOtlpSettings["grafanaCloud"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ...DEFAULT_TRANSPORT_SETTINGS.agentTraceOtlpConfig.grafanaCloud }
  }
  const v = value as Record<string, unknown>
  return {
    instanceId: typeof v.instanceId === "string" ? v.instanceId : "",
    apiTokenConfigured: typeof v.apiTokenConfigured === "boolean" ? v.apiTokenConfigured : false,
  }
}

const VALID_OTLP_PRESETS: ReadonlySet<AgentTraceOtlpSettings["preset"]> = new Set([
  "off",
  "grafana-cloud",
  "self-hosted",
  "custom",
])

function isValidOtlpPreset(value: unknown): value is AgentTraceOtlpSettings["preset"] {
  return (
    typeof value === "string" && VALID_OTLP_PRESETS.has(value as AgentTraceOtlpSettings["preset"])
  )
}

function sanitizeOtlpHeaders(raw: unknown): Record<string, string> {
  void raw
  // Renderer-owned headers cannot be proven credential-free. Authentication
  // belongs at the Rust Host or Collector boundary, never in WebView state.
  return {}
}

/**
 * Retention was the one persisted record read without validation — a corrupted
 * or hand-edited value went straight into `IndexedDBTransport`'s cleanup pass,
 * where a negative or NaN bound silently disables pruning. Clamped to the same
 * range the settings panel offers.
 */
function readRetentionSettings(override?: StorageOverride): LoggingRetentionSettings {
  const raw =
    readStorageJSON<LoggingRetentionSettings>(LOGGING_RETENTION_STORAGE_KEY, override) || {}
  return {
    maxEntries: clampNumber(
      raw.maxEntries,
      RETENTION_BOUNDS.maxEntries.min,
      RETENTION_BOUNDS.maxEntries.max,
      DEFAULT_RETENTION_SETTINGS.maxEntries
    ),
    maxAgeDays: clampNumber(
      raw.maxAgeDays,
      RETENTION_BOUNDS.maxAgeDays.min,
      RETENTION_BOUNDS.maxAgeDays.max,
      DEFAULT_RETENTION_SETTINGS.maxAgeDays
    ),
  }
}

function readSamplingSettings(override?: StorageOverride): Record<string, number> {
  const raw = readStorageJSON<Record<string, number>>(LOGGING_SAMPLING_STORAGE_KEY, override)
  if (!raw) {
    return {}
  }

  return Object.entries(raw).reduce<Record<string, number>>((acc, [module, rate]) => {
    if (
      typeof module === "string" &&
      module.trim().length > 0 &&
      typeof rate === "number" &&
      Number.isFinite(rate) &&
      rate >= 0 &&
      rate <= 1
    ) {
      acc[module] = rate
    }
    return acc
  }, {})
}

function applySamplingSettings(sampling: Record<string, number>): void {
  const normalized = Object.fromEntries(
    Object.entries(sampling).map(([module, rate]) => [module, { rate }])
  ) as Parameters<typeof replaceSampling>[0]
  replaceSampling(normalized)
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback
  }

  if (value < min || value > max) {
    return fallback
  }

  return value
}

function sanitizeStringArray(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) {
    return [...fallback]
  }

  const sanitized = value.filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0
  )
  return sanitized.length > 0 ? sanitized : [...fallback]
}

function sanitizePerModuleLevels(value: unknown): Record<string, LogLevel> {
  if (!value || typeof value !== "object") {
    return {}
  }
  const sanitized: Record<string, LogLevel> = {}
  for (const [prefix, level] of Object.entries(value as Record<string, unknown>)) {
    if (
      prefix.trim().length > 0 &&
      typeof level === "string" &&
      VALID_LOG_LEVELS.has(level as LogLevel)
    ) {
      sanitized[prefix] = level as LogLevel
    }
  }
  return sanitized
}

function sanitizeConfig(raw: Partial<UnifiedLoggerConfig> | null): Partial<UnifiedLoggerConfig> {
  if (!raw) {
    return {}
  }

  const sanitized: Partial<UnifiedLoggerConfig> = {}

  if (typeof raw.minLevel === "string" && VALID_LOG_LEVELS.has(raw.minLevel as LogLevel)) {
    sanitized.minLevel = raw.minLevel as LogLevel
  }

  if (typeof raw.includeStackTrace === "boolean") {
    sanitized.includeStackTrace = raw.includeStackTrace
  }

  if (typeof raw.includeSource === "boolean") {
    sanitized.includeSource = raw.includeSource
  }

  if (raw.perModuleLevels !== undefined) {
    sanitized.perModuleLevels = sanitizePerModuleLevels(raw.perModuleLevels)
  }

  sanitized.bufferSize = clampNumber(
    raw.bufferSize,
    CONFIG_BOUNDS.bufferSize.min,
    CONFIG_BOUNDS.bufferSize.max,
    DEFAULT_UNIFIED_CONFIG.bufferSize
  )
  sanitized.flushInterval = clampNumber(
    raw.flushInterval,
    CONFIG_BOUNDS.flushInterval.min,
    CONFIG_BOUNDS.flushInterval.max,
    DEFAULT_UNIFIED_CONFIG.flushInterval
  )
  sanitized.remoteQueueMaxEntries = clampNumber(
    raw.remoteQueueMaxEntries,
    CONFIG_BOUNDS.remoteQueueMaxEntries.min,
    CONFIG_BOUNDS.remoteQueueMaxEntries.max,
    DEFAULT_UNIFIED_CONFIG.remoteQueueMaxEntries
  )
  sanitized.remoteQueueMaxBytes = clampNumber(
    raw.remoteQueueMaxBytes,
    CONFIG_BOUNDS.remoteQueueMaxBytes.min,
    CONFIG_BOUNDS.remoteQueueMaxBytes.max,
    DEFAULT_UNIFIED_CONFIG.remoteQueueMaxBytes
  )
  sanitized.diagnosticRateLimitMs = clampNumber(
    raw.diagnosticRateLimitMs,
    CONFIG_BOUNDS.diagnosticRateLimitMs.min,
    CONFIG_BOUNDS.diagnosticRateLimitMs.max,
    DEFAULT_UNIFIED_CONFIG.diagnosticRateLimitMs
  )

  if (raw.redaction && typeof raw.redaction === "object") {
    sanitized.redaction = {
      enabled:
        typeof raw.redaction.enabled === "boolean"
          ? raw.redaction.enabled
          : DEFAULT_UNIFIED_CONFIG.redaction.enabled,
      replacement:
        typeof raw.redaction.replacement === "string" && raw.redaction.replacement.trim().length > 0
          ? raw.redaction.replacement
          : DEFAULT_UNIFIED_CONFIG.redaction.replacement,
      redactKeys: sanitizeStringArray(
        raw.redaction.redactKeys,
        DEFAULT_UNIFIED_CONFIG.redaction.redactKeys
      ),
      redactPatterns: sanitizeStringArray(
        raw.redaction.redactPatterns,
        DEFAULT_UNIFIED_CONFIG.redaction.redactPatterns
      ),
      maxDepth: clampNumber(
        raw.redaction.maxDepth,
        CONFIG_BOUNDS.redactionMaxDepth.min,
        CONFIG_BOUNDS.redactionMaxDepth.max,
        DEFAULT_UNIFIED_CONFIG.redaction.maxDepth
      ),
    }
  }

  return sanitized
}

function readConfigSettings(override?: StorageOverride): Partial<UnifiedLoggerConfig> {
  const raw = readStorageJSON<UnifiedLoggerConfig>(LOGGING_CONFIG_STORAGE_KEY, override)
  return sanitizeConfig(raw)
}

function getPersistedConfig(config: UnifiedLoggerConfig): Partial<UnifiedLoggerConfig> {
  return {
    minLevel: config.minLevel,
    includeStackTrace: config.includeStackTrace,
    includeSource: config.includeSource,
    perModuleLevels: { ...(config.perModuleLevels ?? {}) },
    bufferSize: config.bufferSize,
    flushInterval: config.flushInterval,
    remoteQueueMaxEntries: config.remoteQueueMaxEntries,
    remoteQueueMaxBytes: config.remoteQueueMaxBytes,
    diagnosticRateLimitMs: config.diagnosticRateLimitMs,
    redaction: {
      enabled: config.redaction.enabled,
      replacement: config.redaction.replacement,
      redactKeys: [...config.redaction.redactKeys],
      redactPatterns: [...config.redaction.redactPatterns],
      maxDepth: config.redaction.maxDepth,
    },
  }
}

function persistSettings(
  config: UnifiedLoggerConfig,
  transports: LoggingTransportSettings,
  retention: LoggingRetentionSettings
): void {
  if (typeof window === "undefined") {
    return
  }
  // Write config and retention BEFORE transports so a quota error on either
  // auxiliary key never leaves newly-enabled outbound transports half-persisted
  // on disk or broadcast to peer windows (audit SC01).
  localStorage.setItem(LOGGING_CONFIG_STORAGE_KEY, JSON.stringify(getPersistedConfig(config)))
  localStorage.setItem(LOGGING_RETENTION_STORAGE_KEY, JSON.stringify(retention))
  localStorage.setItem(LOGGING_TRANSPORTS_STORAGE_KEY, JSON.stringify(transports))
}

/**
 * The options each registered transport was built with, by name. The registry
 * keeps the first instance under a name and ignores a later one, so building a
 * fresh transport on every settings apply did two wrong things: a changed
 * option (a remote log endpoint, the native minimum level) never took effect,
 * and the discarded instance had already started its flush timer, online
 * listeners and — for remote logging — a drain of the persisted retry queue.
 */
const transportBindings = new Map<string, string>()

/**
 * Register `name`, building it only when nothing is registered under it or the
 * options it was built with changed. A changed transport is closed (which
 * flushes what it holds to its own destination) and replaced.
 */
function ensureTransport(
  name: string,
  options: unknown,
  create: () => Transport,
  beforeReplace?: (existing: Transport) => void
): void {
  const binding = JSON.stringify(options ?? null)
  const existing = getTransport(name)
  if (existing && transportBindings.get(name) === binding) {
    addTransport(existing)
    return
  }
  if (existing) {
    beforeReplace?.(existing)
    removeTransport(name)
  }
  addTransport(create())
  transportBindings.set(name, binding)
}

function dropTransport(name: string): void {
  removeTransport(name)
  transportBindings.delete(name)
}

/** Cached OTLP behavior exporter reused across unrelated log settings saves (audit UI17). */
let cachedBehaviorOtlpExporter: { key: string; exporter: BehaviorEventExporter } | null = null

function applyTransportSettings(
  transports: LoggingTransportSettings,
  retention: LoggingRetentionSettings,
  config: UnifiedLoggerConfig
): void {
  const runtime = resolveObservabilityRuntime({
    isTauri: isTauri(),
    platformHint: process.env.NEXT_PUBLIC_PLATFORM,
    userAgent: typeof navigator === "undefined" ? "" : navigator.userAgent,
  })
  const installationId = resolveObservabilityInstallationId(
    typeof localStorage === "undefined" ? undefined : localStorage
  )
  const postHogProductDistinctId = resolvePostHogProductDistinctId(
    typeof localStorage === "undefined" ? undefined : localStorage
  )
  const posthogDestinations = resolvePostHogDestinations(transports.posthogConfig)

  if (transports.console) {
    ensureTransport("console", null, () => createConsoleTransport())
  } else {
    dropTransport("console")
  }

  if (transports.indexedDB) {
    // `bufferSize` / `flushInterval` are the write-batching knobs of this
    // transport, and the only consumer of those two config fields. They were
    // sanitized on read and persisted on save but never passed here, so both
    // silently ran at the transport's own defaults.
    const indexedDbOptions = {
      maxEntries: retention.maxEntries,
      retentionDays: retention.maxAgeDays,
      bufferSize: config.bufferSize,
      flushInterval: config.flushInterval,
    }
    const existing = getTransport<IndexedDBTransport>("indexeddb")
    if (existing && typeof existing.updateOptions === "function") {
      existing.updateOptions(indexedDbOptions)
      addTransport(existing)
    } else {
      removeTransport("indexeddb")
      addTransport(createIndexedDBTransport(indexedDbOptions))
    }
  } else {
    removeTransport("indexeddb")
  }

  const observabilitySpoolEnabled =
    transports.indexedDB && process.env.NEXT_PUBLIC_OBSERVABILITY_V1_SPOOL !== "0"
  if (observabilitySpoolEnabled) {
    const existing = getTransport<ObservabilitySpoolTransport>("observability-spool")
    if (existing) {
      addTransport(existing)
    } else {
      // Local recovery buffer: without an active upstream ACK drainer, evict
      // expired rows (7-day TTL) and rotate out the oldest warn+ record when
      // full so stale warnings cannot permanently wedge new error diagnostics.
      const spool = new ObservabilitySpool(new IndexedDBObservabilitySpoolStore(), {
        maxEvents: OBSERVABILITY_SPOOL_MAX_EVENTS,
        maxBytes: OBSERVABILITY_SPOOL_MAX_BYTES,
        maxAgeMs: OBSERVABILITY_SPOOL_MAX_AGE_MS,
        protectedOverflowPolicy: "evict-oldest",
      })
      addTransport(
        createObservabilitySpoolTransport({
          spool,
          scope: () =>
            createObservabilityRuntimeScope({
              runtime,
              processId: logContext.sessionId,
              storage: typeof localStorage === "undefined" ? undefined : localStorage,
            }),
          onDiagnostic: (event) => {
            emitLoggerDiagnostic({
              code: event.code,
              message: event.message,
              level: event.level,
              data: event.data,
              sourceTransport: event.sourceTransport || "observability-spool",
              skipTransports: ["observability-spool"],
            })
          },
        })
      )
    }
  } else {
    removeTransport("observability-spool")
  }

  // Both native legs are Tauri-only: `NativeTransport` and
  // `BreadcrumbTransport` drop every entry outside the desktop shell and
  // report `offline` from construction. Registering them on the web or in the
  // Capacitor app on the strength of the (default-on) native toggle put two
  // permanently-offline transports in every health read — `/logs` showed an
  // amber "5/7" and two red tiles on a browser that had nothing wrong with it.
  // The toggle still decides on the desktop; elsewhere there is no native leg
  // to turn on.
  const nativeLeg = transports.native && isTauri()
  if (nativeLeg) {
    const nativeOptions = {
      minLevel: transports.nativeConfig.minLevel,
      batchSize: transports.nativeConfig.batchSize,
      flushInterval: transports.nativeConfig.flushInterval,
    }
    ensureTransport("native", nativeOptions, () => createNativeTransport(nativeOptions))
  } else {
    dropTransport("native")
  }
  void setPlatformLoggingConfig({
    enabled: transports.native,
    minLevel: transports.nativeConfig.minLevel,
  })

  // Breadcrumb transport rides the native toggle: it only has anything to do
  // on desktop (it forwards to the Rust crash-context ring), and it's the
  // first real consumer of `pushCrashBreadcrumb`. No separate setting — when
  // native logging is on we also want crash breadcrumbs.
  if (nativeLeg) {
    ensureTransport("breadcrumb", null, () => createBreadcrumbTransport())
  } else {
    dropTransport("breadcrumb")
  }

  const remoteEndpoint = transports.remoteConfig.endpoint || config.remoteEndpoint
  if (transports.remote && remoteEndpoint && isCredentiallessOtlpEndpoint(remoteEndpoint)) {
    const remoteOptions = {
      endpoint: remoteEndpoint,
      batchSize: transports.remoteConfig.batchSize,
      flushInterval: transports.remoteConfig.flushInterval,
      maxRetries: transports.remoteConfig.maxRetries,
      retryDelay: transports.remoteConfig.retryDelay,
      maxQueueEntries: config.remoteQueueMaxEntries,
      maxQueueBytes: config.remoteQueueMaxBytes,
      diagnosticRateLimitMs: config.diagnosticRateLimitMs,
      tauri: isTauri(),
    }
    ensureTransport(
      "remote",
      remoteOptions,
      () =>
        createRemoteTransport({
          endpoint: remoteOptions.endpoint,
          batchSize: remoteOptions.batchSize,
          flushInterval: remoteOptions.flushInterval,
          maxRetries: remoteOptions.maxRetries,
          retryDelay: remoteOptions.retryDelay,
          maxQueueEntries: remoteOptions.maxQueueEntries,
          maxQueueBytes: remoteOptions.maxQueueBytes,
          diagnosticRateLimitMs: remoteOptions.diagnosticRateLimitMs,
          privacyPredicate: hasNoLeakingPii,
          fetchImpl: isTauri()
            ? createTauriOtlpFetch({ credential: { kind: "none" } })
            : globalThis.fetch.bind(globalThis),
          diagnosticEmitter: (event) => {
            emitLoggerDiagnostic({
              code: event.code,
              message: event.message,
              level: event.level,
              data: event.data,
              sourceTransport: event.sourceTransport || "remote",
              skipTransports: ["remote"],
            })
          },
        }),
      // Remote logging's endpoint is fixed per transport: a repointed one
      // must not flush what it collected for the old endpoint to it, or keep
      // it for the new one (the persisted batches name their endpoint, and the
      // next transport refuses the others on drain).
      (existing) => {
        const remote = existing as RemoteTransport
        if (remote.endpoint !== remoteOptions.endpoint) {
          void remote.discardPending("destination-changed")
        }
      }
    )
  } else {
    // Withdrawn consent discards — the buffer, the request on the wire and the
    // persisted retry queue. `removeTransport` closes, and a close flushes.
    void getTransport<RemoteTransport>("remote")?.discardPending()
    dropTransport("remote")
  }

  const langfuseRuntimeEnabled =
    transports.langfuse &&
    transports.langfuseConfig.enabled &&
    process.env.NEXT_PUBLIC_LANGFUSE_TRACING_DISABLED !== "1"
  const hasAiExecutionHost = hasHostRuntime()
  // A Langfuse transport is built for one destination and content policy. The
  // registry keeps the first instance under a name, so re-adding a new one
  // after a settings change left the old instance — old destination, old
  // capture flags — in place; and `removeTransport` closes, which FLUSHES, and
  // the Host resolves the destination when a batch arrives, so the old queue
  // reached the newly configured project (audit A03). Replace on any change and
  // discard the old queue; withdrawn consent discards too.
  const existingLangfuse = getTransport<LangfuseTransport>("langfuse")
  if (langfuseRuntimeEnabled && hasAiExecutionHost) {
    const langfuseOptions = {
      enabled: true,
      baseUrl: transports.langfuseConfig.baseUrl,
      publicKey: transports.langfuseConfig.publicKey,
      secretKeyConfigured: transports.langfuseConfig.secretKeyConfigured,
      environment: transports.langfuseConfig.environment,
      release: APP_VERSION,
      captureModelContent: transports.langfuseConfig.captureModelContent,
      captureToolContent: transports.langfuseConfig.captureToolContent,
      maxPreviewBytes: transports.agentTraceConfig.maxPreviewBytes,
      hostIngest: ingestLangfuseTraceBatch,
    }
    if (existingLangfuse?.binding !== langfuseTransportBinding(langfuseOptions)) {
      existingLangfuse?.discardPending("destination-changed")
      removeTransport("langfuse")
      addTransport(createLangfuseTransport(langfuseOptions))
    }
  } else {
    existingLangfuse?.discardPending("shutdown-discarded")
    removeTransport("langfuse")
  }

  if (transports.agentTrace) {
    const existing = getTransport<AgentTraceTransport>("agent-trace")
    if (existing && typeof existing.updateOptions === "function") {
      existing.updateOptions({
        captureContent: transports.agentTraceConfig.captureContent,
        maxPreviewBytes: transports.agentTraceConfig.maxPreviewBytes,
        onPersisted: offerPersistedSpansToOnlineEval,
      })
      addTransport(existing)
    } else {
      removeTransport("agent-trace")
      addTransport(
        createAgentTraceTransport({
          captureContent: transports.agentTraceConfig.captureContent,
          maxPreviewBytes: transports.agentTraceConfig.maxPreviewBytes,
          onPersisted: offerPersistedSpansToOnlineEval,
        })
      )
    }
    setAgentTraceWriter(dispatchSpanToTransports)
  } else {
    removeTransport("agent-trace")
    setAgentTraceWriter(transports.agentTraceOtlp ? dispatchSpanToTransports : null)
  }

  // Online evaluation is fed by the agent-trace transport's persistence
  // receipt (`onPersisted` above), not by the span fan-out: its worker reads a
  // trace back out of `agentTraces`, so a root offered before it committed was
  // scored as a pending root with no tools (audit A12), and with the store off
  // the fan-out queued traces that were never persisted at all. Registered
  // unconditionally because it gates itself on POLICY: with none enabled the
  // cache is empty and an offer returns after one array check. Putting it
  // behind its own setting would mean a policy the user just enabled does
  // nothing until a reload.
  removeTransport("eval-online")
  addTransport(
    createEvalOnlineTransport({
      loadPolicies: getCachedOnlineEvalPolicies,
      enqueue: (input) => enqueueOnlineEval(input),
    })
  )
  void refreshOnlineEvalPolicyCache()

  const genericOtlpMode = resolveOtlpEgressPolicy({
    isTauri: isTauri(),
    preset: transports.agentTraceOtlpConfig.preset,
  })
  const genericOtlpCredential =
    transports.agentTraceOtlpConfig.preset === "grafana-cloud"
      ? {
          kind: "grafanaCloud" as const,
          instanceId: transports.agentTraceOtlpConfig.grafanaCloud.instanceId,
        }
      : ({ kind: "none" } as const)
  const genericOtlpFetch =
    genericOtlpMode === "host"
      ? createTauriOtlpFetch({ credential: genericOtlpCredential })
      : globalThis.fetch.bind(globalThis)
  // Names the credential the generic OTLP queues are collected for. With the
  // endpoint it is each queue's destination: change either and the queued
  // telemetry is discarded (`destination-changed`) rather than delivered to
  // the new receiver.
  const genericOtlpFingerprint = `${genericOtlpMode}|${
    genericOtlpCredential.kind === "grafanaCloud"
      ? `grafanaCloud:${genericOtlpCredential.instanceId}`
      : "none"
  }`
  const configuredTraceEndpoint = transports.agentTraceOtlpConfig.endpoint
  const genericTraceEndpoint =
    genericOtlpMode === "blocked" || !isCredentiallessOtlpEndpoint(configuredTraceEndpoint)
      ? ""
      : configuredTraceEndpoint
  // The native exporter's metrics endpoint passes the same egress policy as
  // the trace endpoint; it is never derived from it.
  const configuredMetricsEndpoint = transports.agentTraceOtlpConfig.metricsEndpoint.trim()
  const genericMetricsEndpoint =
    genericOtlpMode === "blocked" || !isCredentiallessOtlpEndpoint(configuredMetricsEndpoint)
      ? ""
      : configuredMetricsEndpoint

  // OTLP exporter — independent toggle from the Dexie sink so users can run
  // either alone or both together (Dexie powers the in-app UI, OTLP feeds
  // Grafana / Tempo / Honeycomb / Datadog). Empty endpoint short-circuits
  // to a `degraded` health status inside the transport itself.
  if (transports.agentTraceOtlp) {
    const otlpExisting = getTransport<OtlpHttpTransport>("agent-trace-otlp")
    const otlpOptions = {
      endpoint: genericTraceEndpoint,
      destinationFingerprint: genericOtlpFingerprint,
      headers: {},
      resource: {
        serviceName: transports.agentTraceOtlpConfig.serviceName,
        environment: transports.agentTraceOtlpConfig.environment || undefined,
      },
      // Remote OTLP is metadata-only even when local agent-trace previews are enabled.
      captureContent: false,
      maxPreviewBytes: 0,
      fetchImpl: genericOtlpFetch,
    } as const
    if (otlpExisting && typeof otlpExisting.updateOptions === "function") {
      otlpExisting.updateOptions(otlpOptions)
      addTransport(otlpExisting)
    } else {
      removeTransport("agent-trace-otlp")
      addTransport(createOtlpHttpTransport(otlpOptions))
    }
    // Make sure the emitter writer is wired even when the Dexie sink is off
    // — otherwise spans never reach any transport.
    setAgentTraceWriter(dispatchSpanToTransports)
  } else {
    // Withdrawn consent: drop the queue and abort the request on the wire.
    // `removeTransport` alone would `close()`, which flushes what was queued.
    getTransport<OtlpHttpTransport>("agent-trace-otlp")?.discardPending()
    removeTransport("agent-trace-otlp")
  }

  // Ordinary application logs have a separate consent switch from traces.
  // Both share the destination metadata, but use the OTLP Logs signal and
  // therefore cannot silently expand trace consent into log export consent.
  if (transports.otlpLogs) {
    const endpoint = otlpLogsEndpoint(genericTraceEndpoint)
    const options = {
      endpoint,
      destinationFingerprint: genericOtlpFingerprint,
      resource: {
        serviceName: transports.agentTraceOtlpConfig.serviceName || "cognia-renderer",
        serviceVersion: APP_VERSION,
        environment: transports.agentTraceOtlpConfig.environment || undefined,
      },
      fetchImpl: genericOtlpFetch,
    } as const
    const existing = getTransport<OtlpLogTransport>("otlp-logs")
    if (existing) {
      existing.updateOptions(options)
      addTransport(existing)
    } else {
      addTransport(createOtlpLogTransport(options))
    }
  } else {
    getTransport<OtlpLogTransport>("otlp-logs")?.discardPending()
    removeTransport("otlp-logs")
  }

  for (const destination of posthogDestinations.filter((item) => item.aiObservability)) {
    const transportName = `agent-trace-posthog-${destination.id}`
    const existing = getTransport<OtlpHttpTransport>(transportName)
    const fetchImpl = isTauri()
      ? createTauriOtlpFetch({
          credential: { kind: "posthog", projectToken: destination.projectToken },
        })
      : createWebPostHogFetch(destination.projectToken)
    const options = {
      transportName,
      endpoint: postHogAiEndpoint(destination.host),
      destinationFingerprint: `${destination.host}|${destination.projectToken}`,
      resource: {
        serviceName: "cognia-ai",
        environment: transports.agentTraceOtlpConfig.environment || undefined,
        // PostHog resolves the person of an `$ai_generation` from this span
        // attribute. Without it the renderer's half of a turn lands on a
        // different (anonymous) person than the sidecar's half, which already
        // stamps the same id through `enrichSpan`.
        spanAttributes: { "posthog.distinct_id": installationId },
      },
      captureContent: false,
      maxPreviewBytes: 0,
      // PostHog's OTLP intake rejects request bodies above 4 MB. The transport
      // recursively splits by serialized UTF-8 size before sending.
      maxRequestBytes: 4 * 1024 * 1024,
      fetchImpl,
    } as const
    if (existing) {
      existing.updateOptions(options)
      addTransport(existing)
    } else {
      addTransport(createOtlpHttpTransport(options))
    }
  }
  for (const id of ["managed", "byo"] as const) {
    if (!posthogDestinations.some((item) => item.id === id && item.aiObservability)) {
      const transportName = `agent-trace-posthog-${id}`
      getTransport<OtlpHttpTransport>(transportName)?.discardPending()
      removeTransport(transportName)
    }
  }

  const hasPostHogAi = posthogDestinations.some((item) => item.aiObservability)
  setAgentTracePendingWriter(transports.agentTrace ? persistPendingSpan : null)
  setAgentTraceWriter(
    transports.agentTrace || transports.agentTraceOtlp || langfuseRuntimeEnabled || hasPostHogAi
      ? dispatchSpanToTransports
      : null
  )
  if (isTauri()) {
    void configureTauriSidecarTelemetry({
      enabled: transports.agentTraceOtlp && Boolean(genericTraceEndpoint),
      endpoint: genericTraceEndpoint || "http://localhost",
      headers: {},
      serviceName: "cognia-sidecar",
      environment: transports.agentTraceOtlp ? transports.agentTraceOtlpConfig.environment : "",
      credential:
        transports.agentTraceOtlp && transports.agentTraceOtlpConfig.preset === "grafana-cloud"
          ? {
              kind: "grafanaCloud",
              instanceId: transports.agentTraceOtlpConfig.grafanaCloud.instanceId,
            }
          : { kind: "none" },
      posthogDestinations: posthogDestinations
        .filter((item) => item.aiObservability)
        .map(({ id, host, projectToken }) => ({ id, host, projectToken })),
      installationId,
      metricsEndpoint:
        transports.agentTraceOtlp && genericTraceEndpoint ? genericMetricsEndpoint : "",
    }).catch(() => {})
  }

  // Behavior telemetry has its own opt-in and remains independent of the
  // engineering trace transport toggle. It may reuse the configured OTLP
  // destination, but disabling traces must not disable behavior export.
  const behaviorExporters: BehaviorEventExporter[] = []
  const behaviorEndpoint = otlpLogsEndpoint(genericTraceEndpoint)
  const behaviorOtlpKey = behaviorEndpoint
    ? `${behaviorEndpoint}\u0000${genericOtlpFingerprint}`
    : null
  if (behaviorEndpoint && behaviorOtlpKey) {
    if (!cachedBehaviorOtlpExporter || cachedBehaviorOtlpExporter.key !== behaviorOtlpKey) {
      cachedBehaviorOtlpExporter = {
        key: behaviorOtlpKey,
        exporter: createOtlpBehaviorEventExporter(async (body, signal) => {
          const response = await genericOtlpFetch(behaviorEndpoint, {
            signal,
            keepalive: true,
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          })
          // Validate HTTP 2xx partialSuccess rejections and non-OTLP markup
          // answers using the shared OTLP response contract (audit UI06).
          const outcome = await readOtlpExportOutcome(response, "logs")
          if (outcome.kind !== "accepted") {
            const detail =
              outcome.kind === "partial"
                ? `partial rejection (${outcome.rejected} rejected${outcome.message ? `: ${outcome.message}` : ""})`
                : outcome.kind === "permanent"
                  ? outcome.message || `status ${outcome.status}`
                  : `status ${outcome.status}`
            throw new Error(`OTLP logs export failed: ${detail}`)
          }
        }),
      }
    }
    behaviorExporters.push(cachedBehaviorOtlpExporter.exporter)
  } else {
    cachedBehaviorOtlpExporter = null
  }
  const managed = posthogDestinations.find((item) => item.id === "managed")
  const byo = posthogDestinations.find((item) => item.id === "byo")
  behaviorExporters.push(
    ...buildPostHogProductExporters({
      installationId: postHogProductDistinctId,
      appVersion: APP_VERSION,
      runtime,
      // The desktop CSP (`connect-src` in tauri.conf.json) does not allow the
      // renderer to reach PostHog directly, so the capture batch goes out over
      // the same Rust leg as every other outbound request.
      postJson: isTauri()
        ? (url, body, signal) => postTauriTelemetryJson(url, body, { kind: "none" }, signal)
        : undefined,
      managed: {
        enabled: managed?.productAnalytics === true,
        host: managed?.host ?? "",
        projectToken: managed?.projectToken ?? "",
      },
      byo: {
        enabled: byo?.productAnalytics === true,
        host: byo?.host ?? "",
        projectToken: byo?.projectToken ?? "",
      },
    })
  )
  configureBehaviorEventExporters(behaviorExporters)
}

interface ResolvedPostHogDestination {
  id: "managed" | "byo"
  host: string
  projectToken: string
  productAnalytics: boolean
  aiObservability: boolean
}

export function resolvePostHogDestinations(
  config: PostHogTelemetrySettings
): ResolvedPostHogDestination[] {
  const destinations: ResolvedPostHogDestination[] = []
  const managedHost = process.env.NEXT_PUBLIC_POSTHOG_HOST?.trim() ?? ""
  const managedToken = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN?.trim() ?? ""
  const normalizedManagedHost = normalizePostHogOrigin(managedHost)
  if (normalizedManagedHost && isValidPostHogProject(managedHost, managedToken)) {
    destinations.push({
      id: "managed",
      host: normalizedManagedHost,
      projectToken: managedToken,
      ...config.managed,
    })
  }
  const byoHost = config.byo.host.trim()
  const byoToken = config.byo.projectToken.trim()
  const normalizedByoHost = normalizePostHogOrigin(byoHost)
  if (normalizedByoHost && isValidPostHogProject(byoHost, byoToken)) {
    // A BYO project that IS the managed one is one destination, not two: two
    // entries registered two transports (and two sidecar exporters) for the
    // same project, so every span and product event arrived twice (audit A07).
    // The consents merge — either one enabling a stream sends it once.
    const managed = destinations.find(
      (item) => item.host === normalizedByoHost && item.projectToken === byoToken
    )
    if (managed) {
      managed.productAnalytics = managed.productAnalytics || config.byo.productAnalytics
      managed.aiObservability = managed.aiObservability || config.byo.aiObservability
      return destinations
    }
    destinations.push({
      id: "byo",
      host: normalizedByoHost,
      projectToken: byoToken,
      productAnalytics: config.byo.productAnalytics,
      aiObservability: config.byo.aiObservability,
    })
  }
  return destinations
}

export function postHogAiEndpoint(host: string): string {
  return `${new URL(host).origin}/i/v0/ai/otel`
}

function createWebPostHogFetch(projectToken: string): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers)
    headers.set("Authorization", `Bearer ${projectToken}`)
    return globalThis.fetch(input, { ...init, headers })
  }
}

export function otlpLogsEndpoint(tracesEndpoint: string): string {
  const trimmed = tracesEndpoint.trim()
  if (!trimmed) return ""
  if (/\/v1\/traces\/?$/.test(trimmed)) {
    return trimmed.replace(/\/v1\/traces\/?$/, "/v1/logs")
  }
  return `${trimmed.replace(/\/$/, "")}/v1/logs`
}

/**
 * The transports that consume Agent Trace spans: the local trace store and
 * the Agent OTLP / Langfuse / PostHog AI exporters. Each applies the span
 * content contract and its own destination consent. Online evaluation is not
 * one: it reads what the store committed (`offerPersistedSpansToOnlineEval`).
 *
 * Every other transport is an ordinary log sink — console, the `cognia-logs`
 * IndexedDB store, native files, crash breadcrumbs, the observability spool,
 * ordinary remote logging, OTLP Logs. None of them knows the span contract,
 * and ordinary-log consent is not trace consent, so a span never reaches one
 * (audit A01: the full span, previews and event text included, used to land in
 * `cognia-logs` and at a configured remote log endpoint with content capture
 * and Agent OTLP both off). The log panel's trace rows read the `agentTraces`
 * store directly (`useAgentTraceAsLogs`), so nothing is lost by it.
 */
function isAgentTraceSpanSink(transport: Transport): boolean {
  return transport instanceof AgentTraceTransport || transport instanceof OtlpHttpTransport
}

/** Hand a finished span to every span sink as a span-shaped log entry. The
 * sinks recognise `data.kind === "agent-trace-span"`. Failures are swallowed
 * so an unwired transport can't break an instrumented call site. */
function dispatchSpanToTransports(span: AgentTraceSpan): void {
  const entry = spanToLogEntry(span)
  // A local mirror of work another process already exports (each model call
  // of a sidecar AI SDK turn, which the sidecar's own OpenTelemetry pipeline
  // sends to every destination) goes to the local store only: a renderer
  // exporter — generic OTLP, Langfuse, PostHog AI — would send it twice.
  const localOnly = isLocalOnlySpan(span)
  for (const t of getTransports()) {
    if (!isAgentTraceSpanSink(t)) continue
    if (localOnly && !(t instanceof AgentTraceTransport)) continue
    try {
      void t.log(entry)
      if (t.name === "agent-trace") void t.flush?.()
    } catch {
      // Transports report their own diagnostics; the emitter contract
      // forbids throwing back into instrumented code.
    }
  }
}

/** The agent-trace transport's persistence receipt, handed to online evaluation. */
function offerPersistedSpansToOnlineEval(spans: readonly AgentTraceSpan[]): void {
  getTransport<EvalOnlineTransport>("eval-online")?.observePersisted(spans)
}

function persistPendingSpan(span: AgentTraceSpan): void {
  const transport = getTransport<AgentTraceTransport>("agent-trace")
  if (!transport) return
  transport.log(spanToLogEntry(span))
  // Queue the IndexedDB transaction immediately. A synchronous start/end call
  // is not a disk-commit acknowledgement; callers can await transport.flush()
  // and inspect transport.getHealth() for a persistence failure.
  void transport.flush()
}

function otlpDestinationSignature(config: AgentTraceOtlpSettings): string {
  return [
    config.preset,
    config.endpoint.trim(),
    config.metricsEndpoint.trim(),
    config.grafanaCloud.instanceId.trim(),
  ].join("|")
}

function hasOtlpDestinationConfigured(transports: LoggingTransportSettings): boolean {
  const cfg = transports.agentTraceOtlpConfig
  return (
    transports.agentTraceOtlp ||
    transports.otlpLogs ||
    cfg.endpoint.trim().length > 0 ||
    (cfg.preset === "grafana-cloud" && cfg.grafanaCloud.instanceId.trim().length > 0)
  )
}

function hasWithdrawnOutboundDestination(
  previous: LoggingTransportSettings,
  next: LoggingTransportSettings
): boolean {
  const prevRemoteEndpoint = previous.remoteConfig.endpoint.trim()
  const nextRemoteEndpoint = next.remoteConfig.endpoint.trim()
  if (
    previous.remote &&
    prevRemoteEndpoint &&
    (!next.remote || nextRemoteEndpoint !== prevRemoteEndpoint)
  ) {
    return true
  }
  if (
    previous.langfuse &&
    (!next.langfuse ||
      previous.langfuseConfig.baseUrl !== next.langfuseConfig.baseUrl ||
      previous.langfuseConfig.publicKey !== next.langfuseConfig.publicKey ||
      (previous.langfuseConfig.captureModelContent && !next.langfuseConfig.captureModelContent) ||
      (previous.langfuseConfig.captureToolContent && !next.langfuseConfig.captureToolContent))
  ) {
    return true
  }
  const otlpTargetChanged =
    otlpDestinationSignature(previous.agentTraceOtlpConfig) !==
    otlpDestinationSignature(next.agentTraceOtlpConfig)
  if (previous.agentTraceOtlp && (!next.agentTraceOtlp || otlpTargetChanged)) {
    return true
  }
  if (previous.otlpLogs && (!next.otlpLogs || otlpTargetChanged)) return true
  // Even when trace/log switches are off, behavior telemetry reuses the OTLP
  // endpoint whenever `genericTraceEndpoint` is configured (bootstrap.ts:1165).
  if (hasOtlpDestinationConfigured(previous) && otlpTargetChanged) return true

  const prevManaged = previous.posthogConfig.managed
  const nextManaged = next.posthogConfig.managed
  if (prevManaged.productAnalytics && !nextManaged.productAnalytics) return true
  if (prevManaged.aiObservability && !nextManaged.aiObservability) return true

  const prevByo = previous.posthogConfig.byo
  const nextByo = next.posthogConfig.byo
  const byoTargetChanged =
    prevByo.host.trim() !== nextByo.host.trim() ||
    prevByo.projectToken.trim() !== nextByo.projectToken.trim()
  if (prevByo.productAnalytics && (!nextByo.productAnalytics || byoTargetChanged)) return true
  if (prevByo.aiObservability && (!nextByo.aiObservability || byoTargetChanged)) return true

  return false
}

function failClosedOutboundTransports(
  previous: LoggingTransportSettings,
  next: LoggingTransportSettings
): LoggingTransportSettings {
  const remoteTargetChanged =
    previous.remoteConfig.endpoint.trim() !== next.remoteConfig.endpoint.trim()
  const langfuseTargetChanged =
    previous.langfuseConfig.baseUrl !== next.langfuseConfig.baseUrl ||
    previous.langfuseConfig.publicKey !== next.langfuseConfig.publicKey
  const otlpTargetChanged =
    otlpDestinationSignature(previous.agentTraceOtlpConfig) !==
    otlpDestinationSignature(next.agentTraceOtlpConfig)
  const byoTargetChanged =
    previous.posthogConfig.byo.host.trim() !== next.posthogConfig.byo.host.trim() ||
    previous.posthogConfig.byo.projectToken.trim() !== next.posthogConfig.byo.projectToken.trim()

  const safeLangfuse = previous.langfuse && next.langfuse && !langfuseTargetChanged
  const safeOtlpConfig = otlpTargetChanged
    ? {
        ...next.agentTraceOtlpConfig,
        preset: "off" as const,
        endpoint: "",
        metricsEndpoint: "",
        grafanaCloud: { ...next.agentTraceOtlpConfig.grafanaCloud, instanceId: "" },
      }
    : next.agentTraceOtlpConfig

  return {
    ...next,
    remote: previous.remote && next.remote && !remoteTargetChanged,
    remoteConfig: remoteTargetChanged ? { ...next.remoteConfig, endpoint: "" } : next.remoteConfig,
    langfuse: safeLangfuse,
    langfuseConfig: {
      ...next.langfuseConfig,
      enabled: safeLangfuse,
      captureModelContent:
        safeLangfuse &&
        previous.langfuseConfig.captureModelContent &&
        next.langfuseConfig.captureModelContent,
      captureToolContent:
        safeLangfuse &&
        previous.langfuseConfig.captureToolContent &&
        next.langfuseConfig.captureToolContent,
    },
    agentTraceOtlp: previous.agentTraceOtlp && next.agentTraceOtlp && !otlpTargetChanged,
    agentTraceOtlpConfig: safeOtlpConfig,
    otlpLogs: previous.otlpLogs && next.otlpLogs && !otlpTargetChanged,
    posthogConfig: {
      managed: {
        productAnalytics:
          previous.posthogConfig.managed.productAnalytics &&
          next.posthogConfig.managed.productAnalytics,
        aiObservability:
          previous.posthogConfig.managed.aiObservability &&
          next.posthogConfig.managed.aiObservability,
      },
      byo: {
        ...next.posthogConfig.byo,
        productAnalytics:
          previous.posthogConfig.byo.productAnalytics &&
          next.posthogConfig.byo.productAnalytics &&
          !byoTargetChanged,
        aiObservability:
          previous.posthogConfig.byo.aiObservability &&
          next.posthogConfig.byo.aiObservability &&
          !byoTargetChanged,
      },
    },
  }
}

function reloadLoggingSettingsFromStorage(override?: StorageOverride): LoggingBootstrapState {
  const persistedConfig = readConfigSettings(override)
  const transportSettings = readTransportSettings(override)
  const retentionSettings = readRetentionSettings(override)
  const samplingSettings = readSamplingSettings(override)
  const nextConfig: Partial<UnifiedLoggerConfig> = {
    ...DEFAULT_UNIFIED_CONFIG,
    ...persistedConfig,
    enableConsole: transportSettings.console,
    enableStorage: transportSettings.indexedDB,
    enableRemote: transportSettings.remote,
    maxStorageEntries: retentionSettings.maxEntries,
    redaction: {
      ...DEFAULT_UNIFIED_CONFIG.redaction,
      ...(persistedConfig.redaction || {}),
    },
  }
  updateLoggerConfig(nextConfig)
  const mergedConfig = getLoggerConfig()
  applyTransportSettings(transportSettings, retentionSettings, mergedConfig)
  applySamplingSettings(samplingSettings)
  currentState = {
    config: mergedConfig,
    transports: transportSettings,
    retention: retentionSettings,
  }
  notifyLoggingStateListeners(currentState)
  return currentState
}

function ensureLoggingStorageSync(): void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return
  const host = window as unknown as Record<symbol, (() => void) | undefined>
  host[LOGGING_STORAGE_SYNC_SYMBOL]?.()
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && !LOGGING_STORAGE_KEYS.has(event.key)) return
    if (!hasBootstrapped) return
    const override =
      event.key !== null && (event.newValue !== null || event.oldValue !== null)
        ? { key: event.key, raw: event.newValue }
        : undefined
    reloadLoggingSettingsFromStorage(override)
  }
  window.addEventListener("storage", onStorage)
  host[LOGGING_STORAGE_SYNC_SYMBOL] = () => window.removeEventListener("storage", onStorage)
}

export function bootstrapLogger(config?: Partial<UnifiedLoggerConfig>): LoggingBootstrapState {
  installPersonalLogEgressPolicy()
  const persistedConfig = readConfigSettings()
  const transportSettings = readTransportSettings()
  const retentionSettings = readRetentionSettings()
  const samplingSettings = readSamplingSettings()
  const nextConfig: Partial<UnifiedLoggerConfig> = {
    ...persistedConfig,
    ...config,
    enableConsole: transportSettings.console,
    enableStorage: transportSettings.indexedDB,
    enableRemote: transportSettings.remote,
    maxStorageEntries: retentionSettings.maxEntries,
    ...(persistedConfig.redaction || config?.redaction
      ? {
          redaction: {
            ...DEFAULT_UNIFIED_CONFIG.redaction,
            ...(persistedConfig.redaction || {}),
            ...(config?.redaction || {}),
          },
        }
      : {}),
  }

  if (!hasBootstrapped) {
    initLogger(nextConfig)
    hasBootstrapped = true
  } else if (config) {
    updateLoggerConfig(nextConfig)
  }

  const mergedConfig = getLoggerConfig()
  applyTransportSettings(transportSettings, retentionSettings, mergedConfig)
  applySamplingSettings(samplingSettings)
  ensureLoggingStorageSync()
  // Legacy runtime call sites still enter the same redaction, persistence,
  // native, and remote pipeline. Tests install the bridge against an explicit
  // console target so Jest module resets never leave global wrappers behind.
  if (process.env.NODE_ENV !== "test") installConsoleBridge()

  currentState = {
    config: mergedConfig,
    transports: transportSettings,
    retention: retentionSettings,
  }

  return currentState
}

export function applyLoggingSettings(params: {
  config?: Partial<UnifiedLoggerConfig>
  transports?: Partial<LoggingTransportSettings>
  retention?: Partial<LoggingRetentionSettings>
  persist?: boolean
}): LoggingBootstrapState {
  if (!hasBootstrapped) {
    bootstrapLogger()
  }

  const existing = currentState || {
    config: getLoggerConfig(),
    transports: readTransportSettings(),
    retention: readRetentionSettings(),
  }

  const requestedTransports = params.transports || {}
  const mergedLangfuseConfig = requestedTransports.langfuseConfig
    ? { ...existing.transports.langfuseConfig, ...requestedTransports.langfuseConfig }
    : { ...existing.transports.langfuseConfig }
  const resolvedLangfuseEnabled =
    requestedTransports.langfuse !== undefined &&
    requestedTransports.langfuseConfig?.enabled === undefined
      ? requestedTransports.langfuse
      : requestedTransports.langfuse !== undefined
        ? Boolean(requestedTransports.langfuse && mergedLangfuseConfig.enabled)
        : mergedLangfuseConfig.enabled
  const nextTransports: LoggingTransportSettings = {
    ...existing.transports,
    ...requestedTransports,
    langfuse: resolvedLangfuseEnabled,
    langfuseConfig: {
      ...mergedLangfuseConfig,
      enabled: resolvedLangfuseEnabled,
    },
    ...(requestedTransports.agentTraceOtlpConfig
      ? {
          agentTraceOtlpConfig: {
            ...existing.transports.agentTraceOtlpConfig,
            ...requestedTransports.agentTraceOtlpConfig,
            headers: sanitizeOtlpHeaders(requestedTransports.agentTraceOtlpConfig.headers),
          },
        }
      : {}),
  }
  const nextRetention = {
    ...existing.retention,
    ...(params.retention || {}),
  }

  const configPatch: Partial<UnifiedLoggerConfig> = {
    ...(params.config || {}),
    enableConsole: nextTransports.console,
    enableStorage: nextTransports.indexedDB,
    enableRemote: nextTransports.remote,
    maxStorageEntries: nextRetention.maxEntries,
  }

  const persistedBefore = readTransportSettings()
  const withdrawing =
    hasWithdrawnOutboundDestination(existing.transports, nextTransports) ||
    hasWithdrawnOutboundDestination(persistedBefore, nextTransports)

  if (!withdrawing && params.persist !== false) {
    // Persist before activating newly-enabled outbound transports so a storage
    // quota failure never leaves an unsaved destination active in memory.
    const candidateConfig: UnifiedLoggerConfig = {
      ...existing.config,
      ...configPatch,
      redaction: {
        ...existing.config.redaction,
        ...(configPatch.redaction || {}),
      },
    }
    persistSettings(candidateConfig, nextTransports, nextRetention)
  }

  // The core keeps its own copy of four settings that the transport/retention
  // records also express, and `syncBuiltinTransports()` acts on one of them
  // (`enableConsole`) on *every* `ensureInitialized()` — which every registry
  // call runs. Leaving them unsynced meant turning "Console Output" off did
  // nothing durable: `applyTransportSettings` removed the console transport,
  // and the next `addTransport` for another sink put it straight back. Derive
  // all four from the records that own them so the two views cannot disagree.
  // (`logger-provider.tsx` already sent both halves for exactly this reason.)
  updateLoggerConfig(configPatch)

  const nextConfig = getLoggerConfig()
  applyTransportSettings(nextTransports, nextRetention, nextConfig)

  if (withdrawing && params.persist !== false) {
    try {
      persistSettings(nextConfig, nextTransports, nextRetention)
    } catch (error) {
      // Fail closed on disk (audit SC01): if writing the narrowed transport
      // record throws (e.g. QuotaExceededError), remove the stale transport
      // key so a subsequent bootstrap falls back to DEFAULT_TRANSPORT_SETTINGS
      // (all outbound telemetry sinks off) instead of resurrecting the
      // withdrawn destination. Also keep any newly-enabled destination in the
      // same failed save off in memory.
      if (typeof window !== "undefined") {
        try {
          localStorage.removeItem(LOGGING_TRANSPORTS_STORAGE_KEY)
        } catch {
          /* Best effort; in-memory teardown already stopped this window. */
        }
      }
      const safeTransports = failClosedOutboundTransports(existing.transports, nextTransports)
      applyTransportSettings(safeTransports, nextRetention, nextConfig)
      currentState = {
        config: nextConfig,
        transports: safeTransports,
        retention: nextRetention,
      }
      notifyLoggingStateListeners(currentState)
      throw error
    }
  }

  currentState = {
    config: nextConfig,
    transports: nextTransports,
    retention: nextRetention,
  }
  notifyLoggingStateListeners(currentState)

  return currentState
}

export function getLoggingBootstrapState(): LoggingBootstrapState {
  if (!currentState) {
    return bootstrapLogger()
  }
  return currentState
}

export function getIndexedDBTransport(): IndexedDBTransport | undefined {
  return getTransport<IndexedDBTransport>("indexeddb")
}

export function getObservabilitySpoolTransport(): ObservabilitySpoolTransport | undefined {
  return getTransport<ObservabilitySpoolTransport>("observability-spool")
}

export function listRegisteredTransports(): string[] {
  return getTransports().map((transport) => transport.name)
}
