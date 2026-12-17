/**
 * Tauri Log Bridge
 *
 * Bridges Rust backend logs to the frontend unified logging system.
 */

import { createLogRuntimeContext, loggers, type LogLevel } from "@cognia/logging"
import { isTauri } from "@/lib/tauri"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"
import { updateNativeLoggingReadiness } from "./native-logging-readiness"

export interface TauriLogEvent {
  level: string
  target: string
  message: string
  timestamp: string
  traceId?: string
  data?: Record<string, unknown>
}

function readString(raw: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = raw[key]
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim()
    }
  }
  return undefined
}

function readObject(
  raw: Record<string, unknown>,
  keys: string[]
): Record<string, unknown> | undefined {
  for (const key of keys) {
    const value = raw[key]
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>
    }
    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value) as unknown
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        // ignore
      }
    }
  }
  return undefined
}

function mapLogLevel(rustLevel: string): LogLevel {
  const level = rustLevel.toUpperCase()
  switch (level) {
    case "TRACE":
      return "trace"
    case "DEBUG":
      return "debug"
    case "INFO":
      return "info"
    case "WARN":
    case "WARNING":
      return "warn"
    case "ERROR":
      return "error"
    case "FATAL":
      return "fatal"
    default:
      return "info"
  }
}

function parseTarget(target: string): string {
  return target.replace(/^app_lib::/, "").replace(/::/g, ":")
}

/**
 * `tauri-plugin-log` v2 serializes `RecordPayload.level` via `serde_repr` as
 * numeric `1..=5` (`Trace=1, Debug=2, Info=3, Warn=4, Error=5`), NOT strings.
 */
const NUMERIC_TAURI_LOG_LEVELS: Record<number, string> = {
  1: "TRACE",
  2: "DEBUG",
  3: "INFO",
  4: "WARN",
  5: "ERROR",
}

function readLevel(raw: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = raw[key]
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim()
    }
    if (typeof value === "number" && Number.isInteger(value) && value in NUMERIC_TAURI_LOG_LEVELS) {
      return NUMERIC_TAURI_LOG_LEVELS[value]
    }
  }
  return undefined
}

/**
 * Extract structured `[YYYY-MM-DD][HH:MM:SS][target][LEVEL] message` (desktop)
 * or `[target] message` (mobile) written by `tauri-plugin-log`'s default
 * formatter when the wire payload carries no explicit `target` field.
 */
function parseFormattedTauriMessage(rawMessage: string): {
  timestamp?: string
  target?: string
  level?: string
  message: string
} | null {
  const desktop = rawMessage.match(
    /^\[(\d{4}-\d{2}-\d{2})\]\[(\d{2}:\d{2}:\d{2}(?:\.\d+)?)\]\[([^\]]+)\]\[(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\]\s*([\s\S]*)$/i
  )
  if (desktop) {
    return {
      timestamp: `${desktop[1]}T${desktop[2]}Z`,
      target: desktop[3].trim(),
      level: desktop[4].toUpperCase(),
      message: desktop[5] || rawMessage,
    }
  }
  const altDesktop = rawMessage.match(
    /^\[(\d{4}-\d{2}-\d{2})\]\[(\d{2}:\d{2}:\d{2}(?:\.\d+)?)\]\[(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\]\[([^\]]+)\]\s*([\s\S]*)$/i
  )
  if (altDesktop) {
    return {
      timestamp: `${altDesktop[1]}T${altDesktop[2]}Z`,
      level: altDesktop[3].toUpperCase(),
      target: altDesktop[4].trim(),
      message: altDesktop[5] || rawMessage,
    }
  }
  return null
}

function normalizeEvent(payload: unknown): TauriLogEvent | null {
  if (!payload || typeof payload !== "object") {
    return null
  }

  const raw = payload as Record<string, unknown>
  const explicitLevel = readLevel(raw, ["level", "lvl", "severity"])
  const explicitTarget = readString(raw, ["target", "module", "modulePath", "logger"])
  const rawMessage =
    readString(raw, ["message", "msg", "body"]) ||
    readString(raw, ["error", "reason"]) ||
    "[tauri log]"
  const parsed = !explicitTarget ? parseFormattedTauriMessage(rawMessage) : null

  const level = explicitLevel || parsed?.level || "INFO"
  const target = explicitTarget || parsed?.target || "tauri"
  const message = parsed?.message || rawMessage
  const timestamp =
    readString(raw, ["timestamp", "time", "ts", "createdAt"]) ||
    parsed?.timestamp ||
    new Date().toISOString()
  const traceId = readString(raw, [
    "traceId",
    "trace_id",
    "requestId",
    "request_id",
    "correlationId",
  ])
  const data = readObject(raw, ["data", "meta", "metadata", "context"])

  return {
    level,
    target,
    message,
    timestamp,
    traceId,
    data,
  }
}

