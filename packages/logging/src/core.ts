/**
 * Core Logger
 * Unified logging implementation with dynamic runtime-state transport support.
 */

import type {
  Logger,
  LoggerRedactionConfig,
  LogLevel,
  LogStats,
  StructuredLogEntry,
  Transport,
  TransportHealthSnapshot,
  UnifiedLoggerConfig,
} from "./types"
import { DEFAULT_UNIFIED_CONFIG, LEVEL_PRIORITY } from "./types"

import { clearLevelRuleCache, resolveMinLevel } from "./level-rules"
import {
  logContext,
  generateSpanId,
  captureLogEgressSource,
  captureLogFailureSource,
  mergeLogEgressSources,
} from "./context"
import { logSampler } from "./sampling"
import { createConsoleTransport } from "./transports/console-transport"
import { redactStructuredLogEntry } from "./redaction"
import { createLogRuntimeContext, normalizeLogOrigin, normalizeLogRuntime } from "./runtime"
import { recordRecentErrorLog } from "./recent-errors"

interface LoggerRuntimeState {
  config: UnifiedLoggerConfig
  transports: Map<string, Transport>
  registeredModules: Set<string>
  statsByLevel: Map<LogLevel, number>
  statsByModule: Map<string, number>
  initialized: boolean
  isEmittingDiagnostic: boolean
  diagnosticCooldown: Map<string, number>
}

function createLevelStatsMap(): Map<LogLevel, number> {
  return new Map<LogLevel, number>([
    ["trace", 0],
    ["debug", 0],
    ["info", 0],
    ["warn", 0],
    ["error", 0],
    ["fatal", 0],
  ])
}

const runtimeState: LoggerRuntimeState = {
  config: cloneConfig(DEFAULT_UNIFIED_CONFIG),
  transports: new Map<string, Transport>(),
  registeredModules: new Set<string>(),
  statsByLevel: createLevelStatsMap(),
  statsByModule: new Map<string, number>(),
  initialized: false,
  isEmittingDiagnostic: false,
  diagnosticCooldown: new Map<string, number>(),
}

const LOGGER_DIAGNOSTIC_MODULE = "logger.internal"

/**
 * Generate unique log entry ID.
 */
