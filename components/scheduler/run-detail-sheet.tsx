"use client"

/**
 * One run, in full (ADR-0179 §8).
 *
 * Still a Sheet, opened by `?run=`. The header now says which item the run
 * belongs to and opens it, and walks to the previous or next run in the
 * list the caller is showing. Durations are human, artifact links sit in
 * the header where they are reached first, and a plugin run's progress
 * fraction is shown when the executor reported one.
 */

import { safeStringify } from "@/lib/utils/common-helpers"
import { Surface } from "@/components/surface/surface"
import { useState } from "react"
import { useTranslations } from "next-intl"
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  RefreshCwIcon,
  SquareIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Progress } from "@/components/ui/progress"
import { FactList, FactRow } from "@/components/surface/fact-list"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { formatDuration } from "@/lib/scheduler/format-utils"
import { runApprovalRequest, type UnifiedExecutionRun } from "@/types/scheduler/unified-runs"

import { useAcknowledgeRun } from "@/hooks/use-acknowledge-run"
import { useSettledDelivery } from "@/hooks/scheduler/use-settled-delivery"
import { scheduledRunWorkKey } from "@/lib/island/work-keys"
import { KindIcon } from "./kind-visuals"
import { RunArtifactLinks } from "./run-artifact-links"
import { RunOutcomePill, useTerminalReasonLabel } from "./run-row"
import { RunPhaseBreakdown } from "./run-phase-breakdown"

/**
 * Payload / result dumps are arbitrarily large. Bounded height + in-place
 * scrolling keeps one big blob from turning the sheet into an endless scroll.
 */
const PRE_BLOCK =
  "max-h-64 overflow-auto break-words whitespace-pre-wrap rounded bg-muted px-3 py-2 text-[11px] font-mono text-muted-foreground"

const LOG_LEVEL_CLASS: Record<
  UnifiedExecutionRun["logs"] extends (infer L)[] | undefined
    ? L extends { level: infer V }
      ? V & string
      : never
    : never,
  string
> = {
  debug: "text-muted-foreground",
  info: "text-blue-500",
  warn: "text-yellow-500",
  error: "text-red-500",
}

export interface RunDetailSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  run: UnifiedExecutionRun | null
  /** The list the run came from, for previous / next. */
  runs?: readonly UnifiedExecutionRun[]
  onNavigate?: (run: UnifiedExecutionRun) => void
  onOpenItem?: (unifiedId: string) => void
  onOpenSession?: (sessionId: string) => void
  /**
   * Stop a running run. The list row had a Stop; the sheet opened on that same
   * running run had none, so the place a user reads a run's progress was the
   * one place it could not be stopped.
   */
  onCancelRun?: (run: UnifiedExecutionRun) => void
  /**
   * Resend notifications for a settled run without re-executing the task.
   * Shown in the delivery ledger so failed notifications can be retried independently.
   */
  onResendNotification?: (run: UnifiedExecutionRun) => Promise<void> | void
}

/**
 * A plugin executor's last reported progress. `reportTaskProgress` persists
 * each report as a log row whose `data.kind` is `"progress"`; the unified
 * run keeps the message but not `data`, so the fraction is read back from
 * the newest such line's leading percentage.
 */
export function runProgressFraction(run: UnifiedExecutionRun): number | null {
  if (!run.logs) return null
  for (let index = run.logs.length - 1; index >= 0; index -= 1) {
    const match = /^(\d{1,3})%/.exec(run.logs[index].message)
    if (match) {
      const fraction = Number(match[1]) / 100
      if (fraction >= 0 && fraction <= 1) return fraction
    }
  }
  return null
}

