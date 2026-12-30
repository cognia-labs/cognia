"use client"

/**
 * Unified cross-workflow Approvals Operations View (Gap 6).
 *
 * Aggregates pending and historical `approval` and `risk_gate` waitpoints
 * across every workflow, surfaces KPI counts (pending, expiring soon, risk
 * gates, decided today), supports multi-facet filtering & search, lets
 * operators approve/reject directly with compare-and-set error handling, and
 * deep-links to both the Run Detail and Workflow Editor.
 */

import { useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ArrowLeftIcon,
  CheckCircle2Icon,
  ClockAlertIcon,
  ExternalLinkIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  XCircleIcon,
} from "lucide-react"
import { FeaturePageHeader } from "@/components/feature-shell/feature-page-header"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import {
  listWorkflowApprovalRecords,
  summarizeWorkflowApprovals,
  type ApprovalKind,
  type WorkflowApprovalRecord,
} from "@/lib/workflow/runtime/approval-operations"
import {
  respondToApproval,
  subscribePendingApprovals,
  type ApprovalDecision,
} from "@/lib/workflow/runtime/approval-registry"
import { workflowRunHref } from "@/lib/workflow/runs/run-href"
import { RefusedTargets } from "./workflow-targets"
import type { WorkflowWaitpointStatus } from "@cognia/plugin-contract/types/workflow/waitpoint"

function statusBadgeVariant(
  status: WorkflowWaitpointStatus
): "default" | "secondary" | "destructive" | "outline" {
  if (status === "pending") return "default"
  if (status === "rejected" || status === "timed_out") return "destructive"
  if (status === "resolved") return "secondary"
  return "outline"
}

