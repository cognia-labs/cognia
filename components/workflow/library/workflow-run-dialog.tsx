"use client"

/**
 * WorkflowRunDialog — start a fresh run of a saved workflow straight from the
 * library, optionally with a JSON trigger payload. Reuses the orchestrator's
 * the published placement bridge when a deployment exists, or the draft
 * orchestrator otherwise (a `trigger.manual` event from the desktop).
 * Live progress is surfaced globally by `WorkflowRunToaster`, so this dialog
 * only confirms the run started.
 */

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useRouter } from "next/navigation"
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
import { loadFreshWorkflow } from "@/lib/playbooks/derived-workflow"
import { executeDeployedWorkflow } from "@/lib/workflow/runtime/execution-authority"
import { runWorkflow } from "@/lib/workflow/runtime/orchestrator"
import { dispatchTrigger } from "@/lib/workflow/runtime/trigger-bridge"
import type { WorkflowAdmissionReceipt } from "@/lib/workflow/runtime/placed-trigger"
import { workflowRunHref } from "@/lib/workflow/runs/run-href"
import type { TriggerEvent, WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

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
  const tPlaybook = useTranslations("workflows.playbook")
  const router = useRouter()
  const [payloadText, setPayloadText] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [selectedEnv, setSelectedEnv] = useState<"production" | "staging">("production")
  const stagingDeployment = useLiveQuery(
    () => (open ? getWorkflowDeployment(workflow.id, "staging") : Promise.resolve(undefined)),
    [open, workflow.id]
  )
  const hasStaging = stagingDeployment?.status === "active"
  const isPublished = Boolean(workflow.published?.deploymentId)
  const effectiveEnv: "production" | "staging" | "draft" =
    hasStaging && (selectedEnv === "staging" || !isPublished)
      ? "staging"
      : isPublished
        ? "production"
        : "draft"

  const handleRun = async () => {
    const parsed = parseRunPayload(payloadText)
    if (!parsed.ok) {
      setError(t("runDialog.invalidJson"))
      return
    }
    setError(null)
    setBusy(true)
    try {
      // The library row may be a playbook-derived copy compiled from an older
      // playbook: run what the playbook compiles to now (ADR-0254 §2).
      const fresh = await loadFreshWorkflow(workflow.id)
      if (fresh.status === "not-found") {
        setError(t("runDialog.missing"))
        return
      }
      if (fresh.status === "source-unavailable") {
        setError(
          tPlaybook("notRunnable", { skillId: fresh.workflow.derivedFrom?.skillId ?? workflow.id })
        )
        return
      }
      if (fresh.dormant.length > 0) {
        setError(tPlaybook("dormantNotRunnable", { count: fresh.dormant.length }))
        return
      }
      const current = fresh.workflow
      const trigger: TriggerEvent = {
        workflowId: current.id,
        kind: "trigger.manual",
        payload: parsed.value,
        originAt: Date.now(),
      }
      let receipt: WorkflowAdmissionReceipt | undefined
      if (effectiveEnv === "staging") {
        let notifyAdmitted!: (runId: string) => void
        const admitted = new Promise<string>((resolve) => {
          notifyAdmitted = resolve
        })
        const executionPromise = executeDeployedWorkflow({
          workflowId: current.id,
          environment: "staging",
          entrypoint: "desktop",
          caller: "workflow-library-ui",
          triggerKind: "trigger.manual",
          payload: parsed.value,
          triggeredBy: { source: "desktop" },
          onAdmitted: (runId) => {
            receipt = { kind: "run", runId }
            notifyAdmitted(runId)
          },
        })
        await Promise.race([
          admitted,
          executionPromise.then((res) => {
            if (!receipt && res?.runId) receipt = { kind: "run", runId: res.runId }
          }),
        ])
        void executionPromise.catch(() => undefined)
      } else if (current.published?.deploymentId) {
        await dispatchTrigger(trigger, {
          triggeredBy: { source: "desktop" },
          onAdmitted: (admitted) => {
            receipt = admitted
          },
        })
      } else {
        // Draft previews stay local; only immutable published artifacts are placeable.
        let notifyPersisted!: (runId: string) => void
        const persisted = new Promise<string>((resolve) => {
          notifyPersisted = resolve
        })
        const runPromise = runWorkflow({
          workflow: current,
          trigger,
          triggeredBy: { source: "desktop" },
          onPersisted: (runId) => {
            receipt = { kind: "run", runId }
            notifyPersisted(runId)
          },
        })
        await Promise.race([
          persisted,
          runPromise.then((res) => {
            if (!receipt && res?.runId) receipt = { kind: "run", runId: res.runId }
          }),
        ])
        void runPromise.catch(() => undefined)
      }
      if (receipt?.kind === "handoff") {
        toast.success(t("runHandedOff", { target: receipt.targetRef }))
      } else if (receipt?.kind === "run") {
        const href = workflowRunHref(current.id, receipt.runId)
        toast.success(t("runStarted"), {
          action: { label: t("openRun"), onClick: () => router.push(href) },
        })
      } else {
        toast.success(t("runStarted"))
      }
      onOpenChange(false)
      setPayloadText("")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("runDialog.invalidJson"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="workflow-run-dialog">
        <DialogHeader>
          <DialogTitle>{t("runDialog.title", { name: workflow.name })}</DialogTitle>
          <DialogDescription>{t("runDialog.description")}</DialogDescription>
        </DialogHeader>
        {hasStaging ? (
          <div className="space-y-1.5">
            <Label htmlFor="workflow-run-environment">{t("runDialog.environmentLabel")}</Label>
            <Select
              value={effectiveEnv === "staging" ? "staging" : "production"}
              onValueChange={(value) => setSelectedEnv(value as "production" | "staging")}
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
          {effectiveEnv === "staging"
            ? t("runDialog.modeStaging", {
                version: stagingDeployment?.versionId ?? "",
              })
            : isPublished
              ? t("runDialog.modePublished", {
                  version: workflow.published?.versionId ?? workflow.published?.deploymentId ?? "",
                })
              : t("runDialog.modeDraft")}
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
          <Button onClick={handleRun} disabled={busy} data-testid="workflow-run-submit">
            <PlayIcon className="mr-1 size-4" />
            {effectiveEnv === "staging"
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
