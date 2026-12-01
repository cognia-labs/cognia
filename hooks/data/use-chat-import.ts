"use client"

// State machine for the chat-import flow:
//   idle → loading → preview → applying → done | error
// Symmetric with `useImportFlow` for full backups, but the parsed payload is
// a list of conversations from a third-party export rather than our v3 pkg.

import { useCallback, useEffect, useRef, useState } from "react"
import { pickAndReadBinaryFiles, pickAndReadFiles } from "@/lib/files/file-bridge"
import {
  captureDatabaseScope,
  getDb,
  type CogniaDB,
  type DatabaseScopeSnapshot,
} from "@/lib/db/schema"
import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"
import { ChatImportCancelledError, countMissingMediaRefs } from "@/lib/data/import-merge"
import { createLogger } from "@cognia/logging"
import {
  applyImported,
  ChatImportUnsupportedError,
  getAcceptedChatImportExtensions,
  importChatExport,
  importChatExportFiles,
  parseChatImportPayload,
  type ChatImportConflictStrategy,
  type ChatImportFormat,
  type ChatImportRejection,
  type ChatImportWarning,
  type ImportedConversation,
} from "@/lib/data/import-registry"

const log = createLogger("data-import")

export interface ChatImportApplyOptions {
  projectId?: string
  conflictStrategy?: ChatImportConflictStrategy
}

export interface ChatImportProgress {
  processed: number
  total: number
}

export type ChatImportFlowState =
  | { status: "idle" }
  | { status: "loading" }
  | {
      status: "preview"
      format: ChatImportFormat
      conversations: ImportedConversation[]
      warnings: ChatImportWarning[]
    }
  | {
      status: "applying"
      format: ChatImportFormat
      conversations: ImportedConversation[]
      progress: ChatImportProgress
    }
  | {
      status: "done"
      sessionsAdded: number
      messagesAdded: number
      sessionsSkipped: number
      format: ChatImportFormat
    }
  | {
      status: "error"
      message: string
      /**
       * Set when the file was recognized but belongs to another flow (an
       * encrypted or plain Cognia backup), produced zero usable messages, or
       * matched nothing.
       */
      rejection?: ChatImportRejection
    }

interface PinnedImportTarget {
  runtimeScope: string
  dbScope: DatabaseScopeSnapshot
  database: CogniaDB
}

