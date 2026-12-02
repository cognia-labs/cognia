"use client"

import { useTranslations } from "next-intl"
import { FlaskConicalIcon, PlayIcon, XIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { WorkflowReproSession } from "@/lib/workflow/runs/run-repro"

export function ReproSessionBanner({
  session,
  onRunPreview,
  onExit,
}: {
  session: WorkflowReproSession
  onRunPreview: () => void
  onExit: () => void
}) {
  const t = useTranslations("workflows.reproBanner")
  const hasDiff = Boolean(session.diff && !session.diff.sameVersion)

  return (
    <div
      className="flex flex-wrap items-center gap-2 border-b border-primary/25 bg-primary/5 px-3 py-2 text-xs"
      data-testid="workflow-repro-banner"
      role="status"
    >
      <FlaskConicalIcon className="size-3.5 text-primary" aria-hidden="true" />
      <Badge variant="secondary" className="h-5 text-[10px]">
        {t("badge")}
      </Badge>
      <span className="font-medium">
        {t("source", {
          runId: session.sourceRunId,
          version: session.sourceVersionId ?? t("draftVersion"),
        })}
      </span>
      <span className="text-muted-foreground">
        {t("pinsSummary", {
          pins: session.pinnedNodeIds.length,
          redacted: session.redactedCount,
        })}
      </span>
      {hasDiff && session.diff ? (
        <span className="text-amber-700 dark:text-amber-300" data-testid="workflow-repro-diff">
          {t("diffSummary", {
            added: session.diff.addedNodeIds.length,
            modified: session.diff.modifiedNodeIds.length,
            removed: session.diff.removedNodeIds.length,
          })}
        </span>
      ) : null}
      <div className="ml-auto flex items-center gap-1.5">
        <Button
          size="sm"
          variant="secondary"
          className="h-7 text-xs"
          onClick={onRunPreview}
          data-testid="workflow-repro-run"
        >
          <PlayIcon className="mr-1 size-3" aria-hidden="true" />
          {t("runPreview")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          onClick={onExit}
          data-testid="workflow-repro-exit"
        >
          <XIcon className="mr-1 size-3" aria-hidden="true" />
          {t("exit")}
        </Button>
      </div>
    </div>
  )
}
