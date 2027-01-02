"use client"

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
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
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import {
  describeWorkflowDeletion,
  type WorkflowDeletionImpact,
} from "@/lib/workflow/publish/deletion-impact"
import type { WorkflowDeletionOutcome } from "@/lib/workflow/remote/host-writes"
import { workflowWriteAuthority } from "@/lib/workflow/remote/write-authority"

export type WorkflowDeletionSeen = WorkflowDeletionImpact["seen"]

export interface WorkflowDeleteAlertProps {
  open: boolean
  /** The workflows to delete. The same ids for as long as the dialog is open. */
  workflowIds: readonly string[]
  title: string
  description: string
  onOpenChange: (open: boolean) => void
  /**
   * Delete them all; one outcome each. `seen` is what the dialog showed of each,
   * to hold the delete to. A rejection means none was deleted.
   */
  onDelete: (seen: WorkflowDeletionSeen) => Promise<WorkflowDeletionOutcome[]>
  /** Try what is left of an earlier answer. */
  onRetry: (
    unfinished: WorkflowDeletionOutcome[],
    seen: WorkflowDeletionSeen
  ) => Promise<WorkflowDeletionOutcome[]>
}

type Impact = WorkflowDeletionImpact | "unknown"

/**
 * Asks before workflows are deleted, says what stops with them, and stays open
 * for the ones that need another try. It follows what uses them while it is
 * open, and cannot be confirmed before it knows.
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
  const locale = useLocale()
  const [unfinished, setUnfinished] = useState<WorkflowDeletionOutcome[]>([])
  const [error, setError] = useState<string>()
  const [checks, setChecks] = useState(0)
  /** What was on screen when the delete began: it changes as they go. */
  const [confirmed, setConfirmed] = useState<WorkflowDeletionImpact>()
  const retrying = unfinished.length > 0
  const standing = retrying
    ? unfinished
        .filter(({ status }) => status === "kept" || status === "changed")
        .map(({ id }) => id)
    : workflowIds
  const key = JSON.stringify(standing)
  const current = useLiveQuery(
    () =>
      describeWorkflowDeletion(JSON.parse(key) as string[], locale).catch((): Impact => "unknown"),
    [key, locale, checks]
  )
  const impact = confirmed ?? current

  const run = async () => {
    if (busy || !impact || impact === "unknown") return
    setBusy(true)
    setConfirmed(impact)
    setError(undefined)
    try {
      const outcomes = await (retrying ? onRetry(unfinished, impact.seen) : onDelete(impact.seen))
      const left = outcomes.filter(({ status }) => status !== "deleted")
      setUnfinished(left)
      if (left.length === 0) onOpenChange(false)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
      setConfirmed(undefined)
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
                  {outcome.status === "changed"
                    ? t("failed.changed", { name: outcome.name })
                    : t(`failed.${outcome.status}`, { name: outcome.name, error: outcome.error })}
                </li>
              )
            )}
          </ul>
        ) : null}
        {standing.length > 0 ? (
          <DeletionImpact impact={impact} onCheckAgain={() => setChecks((count) => count + 1)} />
        ) : null}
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
          disabled={busy || !impact || impact === "unknown"}
          onClick={(event) => {
            event.preventDefault()
            void run()
          }}
          data-testid="workflow-delete-confirm"
        >
          {busy ? <Loader2Icon className="animate-spin motion-reduce:animate-none" /> : null}
          {unfinished.some(({ status }) => status !== "changed") ? t("failed.retry") : t("confirm")}
        </AlertDialogAction>
      </DecisionDialogFooter>
    </>
  )
}

/** What the workflows are still used for. Nothing when they are not in use. */
function DeletionImpact({
  impact,
  onCheckAgain,
}: {
  impact: Impact | undefined
  onCheckAgain: () => void
}) {
  const t = useTranslations("workflows.library.deletion.impact")
  const locale = useLocale()

  if (!impact) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {t("checking")}
      </p>
    )
  }
  if (impact === "unknown") {
    return (
      <div className="flex items-center justify-between gap-3">
        <p role="alert" className="text-xs text-destructive">
          {t("unknown")}
        </p>
        <Button size="sm" variant="outline" onClick={onCheckAgain}>
          {t("checkAgain")}
        </Button>
      </div>
    )
  }

  const { environments, apps, runs } = impact
  // A paired client sees neither its Host's Apps nor its latest runs.
  const host =
    workflowWriteAuthority() === "host" ? (
      <p className="text-xs text-muted-foreground">{t("host")}</p>
    ) : null
  if (environments.length === 0 && apps.length === 0 && runs === 0) return host
  const list = new Intl.ListFormat(locale)
  const environmentName = (name: string) =>
    name === "production" || name === "staging" ? t(name) : name
  return (
    <>
      <DecisionSurfaceBox label={t("title")} data-testid="workflow-delete-impact">
        <ul className="space-y-1 px-3 py-2 text-xs">
          {environments.length > 0 ? (
            <li>{t("environments", { names: list.format(environments.map(environmentName)) })}</li>
          ) : null}
          {apps.length > 0 ? <li>{t("apps", { names: list.format(apps) })}</li> : null}
          {runs > 0 ? <li>{t("runs", { count: runs })}</li> : null}
        </ul>
      </DecisionSurfaceBox>
      {host}
    </>
  )
}
