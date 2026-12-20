"use client"

/**
 * RunReproDialog — select trigger input and completed step outputs from a
 * historical run, confirm redaction of sensitive values, preview snapshot vs
 * current draft differences, and open the workflow editor in isolated repro
 * mode using existing `pinData` + draft preview (Gap 1).
 */

import { useEffect, useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { AlertTriangleIcon, FlaskConicalIcon, ShieldCheckIcon } from "lucide-react"
import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { getWorkflow } from "@/lib/db/workflows"
import {
  buildReproPins,
  diffRunSnapshotVsDraft,
  extractRunReproCandidates,
  stageRunReproHandoff,
  type RunReproDraftDiff,
} from "@/lib/workflow/runs/run-repro"
import type {
  WorkflowRunEventRow,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

function formatPreview(value: unknown): string {
  try {
    const raw = JSON.stringify(value, null, 2)
    return raw.length > 420 ? `${raw.slice(0, 420)}…` : raw
  } catch {
    return String(value)
  }
}

export function RunReproDialog({
  open,
  onOpenChange,
  run,
  events,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  run: WorkflowRunRow
  events: readonly WorkflowRunEventRow[]
}) {
  const t = useTranslations("workflows.runs.repro")
  const router = useRouter()
  const candidates = useMemo(() => extractRunReproCandidates(run, events), [run, events])
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(candidates.map((c) => c.nodeId))
  )
  const [applyRedaction, setApplyRedaction] = useState(true)
  const [confirmedRedaction, setConfirmedRedaction] = useState(false)
  const [draftDiff, setDraftDiff] = useState<RunReproDraftDiff | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    getWorkflow(run.workflowId)
      .then((draft) => {
        if (cancelled || !draft) return
        setDraftDiff(diffRunSnapshotVsDraft(run.workflowSnapshot, draft, run.versionId))
      })
      .catch(() => {
        if (!cancelled) setDraftDiff(null)
      })
    return () => {
      cancelled = true
    }
  }, [open, run.workflowId, run.workflowSnapshot, run.versionId])

  const built = useMemo(
    () => buildReproPins(candidates, selectedIds, { applyRedaction }),
    [candidates, selectedIds, applyRedaction]
  )

  const toggleCandidate = (nodeId: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (checked) next.add(nodeId)
      else next.delete(nodeId)
      return next
    })
  }

  const handleOpenInEditor = () => {
    if (built.pinnedNodeIds.length === 0 || !confirmedRedaction) return
    stageRunReproHandoff({
      workflowId: run.workflowId,
      sourceRunId: run.id,
      sourceRunStatus: run.status,
      sourceRunStartedAt: run.startedAt,
      sourceVersionId: run.versionId,
      failedStepId: run.error?.nodeId,
      pinnedNodeIds: built.pinnedNodeIds,
      pinData: built.pinData,
      redactedCount: built.redactedCount,
      redactionConfirmed: true,
      diff: draftDiff ?? undefined,
      stagedAt: Date.now(),
    })
    onOpenChange(false)
    router.push(
      `/workflows/editor?id=${encodeURIComponent(run.workflowId)}&repro=${encodeURIComponent(run.id)}`
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl" data-testid="run-repro-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FlaskConicalIcon className="size-4 text-primary" aria-hidden="true" />
            {t("title")}
          </DialogTitle>
          <DialogDescription>
            {t("description", {
              runId: run.id,
              version: run.versionId ?? t("draftVersion"),
            })}
          </DialogDescription>
        </DialogHeader>

        {draftDiff && !draftDiff.sameVersion ? (
          <Surface
            className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300"
            data-testid="run-repro-diff-warning"
          >
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div>
              {t("draftDiffNotice", {
                added: draftDiff.addedNodeIds.length,
                modified: draftDiff.modifiedNodeIds.length,
                removed: draftDiff.removedNodeIds.length,
              })}
            </div>
          </Surface>
        ) : null}

        <Surface className="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs">
          <div className="flex items-center gap-2">
            <ShieldCheckIcon className="size-4 text-emerald-600" aria-hidden="true" />
            <span>{t("redactedSummary", { count: built.redactedCount })}</span>
          </div>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox
              checked={applyRedaction}
              onCheckedChange={(checked) => setApplyRedaction(checked === true)}
              data-testid="run-repro-apply-redaction"
            />
            <span>{t("autoRedactToggle")}</span>
          </label>
        </Surface>

        <ScrollArea className="max-h-72 pr-2">
          {candidates.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">{t("empty")}</p>
          ) : (
            <div className="space-y-2.5">
              {candidates.map((candidate) => {
                const checked = selectedIds.has(candidate.nodeId)
                const shownValue = applyRedaction ? candidate.redactedValue : candidate.value
                return (
                  <div
                    key={candidate.nodeId}
                    className="rounded-md border p-2.5 text-xs"
                    data-testid={`run-repro-candidate-${candidate.nodeId}`}
                  >
                    <label className="flex cursor-pointer items-center gap-2 font-medium">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => toggleCandidate(candidate.nodeId, v === true)}
                      />
                      <span className="truncate">{candidate.label}</span>
                      <Badge variant="outline" className="text-[10px]">
                        {candidate.role === "trigger" ? t("roleTrigger") : t("roleStep")}
                      </Badge>
                      {candidate.redactedCount > 0 ? (
                        <Badge variant="secondary" className="text-[10px]">
                          {t("fieldRedactedBadge", { count: candidate.redactedCount })}
                        </Badge>
                      ) : null}
                    </label>
                    <pre className="mt-2 max-h-28 overflow-auto rounded bg-muted/60 p-2 font-mono text-[11px]">
                      {formatPreview(shownValue)}
                    </pre>
                  </div>
                )
              })}
            </div>
          )}
        </ScrollArea>

        <label className="flex cursor-pointer items-start gap-2 rounded-md border bg-muted/20 px-3 py-2 text-xs">
          <Checkbox
            checked={confirmedRedaction}
            onCheckedChange={(v) => setConfirmedRedaction(v === true)}
            data-testid="run-repro-confirm-checkbox"
          />
          <span>{t("confirmRedaction")}</span>
        </label>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("cancel")}
          </Button>
          <Button
            onClick={handleOpenInEditor}
            disabled={built.pinnedNodeIds.length === 0 || !confirmedRedaction}
            data-testid="run-repro-open-editor"
          >
            {t("openInEditor", { count: built.pinnedNodeIds.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
