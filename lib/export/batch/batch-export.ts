// Bulk export of many sessions to a single ZIP. Each session lands as a
// separate file under `<slug>.<ext>`. JSZip is loaded lazily to keep it out
// of the main bundle until the user opens the batch dialog.

import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import { renderSingleExport, type SingleExportFormat } from "@/lib/export/single"
import type { ThemeId, ThemeTokens } from "@/lib/export/html/syntax-themes"
import { getDb, type CogniaDB } from "@/lib/db/schema"
import { resolveAuthoritativeSessionMessages } from "@/lib/export/resolve-session-messages"
import { resolveSessionTwinProvenance } from "@/lib/twin/export-provenance"
import type { ExportLabels } from "@/lib/export/labels"
import { uniqueFilename } from "@/lib/files/export-filename"
import { everyBudget } from "@/lib/session-import/pacing"
import type { Transport } from "@/lib/tauri/transport-types"

export interface BatchExportOptions {
  /** Sessions to export. */
  sessions: ChatSession[]
  format: SingleExportFormat
  /** Every word each document is written with, in the reader's locale. */
  labels: ExportLabels
  theme?: ThemeId
  customTheme?: ThemeTokens
  includeMetadata?: boolean
  includeTimestamps?: boolean
  includeTokens?: boolean
  /** Pinned Dexie database instance for the runtime target (F25). */
  database?: CogniaDB
  /** Override transport for Host reads (used in tests). */
  transport?: Transport
  /** Checked between sessions and before ZIP assembly to support cancellation / target switching (F10 / F25). */
  shouldContinue?: () => boolean
  /** Reports progress per-session for the UI's progress bar. */
  onProgress?: (info: { completed: number; total: number; currentTitle: string }) => void
}

export interface BatchExportSkippedSession {
  id: string
  title: string
  reason: "empty" | "error"
  error?: string
}

export interface BatchExportResult {
  /** Generated ZIP as a binary Blob (browser) or Uint8Array (Node tests). */
  blob: Blob
  filename: string
  /** Number of sessions actually written (skipped sessions with 0 messages). */
  exportedCount: number
  /** Sessions skipped because they had no messages or failed to load from Host (F1). */
  skippedSessions: BatchExportSkippedSession[]
  /** True if cancelled mid-flight via `shouldContinue` (F10 / F25). */
  cancelled?: boolean
}

export class BatchExportCancelledError extends Error {
  constructor() {
    super("Batch export cancelled")
    this.name = "BatchExportCancelledError"
  }
}

export class BatchExportEmptyError extends Error {
  readonly skippedSessions: BatchExportSkippedSession[]
  constructor(skippedSessions: BatchExportSkippedSession[]) {
    super("No exportable messages found in the selected conversations")
    this.name = "BatchExportEmptyError"
    this.skippedSessions = skippedSessions
  }
}

export async function exportBatch(opts: BatchExportOptions): Promise<BatchExportResult> {
  const { sessions, onProgress, shouldContinue } = opts
  const database = opts.database ?? getDb()
  // Lazy-load jszip — only paid for when the user opens this dialog.
  const { default: JSZip } = await import("jszip")
  const zip = new JSZip()
  const exportedAt = new Date()
  const used: string[] = []
  const skippedSessions: BatchExportSkippedSession[] = []
  let exportedCount = 0
  const budget = everyBudget()

  for (let i = 0; i < sessions.length; i++) {
    if (shouldContinue?.() === false) throw new BatchExportCancelledError()
    await budget()
    const session = sessions[i]!
    onProgress?.({ completed: i, total: sessions.length, currentTitle: session.title })

    let resolvedSession = session
    let messages: StoredMessage[]
    try {
      const resolved = await resolveAuthoritativeSessionMessages(session, {
        database,
        transport: opts.transport,
      })
      resolvedSession = resolved.session
      messages = resolved.messages
    } catch (err) {
      skippedSessions.push({
        id: session.id,
        title: session.title,
        reason: "error",
        error: err instanceof Error ? err.message : String(err),
      })
      continue
    }

    if (shouldContinue?.() === false) throw new BatchExportCancelledError()
    if (messages.length === 0) {
      skippedSessions.push({ id: session.id, title: session.title, reason: "empty" })
      continue
    }

    const provenance = await resolveSessionTwinProvenance(resolvedSession, messages)
    if (shouldContinue?.() === false) throw new BatchExportCancelledError()

    const rendered = renderSingleExport({
      format: opts.format,
      session: resolvedSession,
      messages,
      labels: opts.labels,
      exportedAt,
      theme: opts.theme,
      customTheme: opts.customTheme,
      includeMetadata: opts.includeMetadata,
      includeTimestamps: opts.includeTimestamps,
      includeTokens: opts.includeTokens,
      provenance,
    })

    // Disambiguate identical filenames (two sessions called "Hello world",
    // or "Report" and "report", which extract to one file on macOS/Windows).
    const filename = uniqueFilename(rendered.filename, used)
    used.push(filename)

    zip.file(filename, rendered.content)
    exportedCount++
  }

  if (shouldContinue?.() === false) throw new BatchExportCancelledError()
  if (exportedCount === 0) {
    throw new BatchExportEmptyError(skippedSessions)
  }

  onProgress?.({ completed: sessions.length, total: sessions.length, currentTitle: "" })

  const blob = await zip.generateAsync({
    type: "blob",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
    streamFiles: true,
  })
  if (shouldContinue?.() === false) throw new BatchExportCancelledError()
  const datePart = exportedAt.toISOString().slice(0, 10)
  return {
    blob,
    filename: `cognia-batch-export-${datePart}.zip`,
    exportedCount,
    skippedSessions,
  }
}
