"use client"

// ZIP-many-sessions exporter. Wraps `lib/export/batch/batch-export.ts` and
// handles the save/download path. JSZip stays lazy-loaded inside the lib
// module — no eager bundling.

import { useCallback, useMemo, useRef, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import {
  BatchExportCancelledError,
  BatchExportEmptyError,
  exportBatch,
  type BatchExportSkippedSession,
} from "@/lib/export/batch/batch-export"
import { exportLabelsFrom } from "@/lib/export/labels"
import { getDb, type CogniaDB } from "@/lib/db/schema"
import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"
import type { ChatSession } from "@cognia/agent-config-types"
import type { SingleExportFormat } from "@/lib/export/single"
import type { ThemeId, ThemeTokens } from "@/lib/export/html/syntax-themes"
import { saveExport, type SaveExportOutcome } from "@/lib/files/save-export"

interface RunArgs {
  sessions: ChatSession[]
  format: SingleExportFormat
  theme?: ThemeId
  customTheme?: ThemeTokens
  includeMetadata?: boolean
  includeTimestamps?: boolean
  /** Scope and DB pinned when the selection list was loaded (F25). */
  pinnedScope?: string
  pinnedDatabase?: CogniaDB
}

export interface BatchProgress {
  completed: number
  total: number
  currentTitle: string
}

export interface BatchExportResult {
  /** Where the ZIP landed — feed straight into `notifyExportOutcome`. */
  outcome: SaveExportOutcome
  /** Number of sessions packed into the archive (0 when cancelled/errored). */
  exportedCount: number
  /** Sessions skipped due to empty history or Host read failure (F1). */
  skippedSessions: BatchExportSkippedSession[]
}

export function useBatchExport() {
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<BatchProgress | null>(null)
  const cancelTokenRef = useRef(0)
  const t = useTranslations("export.document")
  const tExport = useTranslations("export")
  const locale = useLocale()
  const labels = useMemo(() => exportLabelsFrom(t, locale), [t, locale])

  const cancel = useCallback(() => {
    cancelTokenRef.current += 1
  }, [])

  const run = useCallback(
    async (args: RunArgs): Promise<BatchExportResult> => {
      const database = args.pinnedDatabase ?? (typeof window === "undefined" ? null : getDb())
      if (!database) {
        return { outcome: { kind: "cancelled" }, exportedCount: 0, skippedSessions: [] }
      }
      const scope = args.pinnedScope ?? getRuntimeTargetScopeKey()
      const token = ++cancelTokenRef.current
      const isCurrent = () =>
        cancelTokenRef.current === token &&
        getRuntimeTargetScopeKey() === scope &&
        getDb().name === database.name
      if (!isCurrent()) {
        return { outcome: { kind: "cancelled" }, exportedCount: 0, skippedSessions: [] }
      }

      setBusy(true)
      setProgress({ completed: 0, total: args.sessions.length, currentTitle: "" })
      try {
        const result = await exportBatch({
          sessions: args.sessions,
          format: args.format,
          labels,
          theme: args.theme,
          customTheme: args.customTheme,
          includeMetadata: args.includeMetadata,
          includeTimestamps: args.includeTimestamps,
          database,
          shouldContinue: isCurrent,
          onProgress: (info) => {
            if (isCurrent()) setProgress(info)
          },
        })

        const outcome = await saveExport({
          filename: result.filename,
          data: result.blob,
          mimeType: "application/zip",
          filters: [{ name: "ZIP", extensions: ["zip"] }],
          shouldContinue: isCurrent,
        })
        return {
          outcome,
          exportedCount: outcome.kind === "saved" ? result.exportedCount : 0,
          skippedSessions: result.skippedSessions,
        }
      } catch (err) {
        if (err instanceof BatchExportCancelledError) {
          return { outcome: { kind: "cancelled" }, exportedCount: 0, skippedSessions: [] }
        }
        if (err instanceof BatchExportEmptyError) {
          return {
            outcome: { kind: "error", message: tExport("batch.noExportableMessages") },
            exportedCount: 0,
            skippedSessions: err.skippedSessions,
          }
        }
        return {
          outcome: { kind: "error", message: err instanceof Error ? err.message : String(err) },
          exportedCount: 0,
          skippedSessions: [],
        }
      } finally {
        setBusy(false)
        setProgress(null)
      }
    },
    [labels, tExport]
  )

  return { run, cancel, busy, progress }
}
