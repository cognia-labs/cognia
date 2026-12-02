"use client"

/**
 * Run a "Save to team files" as a transfer (ADR-0262 S5): a `team-upload`
 * task in the Files transfer center (cancellable, retryable) and a toast, so
 * it is followed wherever it started — the Files page, a conversation's Files
 * panel, a live-shared session. A retry reads the bytes again and builds on
 * whatever version is current by then.
 */

import { toast } from "sonner"
import { loggers } from "@cognia/logging"

import type { TeamFilesClient } from "@/lib/team-files/client"
import { teamFilesErrorCode } from "@/lib/team-files/files-entries"
import {
  saveToTeamFiles,
  type TeamSaveAttemptState,
  type TeamSaveChoice,
} from "@/lib/team-files/save"
import { SAVE_SOURCE_FAILURE, type SaveToTeamFilesSource } from "@/types/modules/ports/team-files"
import { isAbortError, useFilesTransferStore } from "@/stores/files-library/files-transfer-store"

const log = loggers.store

export interface RunTeamSaveInput {
  client: TeamFilesClient
  workspaceId: string
  workspaceName: string
  path: string
  source: SaveToTeamFilesSource
  choice: TeamSaveChoice
  /** Base version confirmed in the conflict prompt (F08 TOCTOU fix). */
  expectedBaseVersionId?: string
  /** `teamFiles` messages. */
  t: (key: string, values?: Record<string, string | number>) => string
  /** A `files.errors.*` message for a code. */
  errorMessage: (code: string) => string
  /** Show the saved file's folder. */
  open: () => void
}

export async function runTeamSave(input: RunTeamSaveInput): Promise<boolean> {
  const { t } = input
  const name = input.path.split("/").at(-1) ?? input.source.name
  // Task-scoped retry state keeps the original base/uploadId/sha256 across retries (A06/F06).
  const attemptState: TeamSaveAttemptState = {}

  const attempt = async (existingTaskId?: string): Promise<boolean> => {
    const controller = new AbortController()
    const store = useFilesTransferStore.getState()
    const taskId: string =
      existingTaskId ??
      store.enqueueTask({
        kind: "team-upload",
        name,
        totalBytes: input.source.byteSize ?? 0,
        status: "running",
        abortController: controller,
        retryFn: async () => {
          await attempt(taskId)
        },
      })
    if (existingTaskId) store.markRunning(existingTaskId, controller)
    const toastId = toast.loading(t("save.saving", { name, workspace: input.workspaceName }))
    try {
      const saved = await saveToTeamFiles({
        client: input.client,
        workspaceId: input.workspaceId,
        path: input.path,
        read: input.source.read,
        ...(input.source.mediaType ? { mediaType: input.source.mediaType } : {}),
        choice: input.choice,
        ...(input.expectedBaseVersionId
          ? { expectedBaseVersionId: input.expectedBaseVersionId }
          : {}),
        attemptState,
        signal: controller.signal,
        onPhase: (phase) => useFilesTransferStore.getState().setPhase(taskId, phase),
        onProgress: ({ loadedBytes, totalBytes }) =>
          useFilesTransferStore.getState().updateProgress(taskId, loadedBytes, totalBytes),
      })
      useFilesTransferStore.getState().markCompleted(taskId)
      toast.success(
        t(saved.newVersion ? "save.savedVersion" : "save.saved", {
          name,
          workspace: input.workspaceName,
        }),
        { id: toastId, action: { label: t("save.open"), onClick: input.open } }
      )
      return true
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted) {
        useFilesTransferStore.getState().markCancelled(taskId)
        toast.dismiss(toastId)
        return false
      }
      // A source's own failure (gone, its host offline) is already worded.
      const reason =
        error instanceof Error && error.cause === SAVE_SOURCE_FAILURE
          ? error.message
          : input.errorMessage(teamFilesErrorCode(error))
      log.warn("save to team files failed", { path: input.path, error: String(error) })
      useFilesTransferStore.getState().markFailed(taskId, reason)
      toast.error(t("save.failed", { name, reason }), {
        id: toastId,
        action: { label: t("save.retry"), onClick: () => void attempt(taskId) },
      })
      return false
    }
  }

  return attempt()
}
