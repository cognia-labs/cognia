"use client"

/**
 * WorkflowPublishSection — publish a workflow as a typed callable unit.
 *
 * Publishing reads the SAVED workflow from Dexie, derives the interface from
 * the `trigger.manual` input schema + `io.output` output schema, stamps
 * `workflow.published`, and registers a `kind:"workflow"` skill that exposes
 * the graph as the `wf_run_workflow_typed` tool. Unpublishing reverses both.
 *
 * What gets published is exactly what the editor shows: unsaved edits are saved
 * first (`saveDraft`), nothing is published when an edit lands while that save
 * is in flight, and publishing names the revision the editor holds, so a
 * version saved elsewhere meanwhile is refused instead of published unseen. The
 * publish gate (`assertWorkflowPublishable`) refuses graphs the Problems panel
 * reports errors for; the refusal is shown here and opens that panel.
 *
 * A publication stands once it is committed. Triggers that could not be
 * registered for it are reported next to it, with a retry of just that.
 *
 * Version history stays available after unpublishing: the versions are kept,
 * and viewing, exporting or restoring one to the draft does not need an active
 * deployment. A version that was in production can be put back; any other one
 * is promoted, which holds it to the promotion gate.
 */

import { lazy, Suspense, useEffect, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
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
  promoteWorkflowVersion,
  publishWorkflow,
  publishWorkflowToStaging,
  registerDeployedTriggers,
  rollbackWorkflow,
  unpublishWorkflow,
} from "@/lib/workflow/publish/publish-workflow"
import { WORKFLOW_EVAL_FAILURES, workflowEvaluation } from "@/lib/workflow/quality/deployment-gate"
import { isWorkflowPublishBlockedError } from "@/lib/workflow/publish/publish-validation"
import {
  hasBeenInProduction,
  WorkflowPublicationChangedError,
  type DraftRevisionStep,
} from "@/lib/workflow/publish/publication-lifecycle"
import { WorkflowSaveConflictError } from "@/lib/workflow/publish/save-conflict-error"
import type { WorkflowTriggerProjectionResult } from "@/lib/workflow/runtime/reconcile-trigger-registrations"
import { workflowWriteAuthority } from "@/lib/workflow/remote/write-authority"
import {
  evaluateWorkflowPromotionPreflight,
  isWorkflowPromotionBlockedError,
  type PreflightCheckStatus,
  type WorkflowPromotionPreflightReport,
} from "@/lib/workflow/publish/promotion-preflight"
import { getWorkflow } from "@/lib/db/workflows"
import {
  getWorkflowDeployment,
  getWorkflowVersion,
  listWorkflowVersionPage,
} from "@/lib/db/workflow-deployments"
import {
  deleteWorkflowVersion,
  exportWorkflowVersion,
  getWorkflowVersionDetails,
  restoreWorkflowVersionToDraft,
  type WorkflowVersionDetails,
} from "@/lib/workflow/versioning/version-workbench"
import type { WorkflowPromotionGatePolicy } from "@/types/workflow/host-fields"
import type {
  VisualWorkflow,
  WorkflowInterface,
  WorkflowPublication,
} from "@cognia/plugin-contract/types/workflow/visual"

import { VersionTargets } from "@/components/workflow/approvals/workflow-targets"
import { HostPublishSection } from "./host-publish-section"
import {
  EMPTY_VERSION_LABEL,
  PublishVersionFields,
  versionLabelOptions,
} from "./publish-version-fields"

const EvalDialog = lazy(async () => ({
  default: await (await workflowEvaluation()).loadDialog(),
}))

/** Versions shown at first, and added by "older versions". Each one holds a whole graph. */
const VERSION_PAGE = 20

function useVersionSequence(versionId: string | undefined): number | undefined {
  return useLiveQuery(
    async () => (versionId ? (await getWorkflowVersion(versionId))?.sequence : undefined),
    [versionId]
  )
}

function preflightBadgeVariant(
  status: PreflightCheckStatus
): "secondary" | "destructive" | "outline" {
  if (status === "fail") return "destructive"
  if (status === "pass") return "secondary"
  return "outline"
}

export function WorkflowPublishSection(props: WorkflowPublishSectionProps) {
  // The Host owns the workflow and its deployments; what this client holds is
  // a copy of the draft, and a version minted from it would run nowhere.
  return workflowWriteAuthority() === "host" ? (
    <HostPublishSection {...props} />
  ) : (
    <LocalPublishSection {...props} />
  )
}