export function useChatImport() {
  const [state, setState] = useState<ChatImportFlowState>({ status: "idle" })
  const stateRef = useRef<ChatImportFlowState>({ status: "idle" })
  const pinnedTargetRef = useRef<PinnedImportTarget | null>(null)
  const operationRef = useRef(0)

  useEffect(() => {
    stateRef.current = state
  }, [state])

  const reset = useCallback(() => {
    operationRef.current += 1
    pinnedTargetRef.current = null
    setState({ status: "idle" })
  }, [])

  const cancel = useCallback(() => {
    operationRef.current += 1
    pinnedTargetRef.current = null
    setState({ status: "idle" })
  }, [])

  const pickFile = useCallback(async () => {
    const token = ++operationRef.current
    const isCurrentOp = () => operationRef.current === token
    setState({ status: "loading" })
    try {
      const runtimeScope = getRuntimeTargetScopeKey()
      let dbScope: DatabaseScopeSnapshot | null = null
      let database: CogniaDB | null = null
      try {
        dbScope = captureDatabaseScope()
        database = getDb()
      } catch {
        // Test harnesses without a mounted Dexie DB still allow preview.
      }

      const extensions = getAcceptedChatImportExtensions()
      const filterOpts = {
        multiple: true,
        filters: [{ name: "Chat export", extensions }],
      }

      // Use binary picker when available so raw `.zip` archives work seamlessly (F10 / F26);
      // fall back to text picker if a test harness only mocks `pickAndReadFiles`.
      const pickedFiles: Array<{ name: string; bytes?: Uint8Array; content?: string }> =
        typeof pickAndReadBinaryFiles === "function"
          ? await pickAndReadBinaryFiles(filterOpts)
          : await pickAndReadFiles(filterOpts)

      if (!isCurrentOp()) return
      if (!pickedFiles || pickedFiles.length === 0) {
        setState({ status: "idle" })
        return
      }

      const result =
        typeof importChatExportFiles === "function"
          ? await importChatExportFiles(pickedFiles)
          : await importChatExport(parseChatImportPayload(pickedFiles[0]?.content ?? ""))

      if (!isCurrentOp()) return

      // Guard against empty conversions reporting 0/0 preview/success (F27).
      const hasExplicitMessageArrays = result.conversations.every((c) => Array.isArray(c.messages))
      const totalMessages = hasExplicitMessageArrays
        ? result.conversations.reduce((sum, c) => sum + c.messages.length, 0)
        : result.conversations.length
      if (result.conversations.length === 0 || totalMessages === 0) {
        throw new ChatImportUnsupportedError("empty", result.format)
      }

      const warnings: ChatImportWarning[] = [...(result.warnings ?? [])]
      if (database && hasExplicitMessageArrays) {
        try {
          const missingMedia = await countMissingMediaRefs(result.conversations, database)
          if (missingMedia > 0) {
            warnings.push({ code: "missing-media", count: missingMedia })
          }
        } catch {
          // Non-fatal: preview still succeeds if media table is unavailable in mocks.
        }
      }

      if (!isCurrentOp()) return
      if (dbScope && database) {
        pinnedTargetRef.current = { runtimeScope, dbScope, database }
      } else {
        pinnedTargetRef.current = null
      }

      setState({
        status: "preview",
        format: result.format,
        conversations: result.conversations,
        warnings,
      })
    } catch (err) {
      if (!isCurrentOp()) return
      log.error("chat-import-pick-failed", { error: err })
      setState({
        status: "error",
        message: err instanceof Error ? err.message : String(err),
        ...(err instanceof ChatImportUnsupportedError ? { rejection: err.reason } : {}),
      })
    }
  }, [])

  /**
   * Returns the write counts on success and `null` on failure/cancellation.
   */
  const applyAll = useCallback(
    async (
      options: ChatImportApplyOptions = {}
    ): Promise<{
      sessions: number
      messages: number
      skipped: number
    } | null> => {
      const prev = stateRef.current
      if (prev.status !== "preview") return null
      const token = ++operationRef.current
      const isCurrentOp = () => operationRef.current === token
      const pinned = pinnedTargetRef.current

      // Reject applying into a different runtime target / database than the one
      // that was active when the user selected the file (F25).
      if (pinned) {
        try {
          if (getRuntimeTargetScopeKey() !== pinned.runtimeScope) {
            throw new Error(
              "Active runtime target changed since this file was selected. Pick the file again."
            )
          }
          pinned.dbScope.assertActive()
        } catch (err) {
          setState({
            status: "error",
            message: err instanceof Error ? err.message : String(err),
          })
          return null
        }
      }

      const total = prev.conversations.length
      setState({
        status: "applying",
        format: prev.format,
        conversations: prev.conversations,
        progress: { processed: 0, total },
      })
      try {
        const counts = await applyImported(prev.conversations, {
          ...(pinned ? { db: pinned.database, expectedScope: pinned.dbScope } : {}),
          ...(options.projectId ? { projectId: options.projectId } : {}),
          conflictStrategy: options.conflictStrategy ?? "skip",
          shouldContinue: isCurrentOp,
          onProgress: (progress) => {
            if (!isCurrentOp()) return
            setState((curr) => (curr.status === "applying" ? { ...curr, progress } : curr))
          },
        })
        if (!isCurrentOp()) return null
        const skipped = counts.skipped ?? 0
        setState({
          status: "done",
          format: prev.format,
          sessionsAdded: counts.sessions,
          messagesAdded: counts.messages,
          sessionsSkipped: skipped,
        })
        return { sessions: counts.sessions, messages: counts.messages, skipped }
      } catch (err) {
        if (!isCurrentOp() || err instanceof ChatImportCancelledError) {
          setState({ status: "idle" })
          return null
        }
        log.error("chat-import-apply-failed", { format: prev.format, error: err })
        setState({ status: "error", message: err instanceof Error ? err.message : String(err) })
        return null
      }
    },
    []
  )

  return { state, pickFile, applyAll, cancel, reset }
}