export function RunDetailSheet({
  open,
  onOpenChange,
  run,
  runs = [],
  onNavigate,
  onOpenItem,
  onOpenSession,
  onCancelRun,
  onResendNotification,
}: RunDetailSheetProps) {
  const t = useTranslations("scheduler")
  const tSheet = useTranslations("scheduler.runSheet")
  const tApproval = useTranslations("scheduler.approval")
  const tDelivery = useTranslations("scheduler.delivery")
  const terminalReasonLabel = useTerminalReasonLabel()
  const [showLogs, setShowLogs] = useState(false)
  const [showStack, setShowStack] = useState(false)
  const [isResending, setIsResending] = useState(false)

  useAcknowledgeRun(open && run ? scheduledRunWorkKey(run) : null, run?.finishedAt)
  const delivery = useSettledDelivery(open ? run?.delivery : undefined, run?.kind)

  if (!run) return null
  const multipleEvents =
    delivery && new Set(delivery.channels.map((record) => record.eventType)).size > 1

  // A run that stopped for want of an approver keeps its session link and
  // result: the conversation is where the user sees what it was about to do.
  const approval = runApprovalRequest(run)
  const showResult =
    run.result !== undefined &&
    (run.status !== "failed" || approval !== null || run.acceptance === "pending")
  const index = runs.findIndex((candidate) => candidate.unifiedId === run.unifiedId)
  const previous = index > 0 ? runs[index - 1] : undefined
  const next = index >= 0 && index < runs.length - 1 ? runs[index + 1] : undefined
  const progress = run.status === "running" ? runProgressFraction(run) : null

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full overflow-hidden p-0 sm:max-w-[560px]"
        showCloseButton
      >
        <SheetHeader className="border-b px-5 pb-4 pt-5">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <SheetTitle className="flex min-w-0 items-center gap-2 text-base font-semibold">
                <KindIcon kind={run.kind} className="size-4 text-muted-foreground" />
                {onOpenItem ? (
                  <button
                    type="button"
                    onClick={() => onOpenItem(run.itemUnifiedId)}
                    className="min-w-0 truncate text-left underline-offset-2 hover:underline"
                    data-testid="run-sheet-open-item"
                  >
                    {run.itemName}
                  </button>
                ) : (
                  <span className="min-w-0 truncate">{run.itemName}</span>
                )}
              </SheetTitle>
              <SheetDescription className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                <RunOutcomePill run={run} />
                <span>{t(`kindFilter.${run.kind}`)}</span>
                {run.triggerSource ? (
                  <Badge
                    variant="outline"
                    className="h-4 rounded-pill px-1 text-[10px] font-normal"
                  >
                    {t(`triggerSources.${run.triggerSource}`)}
                  </Badge>
                ) : null}
              </SheetDescription>
            </div>
            {onNavigate && index >= 0 && runs.length > 1 ? (
              <div className="flex shrink-0 items-center gap-1 pe-8">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => previous && onNavigate(previous)}
                  disabled={!previous}
                  aria-label={tSheet("previous")}
                  data-testid="run-sheet-previous"
                >
                  <ChevronLeftIcon className="size-4" />
                </Button>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {tSheet("position", { index: index + 1, total: runs.length })}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => next && onNavigate(next)}
                  disabled={!next}
                  aria-label={tSheet("next")}
                  data-testid="run-sheet-next"
                >
                  <ChevronRightIcon className="size-4" />
                </Button>
              </div>
            ) : null}
          </div>
          {showResult ? (
            <RunArtifactLinks
              output={run.result}
              title={run.itemName}
              onOpenSession={onOpenSession}
            />
          ) : null}
        </SheetHeader>

        <div className="h-[calc(100%-6rem)] space-y-5 overflow-y-auto px-5 py-4 text-sm">
          {run.status === "running" && onCancelRun ? (
            <div className="flex items-center justify-between gap-3 rounded-md border border-dashed px-3 py-2">
              <p className="text-xs text-muted-foreground">{tSheet("runningNow")}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1.5 text-xs"
                onClick={() => onCancelRun(run)}
                data-testid="run-sheet-stop"
              >
                <SquareIcon className="size-3" aria-hidden="true" />
                {tSheet("stop")}
              </Button>
            </div>
          ) : null}

          {progress !== null ? (
            <section data-testid="run-sheet-progress">
              <Progress value={Math.round(progress * 100)} className="h-1.5" />
              <p className="mt-1 text-[11px] tabular-nums text-muted-foreground">
                {tSheet("progress", { percent: Math.round(progress * 100) })}
              </p>
            </section>
          ) : null}

          <section>
            <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              {t("timing")}
            </h3>
            <FactList>
              {run.scheduledFor !== undefined ? (
                <FactRow label={tSheet("scheduledFor")}>
                  <span data-testid="run-sheet-scheduled-for">
                    {new Date(run.scheduledFor).toLocaleString()}
                  </span>
                </FactRow>
              ) : null}
              <FactRow label={t("startedAt")}>{new Date(run.startedAt).toLocaleString()}</FactRow>
              <FactRow label={t("finishedAt")}>
                {run.finishedAt
                  ? new Date(run.finishedAt).toLocaleString()
                  : tSheet("stillRunning")}
              </FactRow>
              <FactRow label={t("duration")}>
                {run.status === "running" ? tSheet("stillRunning") : formatDuration(run.durationMs)}
              </FactRow>
              {run.terminalReason && run.terminalReason !== "completed" ? (
                <FactRow label={tSheet("outcomeReason")}>
                  <span data-testid="run-sheet-terminal-reason">
                    {terminalReasonLabel(run.terminalReason)}
                  </span>
                </FactRow>
              ) : null}
            </FactList>
            {run.phases && run.phases.length > 0 ? <RunPhaseBreakdown phases={run.phases} /> : null}
          </section>

          {delivery ? (
            <section data-testid="run-sheet-delivery">
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {tDelivery("sectionTitle")}
                  </h3>
                  <Badge
                    variant={
                      delivery.status === "failed" || delivery.status === "partial"
                        ? "destructive"
                        : "outline"
                    }
                    className="h-4 rounded-pill px-1.5 text-[10px] font-normal"
                    data-testid="run-sheet-delivery-status"
                  >
                    {tDelivery(`statuses.${delivery.status}`)}
                  </Badge>
                </div>
                {onResendNotification &&
                run.status !== "running" &&
                delivery.channels.some(
                  (record) => record.status === "failed" && record.channel !== "none"
                ) ? (
                  <Button
                    type="button"
                    size="xs"
                    className="h-6 gap-1 px-2 text-[11px]"
                    disabled={isResending}
                    onClick={async () => {
                      setIsResending(true)
                      try {
                        await onResendNotification(run)
                      } finally {
                        setIsResending(false)
                      }
                    }}
                    data-testid="run-sheet-resend-notification"
                  >
                    <RefreshCwIcon
                      className={isResending ? "size-3 animate-spin" : "size-3"}
                      aria-hidden="true"
                    />
                    {isResending ? tDelivery("resending") : tDelivery("retryFailedChannels")}
                  </Button>
                ) : null}
              </div>
              <FactList>
                {delivery.channels.map((record) => (
                  <FactRow
                    key={JSON.stringify([record.eventType, record.channel, record.targetId])}
                    label={
                      multipleEvents
                        ? tDelivery("eventChannel", {
                            event: tDelivery(`events.${record.eventType}`),
                            channel: tDelivery(`channels.${record.channel}`),
                          })
                        : tDelivery(`channels.${record.channel}`)
                    }
                  >
                    <div
                      className="space-y-0.5 text-xs"
                      data-testid={`run-sheet-delivery-channel-${record.channel}`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span>{tDelivery(`channelStatuses.${record.status}`)}</span>
                        {record.attempts > 0 ? (
                          <span className="text-[11px] text-muted-foreground">
                            {tDelivery("attempts", { count: record.attempts })}
                          </span>
                        ) : null}
                        {record.httpStatus !== undefined ? (
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {/* i18n-exempt: standard HTTP status code format */}
                            {`HTTP ${record.httpStatus}`}
                          </span>
                        ) : null}
                      </div>
                      {record.error ? (
                        <p className="text-[11px] text-red-600 dark:text-red-400">{record.error}</p>
                      ) : record.reason ? (
                        <p className="text-[11px] text-muted-foreground">
                          {tDelivery(`reasons.${record.reason}`)}
                        </p>
                      ) : null}
                    </div>
                  </FactRow>
                ))}
                {delivery.resendCount && delivery.resendCount > 0 ? (
                  <FactRow label={tDelivery("resendCount")}>{String(delivery.resendCount)}</FactRow>
                ) : null}
              </FactList>
            </section>
          ) : null}

          {run.payload !== undefined ? (
            <section>
              <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {t("triggerPayload")}
              </h3>
              <pre className={PRE_BLOCK} data-testid="run-sheet-payload">
                {safeStringify(run.payload)}
              </pre>
            </section>
          ) : null}

          {run.acceptance === "pending" ? (
            <Surface asChild>
              <section
                className="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 text-xs"
                data-testid="run-sheet-acceptance"
              >
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-400">
                  {tApproval("acceptancePill")}
                </h3>
                <p className="mt-1 text-muted-foreground">{tApproval("acceptance")}</p>
              </section>
            </Surface>
          ) : null}

          {approval ? (
            <Surface asChild>
              <section
                className="space-y-3 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 text-xs"
                data-testid="run-sheet-approval"
              >
                <div>
                  <h3 className="text-[11px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-400">
                    {tApproval(approval.awaitsAnswer ? "answerTitle" : "sheetTitle")}
                  </h3>
                  <p className="mt-1 text-muted-foreground">
                    {tApproval(approval.awaitsAnswer ? "answerBody" : "sheetBody")}
                  </p>
                  {approval.tools.length === 0 &&
                  approval.untrustedRoots.length === 0 &&
                  run.error?.message ? (
                    <p className="mt-1 font-mono text-[11px]">{run.error.message}</p>
                  ) : null}
                </div>
                {approval.tools.length > 0 ? (
                  <div data-testid="run-sheet-approval-tools">
                    <p className="font-medium">{tApproval("deniedTools")}</p>
                    <p className="mt-0.5 font-mono text-[11px]">{approval.tools.join(", ")}</p>
                    <p className="mt-0.5 text-muted-foreground">{tApproval("hintTools")}</p>
                  </div>
                ) : null}
                {approval.untrustedRoots.length > 0 ? (
                  <div data-testid="run-sheet-approval-roots">
                    <p className="font-medium">
                      {approval.unverified
                        ? tApproval("unverifiedRoots")
                        : tApproval("untrustedRoots")}
                    </p>
                    <ul className="mt-0.5 font-mono text-[11px]">
                      {approval.untrustedRoots.map((root) => (
                        <li key={root} className="break-all">
                          {root}
                        </li>
                      ))}
                    </ul>
                    <p className="mt-0.5 text-muted-foreground">{tApproval("hintTrust")}</p>
                  </div>
                ) : null}
              </section>
            </Surface>
          ) : null}

          {showResult ? (
            <section>
              <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {t("result")}
              </h3>
              <pre className={PRE_BLOCK} data-testid="run-sheet-result">
                {safeStringify(run.result)}
              </pre>
            </section>
          ) : null}

          {run.error && !approval && run.acceptance !== "pending" ? (
            <section data-testid="run-sheet-error">
              <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-red-600 dark:text-red-400">
                {t("error")}
              </h3>
              <p className="rounded border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs">
                {run.error.message}
                {run.error.code ? (
                  <span className="ml-2 font-mono text-[11px] text-muted-foreground">
                    {run.error.code}
                  </span>
                ) : null}
              </p>
              {run.error.stack ? (
                <Collapsible
                  open={showStack}
                  onOpenChange={setShowStack}
                  className="mt-2"
                  data-testid="run-sheet-stack"
                >
                  <CollapsibleTrigger asChild>
                    <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs">
                      <ChevronDownIcon className={showStack ? "size-3.5 rotate-180" : "size-3.5"} />
                      {t("stackTrace")}
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <pre className={PRE_BLOCK}>{run.error.stack}</pre>
                  </CollapsibleContent>
                </Collapsible>
              ) : null}
            </section>
          ) : null}

          {run.logs && run.logs.length > 0 ? (
            <Collapsible open={showLogs} onOpenChange={setShowLogs}>
              <CollapsibleTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1 px-2 text-xs"
                  data-testid="run-sheet-logs-toggle"
                >
                  <ChevronDownIcon className={showLogs ? "size-3.5 rotate-180" : "size-3.5"} />
                  {t("logs")} ({run.logs.length})
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <ol className={PRE_BLOCK} data-testid="run-sheet-logs">
                  {run.logs.map((log, i) => (
                    <li key={`${log.ts}-${i}`} className="whitespace-pre-wrap">
                      <span className="text-muted-foreground/70">
                        {new Date(log.ts).toLocaleTimeString()}
                      </span>{" "}
                      <span className={`uppercase ${LOG_LEVEL_CLASS[log.level]}`}>{log.level}</span>{" "}
                      {log.message}
                    </li>
                  ))}
                </ol>
              </CollapsibleContent>
            </Collapsible>
          ) : null}

          <div className="flex justify-end pt-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t("close")}
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  )
}
