import {
  DEFAULT_UNIFIED_CONFIG,
  LEVEL_PRIORITY,
  type LogLevel,
  type LoggerRedactionConfig,
  type StructuredLogEntry,
  type CrashDiagnosticsSnapshot,
  type CrashLogItem,
  type CrashLogExportFilters,
  type CrashLogExportBundle,
  type CrashLogSource,
  type CrashLogSummary,
  type CrashDiagnosticsSummaryCode,
} from "@/types/logging"
import { downloadFile } from "@/lib/files/download"
import { redactLogText, redactLogValue, redactStructuredLogEntry } from "@cognia/logging/redaction"
import {
  CRASH_LOG_KEY_HINTS,
  CRASH_LOG_TEXT_REDACTION_PATTERNS,
} from "@cognia/logging/redaction-patterns"

export type {
  WindowDiagnosticsSnapshot,
  LocalRuntimeDiagnostics,
  CrashLogSource,
  CrashLogLevelFilter,
  CrashLogSourceFilter,
  CrashDiagnosticsSnapshot,
  CrashLogItem,
  CrashLogExportFilters,
  CrashLogExportBundle,
  CrashLogSummary,
  CrashDiagnosticsSummaryCode,
} from "@/types/logging"

const SOURCE_ORDER: CrashLogSource[] = ["recent", "persisted", "diagnostic"]

/**
 * Shared redaction config for crash-log export bundles. Reuses `@cognia/logging`'s
 * compiled-pattern cache, word-boundary key matcher, and cycle/depth guards
 * instead of maintaining a parallel regex/walker implementation.
 */
const CRASH_LOG_REDACTION_CONFIG: LoggerRedactionConfig = {
  enabled: true,
  replacement: DEFAULT_UNIFIED_CONFIG.redaction.replacement,
  redactKeys: [...CRASH_LOG_KEY_HINTS],
  redactPatterns: [...CRASH_LOG_TEXT_REDACTION_PATTERNS],
  maxDepth: 16,
}

function mergeSources(current: CrashLogSource[], incoming: CrashLogSource): CrashLogSource[] {
  if (current.includes(incoming)) {
    return current
  }

  return [...current, incoming].sort(
    (left, right) => SOURCE_ORDER.indexOf(left) - SOURCE_ORDER.indexOf(right)
  )
}

function summarizeLog(log: StructuredLogEntry): string {
  if (log.stack) {
    return log.stack.split("\n")[0] || log.message
  }
  if (typeof log.data?.errorMessage === "string" && log.data.errorMessage.trim().length > 0) {
    return log.data.errorMessage.trim()
  }
  return log.message
}

/**
 * Whether a row's summary says anything its title does not.
 *
 * A logged error's summary is its stack's first line, which for a plain
 * `Error` is `Error: <the message>` — the title again behind a prefix that
 * carries nothing. Rows printed both, so every entry in the Errors channel
 * read its message twice. A specific type (`TypeError: …`, `AbortError: …`)
 * does add something and still shows; so does any summary that differs.
 */
export function summaryAddsToTitle(title: string, summary: string | null | undefined): boolean {
  const body = summary?.trim()
  if (!body) return false
  const head = title.trim()
  if (body === head) return false
  return body.replace(/^Error:\s*/, "") !== head
}

function toTimestampValue(timestamp: string): number {
  const parsed = Date.parse(timestamp)
  return Number.isNaN(parsed) ? 0 : parsed
}

/** The id of the synthetic item a degraded diagnostic snapshot adds. */
export const DIAGNOSTIC_SNAPSHOT_ITEM_ID = "crash:diagnostic-snapshot"

/**
 * Why the snapshot is worth a row, as a code plus whatever raw detail came
 * with it. The component translates the code; this module writes no prose.
 */
