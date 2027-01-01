"use client"

import { useSyncExternalStore, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Checkpoint, CheckpointIcon, CheckpointTrigger } from "@/components/ai-elements/checkpoint"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  isAgentExecutionFlagEnabled,
  subscribeToAgentExecutionFlags,
} from "@/lib/ai/agent/execution/feature-flags"
import type { RewindFilesResult } from "@/lib/ai/agent/execution/sidecar-client"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

interface CheckpointActionProps {
  checkpointId: string
  enabled: boolean
  rewindFiles: (checkpointId: string, dryRun: boolean) => Promise<RewindFilesResult>
  /**
   * Render a labelled button instead of the icon — the restore dialog lists
   * this beside its other options, where an unlabelled glyph says nothing.
   */
  triggerLabel?: string
}

/** Whether SDK file checkpoints are switched on (the parity master and its child flag). */
export function useSdkCheckpointCapability(): boolean {
  return useSyncExternalStore(
    subscribeToAgentExecutionFlags,
    () =>
      isAgentExecutionFlagEnabled("claudeSdkParityV1") &&
      isAgentExecutionFlagEnabled("claudeSdkCheckpoint"),
    () => false
  )
}

export function CheckpointAction({
  checkpointId,
  enabled,
  rewindFiles,
  triggerLabel,
}: CheckpointActionProps) {
  const t = useTranslations("chat.checkpoint")
  const checkpointCapability = useSdkCheckpointCapability()
  const [preview, setPreview] = useState<RewindFilesResult | null>(null)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Only a plan that says it can run, and has something to change, is offered.
  // One that does not name its files still can: the SDK may leave them out.
  const executable = preview?.status === "ready" && preview.paths?.length !== 0

  if (!enabled || !checkpointCapability || !checkpointId) return null

  const prepare = async () => {
    setLoading(true)
    setError(null)
    // A plan from an earlier opening must not be confirmable if this one fails.
    setPreview(null)
    try {
      const result = await rewindFiles(checkpointId, true)
      setPreview(result)
      setOpen(true)
    } catch {
      setError(t("previewFailed"))
      setOpen(true)
    } finally {
      setLoading(false)
    }
  }

  const confirm = async () => {
    if (!executable) return
    setLoading(true)
    setError(null)
    try {
      // The files may have moved on since the preview: say what was done, not
      // what was planned.
      const result = await rewindFiles(checkpointId, false)
      if (result.status !== "ready") {
        setError(
          result.reason
            ? t("restoreRefused", { reason: result.reason })
            : t(result.status === "unknown" ? "restoreUnconfirmed" : "restoreFailed")
        )
        return
      }
      setOpen(false)
      const done = result.paths
        ? t("restored", { count: result.paths.length })
        : t("restoredUnlisted")
      if (result.skipped) toast.warning(`${done} ${t("skipped", { count: result.skipped })}`)
      else toast.success(done)
    } catch {
      setError(t("restoreFailed"))
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      {triggerLabel ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={loading}
          onClick={() => void prepare()}
          data-testid="checkpoint-action-button"
        >
          {triggerLabel}
        </Button>
      ) : (
        <Checkpoint className="[&_[data-slot=separator-root]]:hidden">
          <CheckpointTrigger
            aria-label={t("action")}
            disabled={loading}
            onClick={() => void prepare()}
            size="icon-sm"
            tooltip={t("action")}
          >
            <CheckpointIcon className="size-3.5" />
          </CheckpointTrigger>
        </Checkpoint>
      )}
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("description")}</AlertDialogDescription>
          </AlertDialogHeader>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : preview ? (
            <div className="max-h-56 space-y-3 overflow-auto rounded-md bg-muted p-3 text-xs">
              <Badge variant="outline">{t(`status.${preview.status}`)}</Badge>
              {preview.reason ? (
                <p>
                  <span className="font-medium">{t("reason")}: </span>
                  {preview.reason}
                </p>
              ) : null}
              <div>
                <p className="font-medium">{t("affectedFiles")}</p>
                {preview.paths?.length ? (
                  <ul className="mt-1 space-y-1 font-mono">
                    {preview.paths.map((path) => (
                      <li key={path}>{path}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-1 text-muted-foreground">
                    {t(
                      preview.status === "ready" && preview.paths
                        ? "alreadyMatches"
                        : "noAffectedFiles"
                    )}
                  </p>
                )}
              </div>
              {preview.skipped ? <p>{t("skipped", { count: preview.skipped })}</p> : null}
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={loading || !!error || !executable}
              onClick={(event) => {
                // Closing is the result's to decide: a refusal stays readable.
                event.preventDefault()
                void confirm()
              }}
            >
              {t("confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