export function WorkflowApprovalsOpsView() {
  const t = useTranslations("workflows.approvals")
  const [statusFilter, setStatusFilter] = useState<WorkflowWaitpointStatus | "all">("pending")
  const [kindFilter, setKindFilter] = useState<ApprovalKind | "all">("all")
  const [workflowFilter, setWorkflowFilter] = useState<string>("all")
  const [query, setQuery] = useState("")
  const [refreshTick, setRefreshTick] = useState(0)
  const [busyId, setBusyId] = useState<string | null>(null)

  useEffect(() => {
    return subscribePendingApprovals(() => setRefreshTick((n) => n + 1))
  }, [])

  // Query all records once per reactive change so KPI cards and workflow filter
  // options stay consistent while client-side facet filtering stays instant.
  const allRecords = useLiveQuery(
    () => listWorkflowApprovalRecords({ status: "all", kind: "all", workflowId: "all" }),
    [refreshTick]
  )

  const summary = useMemo(() => summarizeWorkflowApprovals(allRecords ?? []), [allRecords])

  const workflowOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const row of allRecords ?? []) {
      if (!map.has(row.workflowId)) map.set(row.workflowId, row.workflowName)
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [allRecords])

  const visible = useMemo(() => {
    if (!allRecords) return undefined
    const q = query.trim().toLocaleLowerCase()
    return allRecords.filter((record) => {
      if (statusFilter !== "all" && record.status !== statusFilter) return false
      if (kindFilter !== "all" && record.kind !== kindFilter) return false
      if (workflowFilter !== "all" && record.workflowId !== workflowFilter) return false
      if (q) {
        const hay = [
          record.title,
          record.message ?? "",
          record.workflowName,
          record.workflowId,
          record.runId,
          record.stepId,
          record.id,
        ]
          .join(" ")
          .toLocaleLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [allRecords, statusFilter, kindFilter, workflowFilter, query])

  const handleDecision = async (record: WorkflowApprovalRecord, decision: ApprovalDecision) => {
    if (busyId) return
    setBusyId(record.id)
    try {
      const result = await respondToApproval(record.id, {
        decision,
        respondedBy: "desktop-approvals-ops",
      })
      if (result.ok) {
        toast.success(decision === "approved" ? t("toast.approved") : t("toast.rejected"))
      } else if (result.reason === "expired") {
        toast.error(t("toast.expired"))
      } else if (result.reason === "already-decided") {
        toast.info(t("toast.alreadyDecided"))
      } else {
        toast.error(t("toast.notFound"))
      }
      setRefreshTick((n) => n + 1)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("toast.failed"))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="flex h-full flex-col" data-testid="workflow-approvals-ops">
      <FeaturePageHeader
        icon={<ShieldCheckIcon />}
        title={t("title")}
        description={t("subtitle")}
        context={
          <Button asChild size="sm" variant="ghost">
            <Link href="/workflows">
              <ArrowLeftIcon className="mr-1.5 size-4" aria-hidden="true" />
              {t("backToWorkflows")}
            </Link>
          </Button>
        }
      />

      <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
        {/* KPI summary strip */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="approvals-kpi-strip">
          <Card>
            <CardContent className="p-3">
              <p className="text-xs text-muted-foreground">{t("kpi.pending")}</p>
              <p
                className="text-2xl font-semibold tabular-nums"
                data-testid="approvals-kpi-pending"
              >
                {summary.pending}
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-3">
              <p className="text-xs text-muted-foreground">{t("kpi.expiringSoon")}</p>
              <p
                className="text-2xl font-semibold tabular-nums text-amber-600 dark:text-amber-400"
                data-testid="approvals-kpi-expiring"
              >
                {summary.expiringSoon}
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-3">
              <p className="text-xs text-muted-foreground">{t("kpi.riskGates")}</p>
              <p className="text-2xl font-semibold tabular-nums" data-testid="approvals-kpi-risk">
                {summary.riskGates}
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-3">
              <p className="text-xs text-muted-foreground">{t("kpi.decidedToday")}</p>
              <p
                className="text-2xl font-semibold tabular-nums"
                data-testid="approvals-kpi-decided"
              >
                {summary.decidedToday}
              </p>
            </CardContent>
          </Card>
        </div>

        <RefusedTargets />

        {/* Multi-facet filter bar */}
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("filters.searchPlaceholder")}
            aria-label={t("filters.search")}
            className="w-full sm:w-64"
            data-testid="approvals-search"
          />
          <Select
            value={statusFilter}
            onValueChange={(v) => setStatusFilter(v as WorkflowWaitpointStatus | "all")}
          >
            <SelectTrigger className="w-36" data-testid="approvals-filter-status">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="pending">{t("status.pending")}</SelectItem>
              <SelectItem value="resolved">{t("status.resolved")}</SelectItem>
              <SelectItem value="rejected">{t("status.rejected")}</SelectItem>
              <SelectItem value="timed_out">{t("status.timed_out")}</SelectItem>
              <SelectItem value="cancelled">{t("status.cancelled")}</SelectItem>
              <SelectItem value="all">{t("filters.allStatuses")}</SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={kindFilter}
            onValueChange={(v) => setKindFilter(v as ApprovalKind | "all")}
          >
            <SelectTrigger className="w-36" data-testid="approvals-filter-kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("filters.allKinds")}</SelectItem>
              <SelectItem value="approval">{t("kind.approval")}</SelectItem>
              <SelectItem value="risk_gate">{t("kind.risk_gate")}</SelectItem>
            </SelectContent>
          </Select>
          <Select value={workflowFilter} onValueChange={setWorkflowFilter}>
            <SelectTrigger className="w-48" data-testid="approvals-filter-workflow">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("filters.allWorkflows")}</SelectItem>
              {workflowOptions.map(([id, name]) => (
                <SelectItem key={id} value={id}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {/* Approval queue list */}
        {visible === undefined ? (
          <div className="space-y-2">
            {Array.from({ length: 3 }).map((_, idx) => (
              <Skeleton key={idx} className="h-20 w-full" />
            ))}
          </div>
        ) : visible.length === 0 ? (
          <Empty className="mx-auto max-w-md py-12" data-testid="approvals-empty">
            <EmptyHeader>
              <EmptyMedia>
                <ShieldCheckIcon className="size-8" aria-hidden="true" />
              </EmptyMedia>
            </EmptyHeader>
            <EmptyTitle>{t("empty.title")}</EmptyTitle>
            <EmptyDescription>{t("empty.description")}</EmptyDescription>
          </Empty>
        ) : (
          <div className="space-y-2.5" data-testid="approvals-list">
            {visible.map((record) => {
              const isPending = record.status === "pending"
              const isBusy = busyId === record.id
              return (
                <Card key={record.id} data-testid={`approval-row-${record.id}`}>
                  <CardContent className="flex flex-wrap items-start justify-between gap-3 p-4">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-sm">{record.title}</span>
                        <Badge variant={statusBadgeVariant(record.status)} className="text-[10px]">
                          {t(`status.${record.status}`)}
                        </Badge>
                        <Badge variant="outline" className="text-[10px]">
                          {record.kind === "risk_gate" ? (
                            <ShieldAlertIcon className="mr-1 size-3" aria-hidden="true" />
                          ) : null}
                          {t(`kind.${record.kind}`)}
                        </Badge>
                        {record.urgency === "expiring-soon" || record.urgency === "expired" ? (
                          <Badge variant="destructive" className="text-[10px]">
                            <ClockAlertIcon className="mr-1 size-3" aria-hidden="true" />
                            {record.urgency === "expired"
                              ? t("urgency.expired")
                              : t("urgency.expiringSoon")}
                          </Badge>
                        ) : null}
                      </div>
                      {record.message ? (
                        <div
                          role="region"
                          aria-label={record.title}
                          tabIndex={0}
                          className="max-h-[min(50dvh,32rem)] min-w-0 select-text overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-muted/40 p-2 font-mono text-xs leading-relaxed focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {record.message}
                        </div>
                      ) : null}
                      <p className="text-xs text-muted-foreground">
                        {t("rowMeta", {
                          workflow: record.workflowName,
                          step: record.stepId,
                          requestedAt: new Date(record.createdAt).toLocaleString(),
                        })}
                        {record.expiresAt !== undefined
                          ? ` · ${t("expiresAt", { date: new Date(record.expiresAt).toLocaleString() })}`
                          : ""}
                      </p>
                      {record.resolution ? (
                        <p className="text-xs text-muted-foreground">
                          {t("resolvedMeta", {
                            outcome: record.resolution.outcome,
                            actor: record.resolution.respondedBy ?? t("systemActor"),
                          })}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {isPending ? (
                        <>
                          <Button
                            size="sm"
                            disabled={isBusy}
                            onClick={() => void handleDecision(record, "approved")}
                            data-testid={`approval-approve-${record.id}`}
                          >
                            <CheckCircle2Icon className="mr-1 size-3.5" aria-hidden="true" />
                            {t("actions.approve")}
                          </Button>
                          <Button
                            size="sm"
                            variant="destructive"
                            disabled={isBusy}
                            onClick={() => void handleDecision(record, "rejected")}
                            data-testid={`approval-reject-${record.id}`}
                          >
                            <XCircleIcon className="mr-1 size-3.5" aria-hidden="true" />
                            {t("actions.reject")}
                          </Button>
                        </>
                      ) : null}
                      <Button asChild size="sm" variant="outline">
                        <Link
                          href={workflowRunHref(record.workflowId, record.runId)}
                          data-testid={`approval-open-run-${record.id}`}
                        >
                          <ExternalLinkIcon className="mr-1 size-3.5" aria-hidden="true" />
                          {t("actions.openRun")}
                        </Link>
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