export function deriveDiagnosticsSummary(diagnostics: CrashDiagnosticsSnapshot): {
  summaryCode: CrashDiagnosticsSummaryCode
  detail: string | null
} {
  if (diagnostics.diagnosticsError) {
    return { summaryCode: "diagnostics_error", detail: diagnostics.diagnosticsError }
  }
  if (diagnostics.localRuntimeDiagnostics?.status === "error") {
    return {
      summaryCode: "runtime_error",
      detail: diagnostics.localRuntimeDiagnostics.lastError || null,
    }
  }
  if (diagnostics.nativeLogging?.status === "degraded") {
    return {
      summaryCode: "native_degraded",
      detail: diagnostics.nativeLogging.fallbackReason?.message || null,
    }
  }
  if (diagnostics.nativeLogging?.status === "inactive") {
    return { summaryCode: "native_inactive", detail: null }
  }
  return { summaryCode: "snapshot", detail: null }
}

export function isCrashRelevantLogEntry(log: StructuredLogEntry): boolean {
  if (log.level === "error" || log.level === "fatal") {
    return true
  }

  return (
    log.level === "warn" &&
    (log.origin === "diagnostic" ||
      log.module === "logger.internal" ||
      typeof log.data?.sourceTransport === "string")
  )
}

function deriveDiagnosticsLevel(diagnostics: CrashDiagnosticsSnapshot): LogLevel {
  if (diagnostics.diagnosticsError || diagnostics.localRuntimeDiagnostics?.status === "error") {
    return "error"
  }
  if (diagnostics.nativeLogging?.status === "degraded") {
    return "warn"
  }
  return "info"
}

function shouldAddDiagnosticsItem(
  diagnostics: CrashDiagnosticsSnapshot | null
): diagnostics is CrashDiagnosticsSnapshot {
  if (!diagnostics) {
    return false
  }

  return Boolean(
    diagnostics.diagnosticsError ||
    diagnostics.nativeLogging?.status === "degraded" ||
    diagnostics.localRuntimeDiagnostics?.status === "error"
  )
}

function sanitizeText(value: string): string {
  return redactLogText(value, CRASH_LOG_REDACTION_CONFIG)
}

function sanitizeValue(value: unknown): unknown {
  return redactLogValue(value, CRASH_LOG_REDACTION_CONFIG)
}

function sanitizeLogEntry(logEntry: StructuredLogEntry): StructuredLogEntry {
  return redactStructuredLogEntry(logEntry, CRASH_LOG_REDACTION_CONFIG)
}

function sanitizeCrashLogItem(item: CrashLogItem): CrashLogItem {
  return {
    ...item,
    title: sanitizeText(item.title),
    summary: sanitizeText(item.summary),
    snapshot: item.snapshot
      ? {
          ...item.snapshot,
          detail: item.snapshot.detail ? sanitizeText(item.snapshot.detail) : null,
        }
      : item.snapshot,
    logEntry: item.logEntry ? sanitizeLogEntry(item.logEntry) : item.logEntry,
    diagnostics: item.diagnostics
      ? (sanitizeValue(item.diagnostics) as CrashDiagnosticsSnapshot)
      : item.diagnostics,
  }
}

export function buildCrashLogItems(params: {
  recentErrors: StructuredLogEntry[]
  persistedLogs: StructuredLogEntry[]
  diagnostics: CrashDiagnosticsSnapshot | null
}): CrashLogItem[] {
  const merged = new Map<string, CrashLogItem>()

  const upsert = (log: StructuredLogEntry, source: CrashLogSource) => {
    const current = merged.get(log.id)
    const next: CrashLogItem = current
      ? {
          ...current,
          sources: mergeSources(current.sources, source),
          diagnostics: current.diagnostics ?? params.diagnostics ?? undefined,
        }
      : {
          id: log.id,
          title: log.message,
          summary: summarizeLog(log),
          timestamp: log.timestamp,
          level: log.level,
          module: log.module,
          sources: [source],
          traceId: log.traceId,
          logEntry: log,
          diagnostics: params.diagnostics ?? undefined,
        }

    merged.set(log.id, next)
  }

  for (const log of params.recentErrors) {
    upsert(log, "recent")
  }

  for (const log of params.persistedLogs) {
    if (isCrashRelevantLogEntry(log)) {
      upsert(log, "persisted")
    }
  }

  const items = [...merged.values()]

  if (shouldAddDiagnosticsItem(params.diagnostics)) {
    const snapshot = deriveDiagnosticsSummary(params.diagnostics)
    items.push({
      id: DIAGNOSTIC_SNAPSHOT_ITEM_ID,
      title: "",
      summary: snapshot.detail ?? "",
      snapshot,
      timestamp: params.diagnostics.capturedAt,
      level: deriveDiagnosticsLevel(params.diagnostics),
      module: "native",
      sources: ["diagnostic"],
      diagnostics: params.diagnostics,
    })
  }

  return items.sort((left, right) => {
    const byTimestamp = toTimestampValue(right.timestamp) - toTimestampValue(left.timestamp)
    if (byTimestamp !== 0) {
      return byTimestamp
    }

    return LEVEL_PRIORITY[right.level] - LEVEL_PRIORITY[left.level]
  })
}