function generateLogId(): string {
  return `log-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
}

/** Monotonic-ish millisecond clock for span timing. */
function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

/**
 * Parse one stack frame line across V8/Chromium (`at fn (file:line:col)` /
 * `at file:line:col`) and WebKit/Safari/WKWebView/Firefox (`fn@file:line:col`
 * / `@file:line:col`).
 */
function parseStackFrame(
  line: string
): { file: string; line: number; function?: string } | undefined {
  const trimmed = line.trim()
  if (!trimmed) return undefined

  // V8 / Node / Chromium: `at fn (file:line:col)`
  const v8Named = trimmed.match(/^at\s+(.+?)\s+\((.+?):(\d+):\d+\)$/)
  if (v8Named) {
    return {
      function: v8Named[1],
      file: v8Named[2],
      line: Number.parseInt(v8Named[3], 10),
    }
  }

  // V8 / Node / Chromium anonymous frame: `at file:line:col`
  const v8Anon = trimmed.match(/^at\s+(.+?):(\d+):\d+$/)
  if (v8Anon) {
    return {
      file: v8Anon[1],
      line: Number.parseInt(v8Anon[2], 10),
    }
  }

  // Safari / WKWebView / Firefox: `fn@file:line:col` or `@file:line:col`
  const webkit = trimmed.match(/^(.*?)@(.+?):(\d+):\d+$/)
  if (webkit) {
    const fn = webkit[1].trim()
    return {
      ...(fn ? { function: fn } : {}),
      file: webkit[2],
      line: Number.parseInt(webkit[3], 10),
    }
  }

  return undefined
}

const INTERNAL_LOGGER_FRAME_RE =
  /(?:getSourceLocation|CoreLogger\.(?:log|trace|debug|info|warn|error|fatal|span|spanAsync))/

/**
 * Get source location (dev only).
 */
function getSourceLocation(): { file?: string; line?: number; function?: string } | undefined {
  if (process.env.NODE_ENV !== "development") {
    return undefined
  }

  try {
    const err = new Error()
    const stack = err.stack?.split("\n")
    if (!stack || stack.length < 2) {
      return undefined
    }

    for (let i = 1; i < stack.length; i++) {
      const frame = parseStackFrame(stack[i])
      if (!frame) continue
      if (frame.function && INTERNAL_LOGGER_FRAME_RE.test(frame.function)) {
        continue
      }
      if (frame.file.replace(/\\/g, "/").includes("packages/logging/src/core")) {
        continue
      }
      return frame
    }
    return undefined
  } catch {
    return undefined
  }
}

function cloneConfig(config: UnifiedLoggerConfig): UnifiedLoggerConfig {
  return {
    ...config,
    perModuleLevels: { ...(config.perModuleLevels ?? {}) },
    redaction: {
      ...config.redaction,
      redactKeys: [...config.redaction.redactKeys],
      redactPatterns: [...config.redaction.redactPatterns],
    },
  }
}

type UnifiedLoggerConfigUpdate = Omit<Partial<UnifiedLoggerConfig>, "redaction"> & {
  redaction?: Partial<LoggerRedactionConfig>
}

function mergeConfig(
  current: UnifiedLoggerConfig,
  updates?: UnifiedLoggerConfigUpdate
): UnifiedLoggerConfig {
  if (!updates) {
    return cloneConfig(current)
  }

  return {
    ...current,
    ...updates,
    perModuleLevels: updates.perModuleLevels
      ? { ...updates.perModuleLevels }
      : { ...(current.perModuleLevels ?? {}) },
    redaction: updates.redaction
      ? {
          ...current.redaction,
          ...updates.redaction,
          redactKeys: updates.redaction.redactKeys
            ? [...updates.redaction.redactKeys]
            : [...current.redaction.redactKeys],
          redactPatterns: updates.redaction.redactPatterns
            ? [...updates.redaction.redactPatterns]
            : [...current.redaction.redactPatterns],
        }
      : {
          ...current.redaction,
          redactKeys: [...current.redaction.redactKeys],
          redactPatterns: [...current.redaction.redactPatterns],
        },
  }
}

function ensureInitialized(): void {
  if (runtimeState.initialized) {
    syncBuiltinTransports()
    return
  }
  runtimeState.initialized = true
  syncBuiltinTransports()
}

function syncBuiltinTransports(): void {
  if (runtimeState.config.enableConsole) {
    if (!runtimeState.transports.has("console")) {
      runtimeState.transports.set("console", createConsoleTransport())
    }
  } else {
    runtimeState.transports.delete("console")
  }
}

function safeReadProperty(obj: object, key: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: (obj as Record<string, unknown>)[key] }
  } catch {
    return { ok: false }
  }
}

function readErrorExtras(error: Error): {
  code?: unknown
  cause?: unknown
  extras: Array<[string, unknown]>
} {
  const codeRead = safeReadProperty(error, "code")
  const causeRead = safeReadProperty(error, "cause")
  const extras: Array<[string, unknown]> = []
  let keys: string[] = []
  try {
    keys = Object.keys(error)
  } catch {
    keys = []
  }
  for (const key of keys) {
    if (
      key === "name" ||
      key === "message" ||
      key === "stack" ||
      key === "code" ||
      key === "cause"
    ) {
      continue
    }
    const read = safeReadProperty(error, key)
    if (read.ok) {
      extras.push([key, read.value])
    }
  }
  return {
    code: codeRead.ok ? codeRead.value : undefined,
    cause: causeRead.ok ? causeRead.value : undefined,
    extras,
  }
}

function normalizeUnknown(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (value === null || value === undefined) {
    return value
  }

  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return value
  }

  if (value instanceof Date) {
    return value.toISOString()
  }

  if (value instanceof Error) {
    if (seen.has(value)) {
      return "[Circular]"
    }
    seen.add(value)
    try {
      const errObj: Record<string, unknown> = {
        name: value.name,
        message: value.message,
        stack: value.stack,
      }
      const { code: maybeCode, cause: maybeCause, extras } = readErrorExtras(value)
      if (maybeCode !== undefined && depth < 10) {
        errObj.code = normalizeUnknown(maybeCode, depth + 1, seen)
      }
      if (maybeCause !== undefined && depth < 10) {
        errObj.cause = normalizeUnknown(maybeCause, depth + 1, seen)
      }
      // Preserve enumerable domain properties on Error subclasses (e.g. `reason`,
      // `status`, `retryable`, `digest`) so typed errors do not lose context.
      if (depth < 10) {
        for (const [key, extra] of extras) {
          if (!(key in errObj)) {
            errObj[key] = normalizeUnknown(extra, depth + 1, seen)
          }
        }
      }
      return errObj
    } finally {
      seen.delete(value)
    }
  }

  if (depth >= 10) {
    return "[MaxDepthReached]"
  }

  if (typeof value === "object") {
    if (seen.has(value)) {
      return "[Circular]"
    }
    seen.add(value)
    try {
      if (Array.isArray(value)) {
        return value.map((item) => normalizeUnknown(item, depth + 1, seen))
      }

      const out: Record<string, unknown> = {}
      for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        out[key] = normalizeUnknown(nested, depth + 1, seen)
      }
      return out
    } finally {
      seen.delete(value)
    }
  }

  return String(value)
}

function normalizeEntry(entry: StructuredLogEntry): StructuredLogEntry {
  return {
    ...entry,
    message: String(entry.message ?? ""),
    data:
      entry.data === undefined
        ? undefined
        : (normalizeUnknown(entry.data) as Record<string, unknown>),
  }
}

function extractStringField(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key]
  if (typeof value !== "string" || value.trim().length === 0) {
    delete data[key]
    return undefined
  }

  delete data[key]
  return value.trim()
}

function extractNumberField(data: Record<string, unknown>, key: string): number | undefined {
  const value = data[key]
  delete data[key]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function extractTagsField(data: Record<string, unknown>): string[] | undefined {
  const value = data.tags
  if (!Array.isArray(value)) {
    delete data.tags
    return undefined
  }

  delete data.tags
  const tags = value.filter(
    (tag): tag is string => typeof tag === "string" && tag.trim().length > 0
  )
  if (tags.length === 0) {
    return undefined
  }

  return Array.from(new Set(tags.map((tag) => tag.trim())))
}

function extractStructuredMetadata(data?: Record<string, unknown>): {
  data?: Record<string, unknown>
  traceId?: string
  sessionId?: string
  requestId?: string
  executionId?: string
  workflowId?: string
  stepId?: string
  eventId?: string
  code?: string
  runtime?: StructuredLogEntry["runtime"]
  origin?: StructuredLogEntry["origin"]
  tags?: string[]
  phase?: string
  attempt?: number
  durationMs?: number
} {
  if (!data) {
    return {}
  }

  const remaining = { ...data }
  const runtime = normalizeLogRuntime(extractStringField(remaining, "runtime"))
  const origin = normalizeLogOrigin(extractStringField(remaining, "origin"))
  const tags = extractTagsField(remaining)
  const traceId = extractStringField(remaining, "traceId")
  const sessionId = extractStringField(remaining, "sessionId")
  const requestId = extractStringField(remaining, "requestId")
  const executionId = extractStringField(remaining, "executionId")
  const workflowId = extractStringField(remaining, "workflowId")
  const stepId = extractStringField(remaining, "stepId")
  const eventId = extractStringField(remaining, "eventId")
  const code = extractStringField(remaining, "code")
  const phase = extractStringField(remaining, "phase")
  const attempt = extractNumberField(remaining, "attempt")
  const durationMs = extractNumberField(remaining, "durationMs")

  return {
    phase,
    attempt,
    durationMs,
    traceId,
    sessionId,
    requestId,
    executionId,
    workflowId,
    stepId,
    eventId,
    code,
    runtime,
    origin,
    tags,
    data: Object.keys(remaining).length > 0 ? remaining : undefined,
  }
}

function reportTransportFailure(
  transportName: string,
  entry: StructuredLogEntry,
  error: unknown
): void {
  emitLoggerDiagnostic({
    code: "logger.transport.failed",
    message: `Transport ${transportName} failed to handle log entry.`,
    level: "error",
    data: {
      transport: transportName,
      error: error instanceof Error ? error.message : String(error),
      failedLogModule: entry.module,
      failedLogLevel: entry.level,
    },
    skipTransports: [transportName],
  })
}

function dispatchEntry(
  entry: StructuredLogEntry,
  options?: { skipTransports?: ReadonlySet<string> }
): void {
  recordRecentErrorLog(entry)
  incrementRuntimeStats(entry)
  const transports = [...runtimeState.transports.values()]
  for (const transport of transports) {
    if (options?.skipTransports?.has(transport.name)) {
      continue
    }
    try {
      const result = transport.log(entry)
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        void (result as Promise<void>).catch((error) => {
          reportTransportFailure(transport.name, entry, error)
        })
      }
    } catch (error) {
      reportTransportFailure(transport.name, entry, error)
    }
  }
}

function registerModule(module: string): void {
  runtimeState.registeredModules.add(module)
}

function resetRuntimeStats(): void {
  runtimeState.statsByLevel = createLevelStatsMap()
  runtimeState.statsByModule.clear()
}

function incrementRuntimeStats(entry: StructuredLogEntry): void {
  runtimeState.statsByLevel.set(entry.level, (runtimeState.statsByLevel.get(entry.level) || 0) + 1)
  runtimeState.statsByModule.set(
    entry.module,
    (runtimeState.statsByModule.get(entry.module) || 0) + 1
  )
}

function resolveTransportHealth(name: string, transport: Transport): TransportHealthSnapshot {
  const now = new Date().toISOString()
  const reported = transport.getHealth?.()
  if (reported) {
    return {
      ...reported,
      transport: reported.transport || name,
      updatedAt: reported.updatedAt || now,
    }
  }

  const queueDepth = transport.getPendingCount?.() ?? 0
  return {
    transport: name,
    status: queueDepth > 0 ? "degraded" : "healthy",
    queueDepth,
    retryCount: 0,
    droppedEntries: 0,
    updatedAt: now,
  }
}

function trimDiagnosticCooldown(nowMs: number): void {
  if (runtimeState.diagnosticCooldown.size <= 200) {
    return
  }

  for (const [key, ts] of runtimeState.diagnosticCooldown.entries()) {
    if (nowMs - ts > 5 * 60_000) {
      runtimeState.diagnosticCooldown.delete(key)
    }
  }
}

/**
 * Core logger implementation.
 * Reads config/transports dynamically from global runtime state.
 */
class CoreLogger implements Logger {
  private readonly module: string
  private readonly additionalContext: Record<string, unknown>
  private readonly operationContext: {
    traceId?: string
    spanId?: string
    parentSpanId?: string
  }
  private currentTraceId?: string

  constructor(
    module: string,
    additionalContext?: Record<string, unknown>,
    operationContext?: { traceId?: string; spanId?: string; parentSpanId?: string }
  ) {
    this.module = module
    this.additionalContext = additionalContext ? { ...additionalContext } : {}
    this.operationContext = operationContext ? { ...operationContext } : {}
    registerModule(module)
  }

  child(subModule: string): Logger {
    return new CoreLogger(
      `${this.module}:${subModule}`,
      this.additionalContext,
      this.operationContext
    )
  }

  span<T>(name: string, fn: (logger: Logger) => T): T {
    const start = nowMs()
    return logContext.withSpan((spanId) => {
      const scoped = new CoreLogger(this.module, this.additionalContext, {
        traceId: this.operationContext.traceId ?? this.currentTraceId ?? logContext.traceId,
        spanId,
        parentSpanId: this.operationContext.spanId,
      })
      let failed = false
      try {
        return fn(scoped)
      } catch (error) {
        failed = true
        throw error
      } finally {
        scoped.debug(name, {
          phase: "end",
          durationMs: nowMs() - start,
          ...(failed ? { failed: true } : {}),
        })
      }
    })
  }

  async spanAsync<T>(name: string, fn: (logger: Logger) => Promise<T>): Promise<T> {
    const start = nowMs()
    // The span lives only on the scoped logger. Pushing it onto the shared
    // ambient stack would leak it into any concurrent work across the await.
    const scoped = new CoreLogger(this.module, this.additionalContext, {
      traceId: this.operationContext.traceId ?? this.currentTraceId ?? logContext.traceId,
      spanId: generateSpanId(),
      parentSpanId: this.operationContext.spanId,
    })
    let failed = false
    try {
      return await fn(scoped)
    } catch (error) {
      failed = true
      throw error
    } finally {
      scoped.debug(name, {
        phase: "end",
        durationMs: nowMs() - start,
        ...(failed ? { failed: true } : {}),
      })
    }
  }

  withContext(context: Record<string, unknown>): Logger {
    return new CoreLogger(
      this.module,
      {
        ...this.additionalContext,
        ...context,
      },
      this.operationContext
    )
  }

  setTraceId(traceId: string): void {
    this.currentTraceId = traceId
  }

  private log(
    level: LogLevel,
    message: string,
    data?: Record<string, unknown>,
    error?: Error
  ): void {
    ensureInitialized()
    const config = runtimeState.config

    const effectiveMinLevel = resolveMinLevel(
      this.module,
      config.perModuleLevels ?? {},
      config.minLevel
    )
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[effectiveMinLevel]) {
      return
    }

    if (!logSampler.shouldLog(this.module, level)) {
      return
    }

    const globalContext = logContext.context
    const mergedData = {
      ...globalContext,
      ...this.additionalContext,
      ...(data || {}),
    }
    const structuredMetadata = extractStructuredMetadata(mergedData)

    const entry: StructuredLogEntry = {
      id: generateLogId(),
      timestamp: new Date().toISOString(),
      level,
      message,
      module: this.module,
      traceId:
        structuredMetadata.traceId ||
        this.operationContext.traceId ||
        this.currentTraceId ||
        logContext.traceId,
      requestId: structuredMetadata.requestId,
      executionId: structuredMetadata.executionId,
      workflowId: structuredMetadata.workflowId,
      stepId: structuredMetadata.stepId,
      eventId: structuredMetadata.eventId,
      code: structuredMetadata.code,
      runtime: structuredMetadata.runtime,
      origin: structuredMetadata.origin,
      sessionId: structuredMetadata.sessionId || logContext.sessionId,
      spanId: this.operationContext.spanId ?? logContext.spanId,
      parentSpanId:
        this.operationContext.spanId !== undefined
          ? this.operationContext.parentSpanId
          : logContext.parentSpanId,
      phase: structuredMetadata.phase,
      attempt: structuredMetadata.attempt,
      durationMs: structuredMetadata.durationMs,
      tags: structuredMetadata.tags,
      data: structuredMetadata.data,
    }

    if (config.includeStackTrace && error) {
      entry.stack = error.stack
    }

    if (config.includeSource) {
      entry.source = getSourceLocation()
    }

    // normalize -> redact -> dispatch
    const normalized = normalizeEntry(entry)
    const redacted = redactStructuredLogEntry(normalized, config.redaction)
    const producer = mergeLogEgressSources(captureLogEgressSource(), captureLogFailureSource(error))
    if (producer) redacted.hostEgressSource = producer
    dispatchEntry(redacted)
  }

  trace(message: string, data?: Record<string, unknown>): void {
    this.log("trace", message, data)
  }

  debug(message: string, data?: Record<string, unknown>): void {
    this.log("debug", message, data)
  }

  info(message: string, data?: Record<string, unknown>): void {
    this.log("info", message, data)
  }

  warn(message: string, data?: Record<string, unknown>): void {
    this.log("warn", message, data)
  }

  private extractErrorFields(error: Error): Record<string, unknown> {
    const fields: Record<string, unknown> = {
      errorName: error.name,
      errorMessage: error.message,
    }
    const { code: maybeCode, cause: maybeCause, extras } = readErrorExtras(error)
    if (maybeCode !== undefined) {
      fields.errorCode = maybeCode
    }
    if (maybeCause !== undefined) {
      fields.errorCause = maybeCause
    }
    for (const [key, extra] of extras) {
      if (!(key in fields)) {
        fields[key] = extra
      }
    }
    return fields
  }

  private normalizeErrorArgs(
    error?: Error | unknown,
    data?: Record<string, unknown>
  ): { err?: Error; errorData?: Record<string, unknown> } {
    if (error instanceof Error) {
      return {
        err: error,
        errorData: {
          ...this.extractErrorFields(error),
          ...data,
        },
      }
    }

    // Many call sites (and 2-arg adapters such as `AgentLogger`) invoke
    // `logger.error("msg", { sessionId, error })` passing a plain context
    // object as the 2nd argument. Wrapping that object under `{ error: ... }`
    // buried structured metadata (`sessionId`, `traceId`, `code`), broke
    // promotion, and dropped nested `Error` stacks. Promote the plain object
    // to top-level `data` and extract any embedded `Error` at `error`/`err`.
    const proto =
      error !== null && typeof error === "object" ? Object.getPrototypeOf(error) : undefined
    if (
      data === undefined &&
      error !== null &&
      typeof error === "object" &&
      !Array.isArray(error) &&
      !(error instanceof Date) &&
      (proto === Object.prototype || proto === null)
    ) {
      const record = { ...(error as Record<string, unknown>) }
      let extracted: Error | undefined
      if (record.error instanceof Error) {
        extracted = record.error
        delete record.error
      } else if (record.err instanceof Error) {
        extracted = record.err
        delete record.err
      }
      if (extracted) {
        return {
          err: extracted,
          errorData: {
            ...this.extractErrorFields(extracted),
            ...record,
          },
        }
      }
      return { errorData: record }
    }

    if (error !== undefined) {
      return {
        errorData: {
          error,
          ...data,
        },
      }
    }

    return { errorData: data }
  }

  error(message: string, error?: Error | unknown, data?: Record<string, unknown>): void {
    const { err, errorData } = this.normalizeErrorArgs(error, data)
    this.log("error", message, errorData, err)
  }

  fatal(message: string, error?: Error | unknown, data?: Record<string, unknown>): void {
    const { err, errorData } = this.normalizeErrorArgs(error, data)
    this.log("fatal", message, errorData, err)
  }
}

/**
 * Initialize the logging system.
 */
export function initLogger(config?: Partial<UnifiedLoggerConfig>, transports?: Transport[]): void {
  runtimeState.config = mergeConfig(cloneConfig(DEFAULT_UNIFIED_CONFIG), config)
  runtimeState.isEmittingDiagnostic = false
  runtimeState.diagnosticCooldown.clear()
  resetRuntimeStats()

  if (transports) {
    runtimeState.transports = new Map(transports.map((transport) => [transport.name, transport]))
  }

  runtimeState.initialized = true
  syncBuiltinTransports()
}

/**
 * Add a transport to the global logger.
 */
export function addTransport(transport: Transport): void {
  ensureInitialized()
  if (runtimeState.transports.has(transport.name)) {
    return
  }
  runtimeState.transports.set(transport.name, transport)
}

/**
 * Remove a transport from the global logger.
 */
export function removeTransport(name: string): void {
  ensureInitialized()
  const transport = runtimeState.transports.get(name)
  if (transport?.close) {
    void transport.close()
  }
  runtimeState.transports.delete(name)
}

/**
 * Get a registered transport by name.
 */
export function getTransport<T extends Transport = Transport>(name: string): T | undefined {
  ensureInitialized()
  return runtimeState.transports.get(name) as T | undefined
}

/**
 * Get all registered transports.
 */
export function getTransports(): Transport[] {
  ensureInitialized()
  return [...runtimeState.transports.values()]
}

/**
 * Get health snapshot for a specific transport.
 */
export function getTransportHealth(name: string): TransportHealthSnapshot | undefined {
  ensureInitialized()
  const transport = runtimeState.transports.get(name)
  if (!transport) {
    return undefined
  }
  return resolveTransportHealth(name, transport)
}

/**
 * Get health snapshots for all registered transports.
 */
export function getTransportHealthSnapshot(): Record<string, TransportHealthSnapshot> {
  ensureInitialized()
  const snapshot: Record<string, TransportHealthSnapshot> = {}
  for (const [name, transport] of runtimeState.transports.entries()) {
    snapshot[name] = resolveTransportHealth(name, transport)
  }
  return snapshot
}

/**
 * Update global configuration.
 * Changes are immediately applied to all existing logger instances.
 */
export function updateLoggerConfig(config: UnifiedLoggerConfigUpdate): void {
  ensureInitialized()
  runtimeState.config = mergeConfig(runtimeState.config, config)
  clearLevelRuleCache()
  syncBuiltinTransports()
}

/**
 * Get current configuration.
 */
export function getLoggerConfig(): UnifiedLoggerConfig {
  ensureInitialized()
  return cloneConfig(runtimeState.config)
}

/**
 * Get all registered logger modules for the current runtime.
 */
export function getRegisteredModules(): string[] {
  return [...runtimeState.registeredModules].sort()
}

/**
 * Get runtime logger statistics since the last initialization/reset.
 */
export function getLoggerStats(): LogStats {
  ensureInitialized()

  const byLevel = Object.fromEntries(runtimeState.statsByLevel.entries()) as Record<
    LogLevel,
    number
  >
  const byModule = Object.fromEntries(runtimeState.statsByModule.entries())
  const total = Object.values(byLevel).reduce((sum, count) => sum + count, 0)

  return {
    total,
    byLevel,
    byModule,
  }
}

/**
 * Emit guarded diagnostics for logger subsystem health.
 * Diagnostics are rate-limited and can skip specific transports to avoid recursion loops.
 */
export function emitLoggerDiagnostic(params: {
  code: string
  message: string
  level?: LogLevel
  data?: Record<string, unknown>
  sourceTransport?: string
  skipTransports?: string[]
}): void {
  ensureInitialized()

  if (runtimeState.isEmittingDiagnostic) {
    return
  }

  const level = params.level ?? "warn"
  const nowMs = Date.now()
  const cooldownKey = `${level}:${params.code}`
  const minIntervalMs = Math.max(250, runtimeState.config.diagnosticRateLimitMs || 1000)
  const lastEmit = runtimeState.diagnosticCooldown.get(cooldownKey)
  if (typeof lastEmit === "number" && nowMs - lastEmit < minIntervalMs) {
    return
  }

  runtimeState.diagnosticCooldown.set(cooldownKey, nowMs)
  trimDiagnosticCooldown(nowMs)

  const diagnosticMetadata = extractStructuredMetadata(
    createLogRuntimeContext({
      runtime: "internal",
      origin: "diagnostic",
      tags: ["logger", "diagnostic"],
      ...(params.data || {}),
      ...(params.sourceTransport ? { sourceTransport: params.sourceTransport } : {}),
    })
  )

  const entry: StructuredLogEntry = {
    id: generateLogId(),
    timestamp: new Date(nowMs).toISOString(),
    level,
    message: params.message,
    module: LOGGER_DIAGNOSTIC_MODULE,
    code: params.code,
    sessionId: logContext.sessionId,
    runtime: diagnosticMetadata.runtime,
    origin: diagnosticMetadata.origin,
    tags: diagnosticMetadata.tags,
    data: diagnosticMetadata.data,
  }

  const normalized = normalizeEntry(entry)
  const redacted = redactStructuredLogEntry(normalized, runtimeState.config.redaction)
  const skipTransports = new Set<string>(params.skipTransports || [])
  if (params.sourceTransport && !skipTransports.has(params.sourceTransport)) {
    skipTransports.add(params.sourceTransport)
  }

  runtimeState.isEmittingDiagnostic = true
  try {
    dispatchEntry(redacted, { skipTransports })
  } finally {
    runtimeState.isEmittingDiagnostic = false
  }
}

/**
 * Create a logger for a specific module.
 */
export function createLogger(module: string): Logger {
  ensureInitialized()
  return new CoreLogger(module)
}

/**
 * Flush all transports.
 */
export async function flushLogs(): Promise<void> {
  ensureInitialized()
  await Promise.all(
    [...runtimeState.transports.values()]
      .filter((transport) => transport.flush)
      .map((transport) => transport.flush!())
  )
}

/**
 * Shutdown logging system.
 */
export async function shutdownLogger(): Promise<void> {
  if (!runtimeState.initialized) {
    return
  }

  await flushLogs()
  await Promise.all(
    [...runtimeState.transports.values()]
      .filter((transport) => transport.close)
      .map((transport) => transport.close!())
  )

  runtimeState.transports.clear()
  runtimeState.registeredModules.clear()
  resetRuntimeStats()
  runtimeState.config = cloneConfig(DEFAULT_UNIFIED_CONFIG)
  runtimeState.isEmittingDiagnostic = false
  runtimeState.diagnosticCooldown.clear()
  runtimeState.initialized = false
}
