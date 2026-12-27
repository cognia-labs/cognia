"use client"

import { useEffect, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { Loader2Icon, Trash2Icon } from "lucide-react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import {
  describeWorkflowDeletion,
  type WorkflowDeletionImpact,
} from "@/lib/workflow/publish/deletion-impact"
import type { WorkflowDeletionOutcome } from "@/lib/workflow/remote/host-writes"

export interface WorkflowDeleteAlertProps {
  open: boolean
  /** The workflows to delete. The same ids for as long as the dialog is open. */
  workflowIds: readonly string[]
  title: string
  description: string
  onOpenChange: (open: boolean) => void
  /** Delete them all; one outcome each. A rejection means none was deleted. */
  onDelete: () => Promise<WorkflowDeletionOutcome[]>
  /** Try what is left of an earlier answer. */
  onRetry: (unfinished: WorkflowDeletionOutcome[]) => Promise<WorkflowDeletionOutcome[]>
}

type Impact = WorkflowDeletionImpact | "unknown"

/**
 * Asks before workflows are deleted, says what stops with them, and stays open
 * for the ones that need another try.
 */
export function WorkflowDeleteAlert({ open, onOpenChange, ...body }: WorkflowDeleteAlertProps) {
  const [busy, setBusy] = useState(false)
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => (busy && !next ? undefined : onOpenChange(next))}
    >
      <AlertDialogContent
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}
        data-testid="workflow-delete-alert"
      >
        <DeleteAlertBody {...body} busy={busy} setBusy={setBusy} onOpenChange={onOpenChange} />
      </AlertDialogContent>
    </AlertDialog>
  )
}

function DeleteAlertBody({
  workflowIds,
  title,
  description,
  busy,
  setBusy,
  onOpenChange,
  onDelete,
  onRetry,
}: Omit<WorkflowDeleteAlertProps, "open"> & { busy: boolean; setBusy: (busy: boolean) => void }) {
  const t = useTranslations("workflows.library.deletion")
  const [unfinished, setUnfinished] = useState<WorkflowDeletionOutcome[]>([])
  const [error, setError] = useState<string>()
  const retrying = unfinished.length > 0

  const run = async () => {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      const outcomes = await (retrying ? onRetry(unfinished) : onDelete())
      const left = outcomes.filter(({ status }) => status !== "deleted")
      setUnfinished(left)
      if (left.length === 0) onOpenChange(false)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <DecisionDialogHeader tone="danger" icon={<Trash2Icon />}>
        <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
          {retrying ? t("failed.title") : title}
        </AlertDialogTitle>
        <AlertDialogDescription
          className={cn("text-[12.5px] leading-relaxed", retrying && "sr-only")}
        >
          {description}
        </AlertDialogDescription>
      </DecisionDialogHeader>
      <DecisionDialogBody>
        {retrying ? (
          <ul className="space-y-1.5 text-xs" data-testid="workflow-delete-unfinished">
            {unfinished.map((outcome) =>
              outcome.status === "deleted" ? null : (
                <li key={outcome.id} className="break-words">
                  {t(`failed.${outcome.status}`, { name: outcome.name, error: outcome.error })}
                </li>
              )
            )}
          </ul>
        ) : (
          <DeletionImpact workflowIds={workflowIds} />
        )}
        {error ? (
          <p role="alert" className="text-xs break-words text-destructive">
            {t("failed.none", { error })}
          </p>
        ) : null}
      </DecisionDialogBody>
      <DecisionDialogFooter>
        <AlertDialogCancel disabled={busy} data-testid="workflow-delete-cancel">
          {retrying ? t("failed.close") : t("cancel")}
        </AlertDialogCancel>
        <AlertDialogAction
          variant="destructive"
          disabled={busy}
          onClick={(event) => {
            event.preventDefault()
            void run()
          }}
          data-testid="workflow-delete-confirm"
        >
          {busy ? <Loader2Icon className="animate-spin motion-reduce:animate-none" /> : null}
          {retrying ? t("failed.retry") : t("confirm")}
        </AlertDialogAction>
      </DecisionDialogFooter>
    </>
  )
}

/** What the workflows are still used for. Nothing when they are not in use. */
function DeletionImpact({ workflowIds }: { workflowIds: readonly string[] }) {
  const t = useTranslations("workflows.library.deletion.impact")
  const locale = useLocale()
  const [impact, setImpact] = useState<Impact>()
  const key = JSON.stringify(workflowIds)

  useEffect(() => {
    let current = true
    describeWorkflowDeletion(JSON.parse(key) as string[], locale)
      .catch((): Impact => "unknown")
      .then((next) => {
        if (current) setImpact(next)
      })
    return () => {
      current = false
    }
  }, [key, locale])

  if (!impact) return null
  if (impact === "unknown") return <p className="text-xs text-muted-foreground">{t("unknown")}</p>

  const { environments, apps, runs } = impact
  if (environments.length === 0 && apps.length === 0 && runs === 0) return null
  const list = new Intl.ListFormat(locale)
  const environmentName = (name: string) =>
    name === "production" || name === "staging" ? t(name) : name
  return (
    <DecisionSurfaceBox label={t("title")} data-testid="workflow-delete-impact">
      <ul className="space-y-1 px-3 py-2 text-xs">
        {environments.length > 0 ? (
          <li>{t("environments", { names: list.format(environments.map(environmentName)) })}</li>
        ) : null}
        {apps.length > 0 ? <li>{t("apps", { names: list.format(apps) })}</li> : null}
        {runs > 0 ? <li>{t("runs", { count: runs })}</li> : null}
      </ul>
    </DecisionSurfaceBox>
  )
}