export function summarizeCrashLogItems(
  items: CrashLogItem[],
  diagnostics: CrashDiagnosticsSnapshot | null
): CrashLogSummary {
  const byLevel: CrashLogSummary["byLevel"] = {
    trace: 0,
    debug: 0,
    info: 0,
    warn: 0,
    error: 0,
    fatal: 0,
  }
  const bySource: CrashLogSummary["bySource"] = {
    recent: 0,
    persisted: 0,
    diagnostic: 0,
  }

  for (const item of items) {
    byLevel[item.level] += 1
    for (const source of item.sources) {
      bySource[source] += 1
    }
  }

  return {
    total: items.length,
    byLevel,
    bySource,
    nativeLoggingStatus: diagnostics?.nativeLogging?.status ?? "unavailable",
  }
}

export function buildCrashLogExportBundle(params: {
  items: CrashLogItem[]
  diagnostics: CrashDiagnosticsSnapshot | null
  exportedAt: string
  filters: CrashLogExportFilters
}): CrashLogExportBundle {
  return {
    exportedAt: params.exportedAt,
    filters: {
      ...params.filters,
      search: params.filters.search ? sanitizeText(params.filters.search) : params.filters.search,
    },
    diagnostics: params.diagnostics
      ? (sanitizeValue(params.diagnostics) as CrashDiagnosticsSnapshot)
      : null,
    items: params.items.map((item) => sanitizeCrashLogItem(item)),
  }
}

export type CrashLogExportFormat = "bundle" | "json" | "text"

export interface SerializedCrashLogExport {
  filename: string
  content: string
  mimeType: string
}

/**
 * Pure serializer shared by `useCrashLogs.exportBundle` and
 * `exportCrashLogBundleNow`. Single source of truth for filename / mime / payload
 * per format so the on-page "Export crash log" CTA produces byte-identical files
 * to the Logs page export.
 */
export function serializeCrashLogBundle(
  bundle: CrashLogExportBundle,
  format: CrashLogExportFormat = "bundle"
): SerializedCrashLogExport {
  const datePart = new Date().toISOString().slice(0, 10)

  if (format === "json") {
    return {
      filename: `cognia-crash-logs-${datePart}.json`,
      content: JSON.stringify(
        bundle.items.map((item) => item.logEntry ?? item),
        null,
        2
      ),
      mimeType: "application/json",
    }
  }

  if (format === "text") {
    return {
      filename: `cognia-crash-logs-${datePart}.txt`,
      content: bundle.items
        .map(
          (item) =>
            // A snapshot has no message of its own: its code (and detail) is
            // what a reader of the export needs.
            `${item.timestamp} [${item.level.toUpperCase()}] ${item.module} ${
              item.snapshot
                ? `[snapshot:${item.snapshot.summaryCode}]${item.snapshot.detail ? ` ${item.snapshot.detail}` : ""}`
                : item.title
            }`
        )
        .join("\n"),
      mimeType: "text/plain",
    }
  }

  return {
    filename: `cognia-crash-bundle-${datePart}.json`,
    content: JSON.stringify(bundle, null, 2),
    mimeType: "application/json",
  }
}