function routeLog(event: TauriLogEvent): void {
  const logLevel = mapLogLevel(event.level)
  const moduleName = parseTarget(event.target)
  const logData: Record<string, unknown> = createLogRuntimeContext({
    ...(event.data || {}),
    // Keep native bridge attribution authoritative so a custom `log://log`
    // payload cannot spoof `origin` and defeat `NativeTransport`'s echo guard.
    runtime: "tauri",
    origin: "tauri",
    source: "tauri",
    target: event.target,
    tauriTimestamp: event.timestamp,
    tags: ["native", "tauri"],
    ...(event.traceId ? { traceId: event.traceId } : {}),
  })

  // Pass `traceId` via structured `logData` (promoted by CoreLogger) instead of
  // mutating and clearing global `logContext`, which would wipe an active
  // frontend turn's trace correlation.
  const logger = loggers.native.child(moduleName)
  switch (logLevel) {
    case "trace":
      logger.trace(event.message, logData)
      break
    case "debug":
      logger.debug(event.message, logData)
      break
    case "info":
      logger.info(event.message, logData)
      break
    case "warn":
      logger.warn(event.message, logData)
      break
    case "error":
      logger.error(event.message, undefined, logData)
      break
    case "fatal":
      logger.fatal(event.message, undefined, logData)
      break
  }
}

let isInitialized = false
let unlistenFn: (() => void | Promise<void>) | null = null
let initPromise: Promise<void> | null = null
let initGeneration = 0
let bridgeStatus: TauriLogBridgeStatus = {
  state: "inactive",
  updatedAt: new Date().toISOString(),
}

function setBridgeStatus(next: Partial<TauriLogBridgeStatus>): void {
  bridgeStatus = {
    ...bridgeStatus,
    ...next,
    updatedAt: new Date().toISOString(),
  }
}

export async function initTauriLogBridge(): Promise<void> {
  if (!isTauri()) {
    setBridgeStatus({
      state: "inactive",
      initializedAt: undefined,
      lastError: undefined,
    })
    return
  }
  if (isInitialized) return
  if (initPromise) return initPromise

  const generation = ++initGeneration
  const run = (async () => {
    try {
      const { listen } = await import("@tauri-apps/api/event")
      if (generation !== initGeneration) return

      const handle = await listen<unknown>("log://log", (event) => {
        if (generation !== initGeneration) return
        const parsed = normalizeEvent(event.payload)
        if (!parsed) {
          return
        }
        routeLog(parsed)
      })

      if (generation !== initGeneration) {
        safeUnlisten(handle)
        return
      }

      unlistenFn = handle
      isInitialized = true
      setBridgeStatus({
        state: "active",
        initializedAt: new Date().toISOString(),
        lastError: undefined,
      })
      updateNativeLoggingReadiness({
        runtime: "tauri",
        bridgeState: "active",
        bridgeLastError: null,
      })
      loggers.native.info(
        "Tauri log bridge initialized",
        createLogRuntimeContext({
          runtime: "tauri",
          origin: "frontend",
          tags: ["native", "tauri"],
        })
      )
    } catch (error) {
      if (generation !== initGeneration) return
      const message = error instanceof Error ? error.message : String(error)
      setBridgeStatus({
        state: "degraded",
        lastError: message,
      })
      updateNativeLoggingReadiness({
        runtime: "tauri",
        bridgeState: "degraded",
        bridgeLastError: message,
      })
      loggers.native.error(
        "Failed to initialize Tauri log bridge",
        error as Error,
        createLogRuntimeContext({
          runtime: "tauri",
          origin: "frontend",
          tags: ["native", "tauri"],
        })
      )
    }
  })().finally(() => {
    if (initPromise === run) {
      initPromise = null
    }
  })

  initPromise = run
  return run
}

export interface TauriLogBridgeStatus {
  state: "active" | "inactive" | "degraded"
  initializedAt?: string
  updatedAt: string
  lastError?: string
}

export async function cleanupTauriLogBridge(): Promise<void> {
  initGeneration += 1
  initPromise = null
  if (unlistenFn) {
    safeUnlisten(unlistenFn)
    unlistenFn = null
  }
  isInitialized = false
  setBridgeStatus({
    state: "inactive",
    initializedAt: undefined,
    lastError: undefined,
  })
  updateNativeLoggingReadiness({
    bridgeState: "inactive",
    bridgeLastError: null,
  })
}

export function isTauriLogBridgeActive(): boolean {
  return isInitialized
}

export function getTauriLogBridgeStatus(): TauriLogBridgeStatus {
  return bridgeStatus
}

export function forwardTauriLog(event: TauriLogEvent | Record<string, unknown>): void {
  const parsed = normalizeEvent(event)
  if (!parsed) {
    return
  }
  routeLog(parsed)
}
