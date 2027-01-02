"use client"

/**
 * WorkflowRunDialog — start a fresh run of a saved workflow straight from the
 * library, optionally with a JSON trigger payload. `startLibraryRun` runs what
 * the dialog shows, where the workflow lives: the published version of the
 * chosen environment, or the saved draft. Live progress is surfaced globally
 * by `WorkflowRunToaster`, so this dialog only says what came of the start.
 */

import { useMemo, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { PlayIcon } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { getWorkflowDeployment } from "@/lib/db/workflow-deployments"
import {
  shownRunSource,
  startLibraryRun,
  type LibraryRunSource,
} from "@/lib/workflow/remote/library-run"
import { workflowWriteAuthority } from "@/lib/workflow/remote/write-authority"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"
import { useLibraryRunProblem, useLibraryRunReport } from "./use-library-run-report"

export interface WorkflowRunDialogProps {
  workflow: WorkflowRow
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** Parse the payload textarea: empty → `{}`, else strict JSON object. */
export function parseRunPayload(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim()
  if (!trimmed) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch {
    return { ok: false }
  }
}

export function WorkflowRunDialog({ workflow, open, onOpenChange }: WorkflowRunDialogProps) {
  const t = useTranslations("workflows.card")
  const problemOf = useLibraryRunProblem()
  const report = useLibraryRunReport()
  const [payloadText, setPayloadText] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [selectedEnv, setSelectedEnv] = useState<"production" | "staging">("production")
  const onHost = workflowWriteAuthority() === "host"
  // Only the Host knows its staging version, so a paired client asks for none.
  // `asked` tells the answer from the one of a dialog that was still closed.
  const staging = useLiveQuery(async () => {
    const row = open && !onHost ? await getWorkflowDeployment(workflow.id, "staging") : undefined
    return { asked: open, versionId: row?.status === "active" ? row.versionId : undefined }
  }, [open, onHost, workflow.id])
  const stagingVersion = staging?.asked ? staging.versionId : undefined
  const isPublished = Boolean(workflow.published)
  const runsStaging = Boolean(stagingVersion) && (selectedEnv === "staging" || !isPublished)
  const source = useMemo<LibraryRunSource | undefined>(() => {
    if (!open) return undefined
    return runsStaging
      ? { kind: "published", environment: "staging", versionId: stagingVersion }
      : shownRunSource(workflow)
  }, [open, runsStaging, stagingVersion, workflow])

  // What the person last had in front of them. Publishing, saving or taking the
  // workflow offline meanwhile changes what Run would do under their hands.
  const shown = source && staging?.asked ? JSON.stringify(source) : undefined
  const [seen, setSeen] = useState<string | undefined>(undefined)
  if (!open && seen !== undefined) setSeen(undefined)
  if (shown !== undefined && seen === undefined) setSeen(shown)

  const handleRun = async () => {
    const parsed = parseRunPayload(payloadText)
    if (!parsed.ok) {
      setError(t("runDialog.invalidJson"))
      return
    }
    if (!source || shown === undefined) return
    if (shown !== seen) {
      setSeen(shown)
      setError(t("runDialog.changed"))
      return
    }
    setError(null)
    setBusy(true)
    try {
      const outcome = await startLibraryRun({
        workflow,
        source,
        input: parsed.value,
        ignorePins: true,
        triggeredBy: { source: "desktop" },
      })
      const problem = problemOf(workflow.name, outcome)
      if (problem) {
        setError(problem)
        return
      }
      report(workflow.name, outcome)
      onOpenChange(false)
      setPayloadText("")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const notRunnable = onHost && !isPublished
  const version =
    workflow.published?.versionId ??
    workflow.published?.deploymentId ??
    t("runDialog.envProduction")

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="workflow-run-dialog">
        <DialogHeader>
          <DialogTitle>{t("runDialog.title", { name: workflow.name })}</DialogTitle>
          <DialogDescription>{t("runDialog.description")}</DialogDescription>
        </DialogHeader>
        {stagingVersion ? (
          <div className="space-y-1.5">
            <Label htmlFor="workflow-run-environment">{t("runDialog.environmentLabel")}</Label>
            <Select
              value={runsStaging ? "staging" : "production"}
              onValueChange={(value) => {
                setSelectedEnv(value as "production" | "staging")
                setSeen(undefined)
              }}
            >
              <SelectTrigger
                id="workflow-run-environment"
                data-testid="workflow-run-environment-select"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {isPublished ? (
                  <SelectItem value="production">{t("runDialog.envProduction")}</SelectItem>
                ) : null}
                <SelectItem value="staging">{t("runDialog.envStaging")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        ) : null}
        <p
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
          data-testid="workflow-run-mode-banner"
        >
          {runsStaging
            ? t("runDialog.modeStaging", { version: stagingVersion ?? "" })
            : isPublished
              ? t(onHost ? "runDialog.modeHost" : "runDialog.modePublished", { version })
              : t(onHost ? "runDialog.modeHostDraft" : "runDialog.modeDraft")}
        </p>
        <div className="space-y-2">
          <Label htmlFor="workflow-run-payload">{t("runDialog.payloadLabel")}</Label>
          <Textarea
            id="workflow-run-payload"
            data-testid="workflow-run-payload"
            value={payloadText}
            onChange={(e) => {
              setPayloadText(e.target.value)
              if (error) setError(null)
            }}
            placeholder={t("runDialog.payloadPlaceholder")}
            rows={5}
            className="font-mono text-xs"
          />
          {error ? (
            <p className="text-xs text-destructive" data-testid="workflow-run-error">
              {error}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            {t("runDialog.cancel")}
          </Button>
          <Button
            onClick={handleRun}
            disabled={busy || notRunnable || shown === undefined}
            data-testid="workflow-run-submit"
          >
            <PlayIcon className="mr-1 size-4" />
            {runsStaging
              ? t("runDialog.runStagingButton")
              : isPublished
                ? t("runDialog.runPublishedButton")
                : t("runDialog.runDraftButton")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default WorkflowRunDialog