export interface ExportCrashLogBundleNowOptions {
  /**
   * Error that triggered the export (typically the `error` prop of an
   * App-Router `error.tsx` / `global-error.tsx` boundary). When provided it is
   * recorded into the in-memory recent-errors stream first so the assembled
   * bundle includes this crash even if the renderer never ran the regular
   * logger transport path.
   */
  triggerError?: Error & { digest?: string }
  /** Logger module recorded against the synthetic trigger entry. Default "app". */
  subsystem?: string
  format?: CrashLogExportFormat
  /** Override the auto-generated filename (extension preserved by caller). */
  filename?: string
}

/**
 * One-shot crash-log export for use inside route-level error boundaries.
 *
 * Mirrors `useCrashLogs.exportBundle` but without React state / subscriptions:
 * gathers recent errors, persisted logs (via IndexedDB transport), and native
 * diagnostics in a single async pass, then triggers a browser download via
 * `lib/files/download.ts::downloadFile`. Browser-only.
 */
export async function exportCrashLogBundleNow(
  opts: ExportCrashLogBundleNowOptions = {}
): Promise<void> {
  // Keep the import sites inside the browser branch. Webpack still resolves
  // imports after an early return in the server build of the error boundary.
  const dependencies =
    typeof window !== "undefined"
      ? await Promise.all([
          import("@cognia/logging/recent-errors"),
          import("./bootstrap"),
          import("@/lib/native/native-logging"),
          import("@/lib/native/local-runtime"),
          import("@/lib/native/window-diagnostics"),
        ])
      : null
  if (!dependencies) {
    throw new Error("exportCrashLogBundleNow requires a browser environment")
  }
  const [
    { getRecentErrorLogs, recordRecentErrorLog },
    { getIndexedDBTransport },
    { getNativeLoggingReadiness, getNativeLoggingReadinessSnapshot, getNativeLogDirectory },
    { getLocalRuntimeDiagnostics },
    { getWindowDiagnostics },
  ] = dependencies

  if (opts.triggerError) {
    const nowIso = new Date().toISOString()
    const message = opts.triggerError.message || opts.triggerError.name || "Route boundary error"
    recordRecentErrorLog(
      sanitizeLogEntry({
        id: `crash-trigger:${opts.triggerError.digest ?? nowIso}`,
        timestamp: nowIso,
        level: "error",
        module: opts.subsystem ?? "app",
        message,
        stack: opts.triggerError.stack,
        origin: "frontend",
        data: opts.triggerError.digest ? { digest: opts.triggerError.digest } : undefined,
      })
    )
  }

  const recentErrors = getRecentErrorLogs()

  let persistedLogs: StructuredLogEntry[] = []
  try {
    const transport = getIndexedDBTransport()
    if (transport) {
      persistedLogs = await transport.getLogs({ limit: 400 })
    }
  } catch {
    persistedLogs = []
  }

  let diagnostics: CrashDiagnosticsSnapshot | null = null
  try {
    await getNativeLoggingReadiness()
    const [windowDiagnostics, localRuntimeDiagnostics, logDirectoryPath] = await Promise.all([
      getWindowDiagnostics().catch(() => null),
      getLocalRuntimeDiagnostics().catch(() => null),
      getNativeLogDirectory().catch(() => null),
    ])
    diagnostics = {
      capturedAt: new Date().toISOString(),
      nativeLogging: getNativeLoggingReadinessSnapshot(),
      windowDiagnostics,
      localRuntimeDiagnostics,
      logDirectoryPath,
      diagnosticsError: null,
    }
  } catch (err) {
    diagnostics = {
      capturedAt: new Date().toISOString(),
      nativeLogging: getNativeLoggingReadinessSnapshot(),
      windowDiagnostics: null,
      localRuntimeDiagnostics: null,
      logDirectoryPath: null,
      diagnosticsError: err instanceof Error ? err.message : String(err),
    }
  }

  const items = buildCrashLogItems({
    recentErrors,
    persistedLogs: persistedLogs.filter(isCrashRelevantLogEntry),
    diagnostics,
  })
  const bundle = buildCrashLogExportBundle({
    items,
    diagnostics,
    exportedAt: new Date().toISOString(),
    filters: { source: "all", level: "all", search: "" },
  })

  const serialized = serializeCrashLogBundle(bundle, opts.format ?? "bundle")
  downloadFile(opts.filename ?? serialized.filename, serialized.content, serialized.mimeType)
}