interface WorkflowPublishSectionProps {
  workflowId: string
  published?: WorkflowPublication
  /** The editor holds edits the saved row does not have. */
  dirty?: boolean
  /** The definition the editor last loaded or saved. */
  savedWorkflow: VisualWorkflow
  /** The saved revision the editor holds. */
  savedAt?: number | null
  promotionGate?: WorkflowPromotionGatePolicy
  onPromotionGateChange?: (next: WorkflowPromotionGatePolicy) => void
  /** Persist the editor; reports the row written, and whether an edit landed during the write. */
  saveDraft?: () => Promise<{ editedDuringSave: boolean; workflow: VisualWorkflow }>
  onPublicationChange: (
    published: WorkflowPublication | undefined,
    workflowInterface: WorkflowInterface | undefined,
    draft?: DraftRevisionStep
  ) => void
  onDraftRestored?: (workflow: VisualWorkflow) => void
  /** Show the latest saved workflow in place of what the editor holds. */
  onReload?: () => Promise<void>
  /** The publish gate refused the graph; the host shows where. */
  onPublishBlocked?: () => void
}

function LocalPublishSection({
  workflowId,
  published,
  dirty = false,
  savedAt,
  promotionGate,
  onPromotionGateChange,
  saveDraft,
  onPublicationChange,
  onDraftRestored,
  onReload,
  onPublishBlocked,
}: WorkflowPublishSectionProps) {
  const t = useTranslations("workflowEditor.settings.publish")
  const evalT = useTranslations("eval.runConfig")
  const failureText = useTranslations("evalRepair.workflow")
  function localizedReason(reason: string) {
    const key = (
      Object.keys(WORKFLOW_EVAL_FAILURES) as (keyof typeof WORKFLOW_EVAL_FAILURES)[]
    ).find((id) => WORKFLOW_EVAL_FAILURES[id] === reason)
    return key ? failureText(key) : reason
  }
  const [evalOpen, setEvalOpen] = useState(false)
  const [evalRevision, setEvalRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedElsewhere, setSavedElsewhere] = useState(false)
  const [triggerFailure, setTriggerFailure] = useState<string | null>(null)
  const [label, setLabel] = useState(EMPTY_VERSION_LABEL)
  const [filter, setFilter] = useState("")
  const [details, setDetails] = useState<WorkflowVersionDetails | null>(null)
  const [checked, setChecked] = useState<{
    key: string
    report: WorkflowPromotionPreflightReport
  } | null>(null)
  const deployment = useLiveQuery(
    () => getWorkflowDeployment(workflowId, "production"),
    [workflowId]
  )
  const stagingDeployment = useLiveQuery(
    () => getWorkflowDeployment(workflowId, "staging"),
    [workflowId]
  )
  const [shownVersions, setShownVersions] = useState(VERSION_PAGE)
  const history = useLiveQuery(
    () => listWorkflowVersionPage(workflowId, { limit: shownVersions, text: filter }),
    [workflowId, shownVersions, filter]
  )
  const productionSequence = useVersionSequence(deployment?.versionId)

  const stagingVersionId =
    stagingDeployment?.status === "active" ? stagingDeployment.versionId : undefined
  const stagingSequence = useVersionSequence(stagingVersionId)
  // What the verdict on screen depends on. One reached for anything else says
  // nothing about the next promotion and is not shown.
  const checkKey = JSON.stringify([
    workflowId,
    stagingVersionId ?? savedAt ?? null,
    promotionGate ?? {},
    evalRevision,
  ])
  const preflight = checked?.key === checkKey ? checked.report : null
  const setPreflight = (report: WorkflowPromotionPreflightReport) =>
    setChecked({ key: checkKey, report })

  useEffect(() => {
    let cancelled = false
    const run = async () => {
      const candidateVersion = stagingVersionId
        ? await getWorkflowVersion(stagingVersionId)
        : undefined
      const workflow = candidateVersion?.definition ?? (await getWorkflow(workflowId))
      if (!workflow || cancelled) return
      const report = await evaluateWorkflowPromotionPreflight({
        workflow,
        versionId: candidateVersion?.id,
        targetEnvironment: "production",
        policy: promotionGate ?? workflow.settings.promotionGate,
      })
      if (!cancelled) setChecked({ key: checkKey, report })
    }
    void run().catch(() => {
      if (!cancelled) setChecked(null)
    })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- checkKey serializes the rest stably
  }, [checkKey])

  /** Show a failure; a publish-gate refusal gets its own copy and the panel. */
  const showFailure = (e: unknown) => {
    if (e instanceof WorkflowSaveConflictError) {
      setSavedElsewhere(true)
      return
    }
    if (e instanceof WorkflowPublicationChangedError) {
      setError(t("publicationChanged"))
      return
    }
    if (isWorkflowPublishBlockedError(e)) {
      setError(t("blockedByProblems", { count: e.problems.length }))
      onPublishBlocked?.()
      return
    }
    if (isWorkflowPromotionBlockedError(e)) {
      setPreflight(e.report)
      setError(
        t("promotionBlocked", { reasons: e.report.blockingReasons.map(localizedReason).join("; ") })
      )
      if (e.report.checks.graph.status === "fail") onPublishBlocked?.()
      return
    }
    setError(e instanceof Error ? e.message : String(e))
  }

  /** Run one publication change, one at a time, and report how it went. */
  const change = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    setSavedElsewhere(false)
    try {
      await action()
    } catch (e) {
      showFailure(e)
    } finally {
      setBusy(false)
    }
  }

  const applyPublication = (result: Awaited<ReturnType<typeof publishWorkflow>>, at: number) => {
    onPublicationChange(
      {
        at,
        toolName: result.toolName,
        versionId: result.versionId,
        deploymentId: result.deploymentId,
        deploymentRevision: result.deploymentRevision,
      },
      result.workflowInterface,
      result.draft
    )
    showTriggers(result.triggerRegistration)
  }

  const showTriggers = (outcome: WorkflowTriggerProjectionResult | undefined) =>
    setTriggerFailure(outcome && !outcome.ok ? outcome.error : null)

  /**
   * Work on what is on screen, never on another saved row: save first, stop
   * when the editor changed again while that save was writing, and name the
   * revision that is meant.
   */
  const withShownDraft = (action: (at: number, expectedUpdatedAt?: number) => Promise<void>) =>
    change(async () => {
      let expectedUpdatedAt = savedAt ?? undefined
      if (dirty && saveDraft) {
        const saved = await saveDraft()
        if (saved.editedDuringSave) {
          setError(t("changedWhileSaving"))
          return
        }
        expectedUpdatedAt = saved.workflow.updatedAt
      }
      await action(Date.now(), expectedUpdatedAt)
    })

  const versionOptions = (expectedUpdatedAt?: number) => ({
    ...versionLabelOptions(label),
    ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
  })

  const onPublishStaging = () =>
    withShownDraft(async (at, expectedUpdatedAt) => {
      await publishWorkflowToStaging(workflowId, at, versionOptions(expectedUpdatedAt))
      setLabel(EMPTY_VERSION_LABEL)
    })

  const onPublish = () =>
    withShownDraft(async (at, expectedUpdatedAt) => {
      applyPublication(await publishWorkflow(workflowId, at, versionOptions(expectedUpdatedAt)), at)
      setLabel(EMPTY_VERSION_LABEL)
    })

  // What a change of production was decided on. Another one is refused, and the
  // section, which follows the deployments, shows what is there now.
  const seenProduction = { productionRevision: deployment?.revision ?? 0 }

  /**
   * Put a version into production: one of the list, or the one shown in staging
   * while staging still has it. The gate it is held to is the draft's, so the
   * gate on screen is saved first.
   */
  const onPromote = (candidate: { versionId: string } | { stagingVersionId: string }) =>
    withShownDraft(async (at, expectedUpdatedAt) => {
      const result = await promoteWorkflowVersion(workflowId, at, {
        ...candidate,
        ...seenProduction,
        ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
      })
      applyPublication(result, at)
    })

  const onRetryTriggers = () =>
    change(async () => showTriggers(await registerDeployedTriggers(workflowId)))

  const onShowDetails = (versionId: string) =>
    change(async () => setDetails(await getWorkflowVersionDetails(workflowId, versionId)))

  const [pendingRestore, setPendingRestore] = useState<{
    workflowId: string
    versionId: string
    label: string
  } | null>(null)
  const activePendingRestore = pendingRestore?.workflowId === workflowId ? pendingRestore : null

  const confirmRestore = async () => {
    const target = activePendingRestore
    setPendingRestore(null)
    if (!target || target.workflowId !== workflowId) return
    await change(async () => {
      onDraftRestored?.(
        await restoreWorkflowVersionToDraft(workflowId, target.versionId, Date.now(), {
          expectedUpdatedAt: savedAt ?? undefined,
        })
      )
    })
  }

  const onExport = (versionId: string, sequence: number) =>
    change(async () => {
      const bundle = await exportWorkflowVersion(workflowId, versionId)
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" })
      )
      const anchor = document.createElement("a")
      anchor.href = url
      anchor.download = `workflow-${workflowId}-v${sequence}.json`
      anchor.click()
      URL.revokeObjectURL(url)
    })

  const onDelete = (versionId: string) =>
    change(async () => {
      await deleteWorkflowVersion(workflowId, versionId)
      setDetails(null)
    })

  const hasVersions = (history?.total ?? 0) > 0
  // Only an active production pointer has a "current" version; after
  // unpublishing, the disabled deployment still names the last one.
  const activeVersionId =
    published && deployment?.status === "active" ? deployment.versionId : undefined

  const onRollback = (versionId: string, at: number) =>
    change(async () =>
      applyPublication(await rollbackWorkflow(workflowId, versionId, at, seenProduction), at)
    )

  const onUnpublish = () =>
    change(async () => {
      const { draft, triggerRegistration } = await unpublishWorkflow(workflowId, seenProduction)
      onPublicationChange(undefined, undefined, draft)
      showTriggers(triggerRegistration)
    })

  return (
    <div className="space-y-2" data-testid="workflow-publish-section">
      <p className="text-[11px] text-muted-foreground">{t("hint")}</p>
      <PublishVersionFields value={label} onChange={setLabel} />
      {published ? (
        <div className="space-y-2">
          <p className="text-xs">
            {t("publishedAs")}{" "}
            <code className="rounded bg-muted px-1 py-0.5">{published.toolName}</code>
          </p>
          {deployment ? (
            <p className="text-[11px] text-muted-foreground" data-testid="deployment-summary">
              {t("deploymentSummary", {
                sequence: productionSequence ?? 0,
                revision: deployment.revision,
                status: deployment.status,
              })}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={onPublish} disabled={busy}>
              {t("republish")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void onPublishStaging()}
              disabled={busy}
              data-testid="workflow-publish-staging-button"
            >
              {t("publishStaging")}
            </Button>
            <Button size="sm" variant="ghost" onClick={onUnpublish} disabled={busy}>
              {t("unpublish")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          {hasVersions ? (
            <p className="text-[11px] text-muted-foreground" data-testid="workflow-not-published">
              {t("notPublished")}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={onPublish}
              disabled={busy}
              data-testid="workflow-publish-button"
            >
              {t("publish")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void onPublishStaging()}
              disabled={busy}
              data-testid="workflow-publish-staging-button"
            >
              {t("publishStaging")}
            </Button>
          </div>
        </div>
      )}
      <VersionTargets workflowId={workflowId} versionId={activeVersionId} />
      {stagingDeployment?.status === "active" ? (
        <div
          className="space-y-1.5 rounded border border-border bg-muted/30 p-2 text-[11px]"
          data-testid="workflow-staging-summary"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">
              {t("stagingSummary", {
                sequence: stagingSequence ?? 0,
                revision: stagingDeployment.revision,
              })}
            </span>
            <Button
              size="sm"
              className="h-6 px-2 text-[11px]"
              disabled={busy}
              onClick={() => void onPromote({ stagingVersionId: stagingDeployment.versionId })}
              data-testid="workflow-promote-staging-button"
            >
              {t("promoteToProduction")}
            </Button>
          </div>
          {promotionGate?.evalDatasetId && (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setEvalOpen((open) => !open)}
                aria-expanded={evalOpen}
              >
                {evalT("evalStaging")}
              </Button>
              {evalOpen && (
                <Suspense>
                  <EvalDialog
                    key={JSON.stringify([
                      stagingDeployment.versionId,
                      promotionGate.evalDatasetId,
                      promotionGate.evalSplit,
                    ])}
                    datasetId={promotionGate.evalDatasetId}
                    pinnedWorkflow={{
                      workflowId,
                      versionId: stagingDeployment.versionId,
                      split: promotionGate.evalSplit,
                    }}
                    onClose={() => setEvalOpen(false)}
                    onComplete={() => setEvalRevision((revision) => revision + 1)}
                  />
                </Suspense>
              )}
            </>
          )}
        </div>
      ) : null}
      {preflight ? (
        <div
          className="space-y-1.5 rounded border border-border/80 bg-muted/20 p-2 text-[11px]"
          data-testid="workflow-promotion-preflight"
        >
          <p className="font-medium">{t("preflight.title")}</p>
          <div className="flex flex-wrap gap-1.5">
            <Badge
              variant={preflightBadgeVariant(preflight.checks.graph.status)}
              className="text-[10px]"
            >
              {t("preflight.graph")}: {t(`preflight.status.${preflight.checks.graph.status}`)}
            </Badge>
            <Badge
              variant={preflightBadgeVariant(preflight.checks.eval.status)}
              className="text-[10px]"
            >
              {t("preflight.eval")}: {t(`preflight.status.${preflight.checks.eval.status}`)}
            </Badge>
            <Badge
              variant={preflightBadgeVariant(preflight.checks.host.status)}
              className="text-[10px]"
            >
              {t("preflight.host")}: {t(`preflight.status.${preflight.checks.host.status}`)}
            </Badge>
            <Badge
              variant={preflightBadgeVariant(preflight.checks.credentials.status)}
              className="text-[10px]"
            >
              {t("preflight.credentials")}:{" "}
              {t(`preflight.status.${preflight.checks.credentials.status}`)}
            </Badge>
          </div>
          {preflight.blockingReasons.length > 0 ? (
            <p className="text-destructive">{localizedReason(preflight.blockingReasons[0])}</p>
          ) : null}
        </div>
      ) : null}
      {onPromotionGateChange ? (
        <div
          className="space-y-1.5 rounded border border-border/60 p-2 text-[11px]"
          data-testid="workflow-promotion-gate-config"
        >
          <p className="font-medium">{t("promotionGate.title")}</p>
          <label>
            {evalT("evalDataset")}
            <Input
              value={promotionGate?.evalDatasetId ?? ""}
              onChange={(e) =>
                onPromotionGateChange({
                  ...promotionGate,
                  evalDatasetId: e.target.value.trim() || undefined,
                })
              }
            />
          </label>
          <label>
            {evalT("evalSplit")}
            <Input
              value={promotionGate?.evalSplit ?? ""}
              onChange={(e) =>
                onPromotionGateChange({ ...promotionGate, evalSplit: e.target.value || undefined })
              }
            />
          </label>
          <label className="flex items-center justify-between gap-2">
            <span>{t("promotionGate.requireEval")}</span>
            <Switch
              checked={Boolean(promotionGate?.requireEval)}
              onCheckedChange={(requireEval) =>
                onPromotionGateChange({ ...promotionGate, requireEval })
              }
              aria-label={t("promotionGate.requireEval")}
            />
          </label>
          <label className="flex items-center justify-between gap-2">
            <span>{t("promotionGate.requireHostReady")}</span>
            <Switch
              checked={Boolean(promotionGate?.requireHostReady)}
              onCheckedChange={(requireHostReady) =>
                onPromotionGateChange({ ...promotionGate, requireHostReady })
              }
              aria-label={t("promotionGate.requireHostReady")}
            />
          </label>
          <label className="flex items-center justify-between gap-2">
            <span>{t("promotionGate.requireCredentialsReady")}</span>
            <Switch
              checked={Boolean(promotionGate?.requireCredentialsReady)}
              onCheckedChange={(requireCredentialsReady) =>
                onPromotionGateChange({ ...promotionGate, requireCredentialsReady })
              }
              aria-label={t("promotionGate.requireCredentialsReady")}
            />
          </label>
        </div>
      ) : null}
      {hasVersions ? (
        <div className="space-y-1" data-testid="workflow-version-history">
          <p className="text-[11px] font-medium">{t("versionHistory")}</p>
          <Input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder={t("filterPlaceholder")}
            aria-label={t("filter")}
          />
          {history?.versions.map((version) => {
            const current = activeVersionId === version.id
            const inStaging = stagingVersionId === version.id
            const wasLive = hasBeenInProduction(deployment, version.id)
            return (
              <div key={version.id} className="space-y-1 rounded border px-2 py-1.5 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span>
                    {version.versionName ||
                      t("versionRow", {
                        sequence: version.sequence,
                        date: new Date(version.createdAt).toLocaleString(),
                      })}
                  </span>
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    {inStaging ? (
                      <Badge variant="outline" className="h-4 px-1 text-[10px]">
                        {t("stagingBadge")}
                      </Badge>
                    ) : null}
                    {current ? <span>{t("current")}</span> : null}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-[11px]"
                    disabled={busy}
                    onClick={() => void onShowDetails(version.id)}
                  >
                    {t("details")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-[11px]"
                    disabled={busy}
                    onClick={() =>
                      setPendingRestore({
                        workflowId,
                        versionId: version.id,
                        label:
                          version.versionName ||
                          t("unnamedVersion", { sequence: version.sequence }),
                      })
                    }
                  >
                    {t("restoreDraft")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-[11px]"
                    disabled={busy}
                    onClick={() => void onExport(version.id, version.sequence)}
                  >
                    {t("export")}
                  </Button>
                  {!current ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-[11px]"
                      disabled={busy}
                      onClick={() =>
                        void (wasLive
                          ? onRollback(version.id, Date.now())
                          : onPromote({ versionId: version.id }))
                      }
                    >
                      {published && wasLive ? t("rollback") : t("publishVersion")}
                    </Button>
                  ) : null}
                </div>
              </div>
            )
          })}
          {history?.versions.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">{t("noVersions")}</p>
          ) : null}
          {history?.more ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-6 w-full text-[11px]"
              onClick={() => setShownVersions((count) => count + VERSION_PAGE)}
              data-testid="workflow-older-versions"
            >
              {t("olderVersions")}
            </Button>
          ) : null}
          {details ? (
            <div
              className="space-y-1.5 rounded border bg-muted/30 p-2"
              data-testid="version-details"
            >
              <p className="font-medium">
                {details.version.versionName ||
                  t("unnamedVersion", { sequence: details.version.sequence })}
              </p>
              {details.version.releaseNotes ? <p>{details.version.releaseNotes}</p> : null}
              <p className="break-all text-muted-foreground">
                {t("digest", { digest: details.version.digest })}
              </p>
              <p className="text-muted-foreground">
                {t("versionComposition", {
                  nodes: details.version.definition.nodes.length,
                  dependencies: details.version.dependencyManifest.workflows.length,
                  secrets: details.version.configDefinition.secretRefs.length,
                })}
              </p>
              <p className="text-muted-foreground">
                {t("versionAuthor", {
                  author: details.version.createdBy || t("unknownAuthor"),
                  date: new Date(details.version.createdAt).toLocaleString(),
                })}
              </p>
              {details.deleteBlockers.length > 0 ? (
                <p className="text-muted-foreground">
                  {t("deleteBlocked", { reasons: details.deleteBlockers.join(", ") })}
                </p>
              ) : null}
              <Button
                size="sm"
                variant="destructive"
                className="h-7 text-[11px]"
                disabled={busy || !details.deletable}
                onClick={() => void onDelete(details.version.id)}
              >
                {t("deleteVersion")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {error ? <p className="text-[11px] text-destructive">{error}</p> : null}
      {savedElsewhere ? (
        <div role="alert" className="space-y-1.5" data-testid="workflow-publish-conflict">
          <p className="text-[11px] text-destructive">{t("savedElsewhere")}</p>
          {onReload ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void change(onReload)}
            >
              {t("reloadLatest")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {triggerFailure ? (
        <div role="alert" className="space-y-1.5" data-testid="workflow-publish-triggers-failed">
          <p className="text-[11px] text-destructive">
            {t("triggersNotRegistered", { error: triggerFailure })}
          </p>
          <Button size="sm" variant="outline" disabled={busy} onClick={onRetryTriggers}>
            {t("retryTriggers")}
          </Button>
        </div>
      ) : null}
      <AlertDialog
        open={activePendingRestore !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRestore(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("restoreConfirm.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {activePendingRestore
                ? dirty
                  ? t("restoreConfirm.dirtyDescription", { version: activePendingRestore.label })
                  : t("restoreConfirm.description", { version: activePendingRestore.label })
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("restoreConfirm.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void confirmRestore()}
              data-testid="workflow-confirm-restore-draft"
            >
              {t("restoreConfirm.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
