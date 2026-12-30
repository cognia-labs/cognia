"use client"

import { useEffect, useMemo, useState } from "react"
import { isUnsupportedSchedulerAction } from "@/lib/scheduler/scheduler-host-target"
import { backfillErrorKey, SchedulerApprovalCancelledError } from "@/lib/scheduler/errors"
import { diagnoseCommandError } from "@/lib/diagnostics/adapters/from-command-error"
import { parseInvokeError } from "@/lib/tauri/command-error"
import { useTranslations } from "next-intl"
import { History } from "lucide-react"

import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Checkbox } from "@/components/ui/checkbox"
import { resolveOverlapPolicy } from "@/lib/scheduler/runtime-policy"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  selectBackfillSlot,
  type BackfillRange,
  type BackfillSlot,
  BACKFILL_MAX_SLOTS,
  type BackfillSummary,
} from "@/lib/scheduler/backfill"
import type { ScheduledTask } from "@/types/scheduler"

export interface BackfillDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  task: ScheduledTask | null
  /** Executes the backfill; resolves with a per-status outcome summary. */
  previewBackfill: (taskId: string, range: BackfillRange) => Promise<BackfillSlot[]>
  onBackfill: (range: BackfillRange) => Promise<BackfillSummary>
  /** Opens one execution produced by the backfill batch in the run detail sheet. */
  onOpenRun?: (executionId: string) => void
}

function parseLocalDateTime(date: string, time: string, fallbackTime: string): Date | null {
  if (!date) return null
  const parsed = new Date(`${date}T${time || fallbackTime}`)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export function BackfillDialog({
  open,
  onOpenChange,
  task,
  previewBackfill,
  onBackfill,
  onOpenRun,
}: BackfillDialogProps) {
  const t = useTranslations("scheduler")
  const tDiagnostic = useTranslations("diagnostics.code")
  const errorMessage = (error: unknown) => {
    if (isUnsupportedSchedulerAction(error)) return t("hostSupport.unsupportedOperation")
    const parsed = parseInvokeError(error)
    const { code, message } = parsed
    if (
      code === "contract_incompatible" ||
      code === "unknown_command" ||
      code === "command_renamed"
    )
      return t("hostSupport.unsupportedOperation")
    if (code === "DEPRECATED_TASK_TYPE") return t("hostSupport.reason.deprecated-type")
    if (error instanceof Error && error.name === "SchedulerDatabaseMovedError")
      return t("itemActions.accountChanged")
    if (
      (error && typeof error === "object" && "code" in error && error.code === "TASK_NOT_FOUND") ||
      code === "RETIRED_MAINTENANCE_TASK" ||
      code === "item_owned_elsewhere" ||
      code === "approval_target_changed"
    )
      return t("backfill.taskChanged")
    const key = backfillErrorKey(message)
    if (key) return t(key)
    const diagnostic = diagnoseCommandError(parsed).code
    return diagnostic === "unknown" ? t("notify.unknownError") : tDiagnostic(`${diagnostic}.label`)
  }
  const [startDate, setStartDate] = useState("")
  const [startTime, setStartTime] = useState("")
  const [endDate, setEndDate] = useState("")
  const [endTime, setEndTime] = useState("")
  const [isRunning, setIsRunning] = useState(false)
  const [result, setResult] = useState<
    | { ok: true; summary: BackfillSummary; requestedSlots: number }
    | { ok: false; error: unknown }
    | null
  >(null)
  // Sampled in event handlers (render must stay pure); drives the
  // "range must be in the past" validation.
  const [nowMs, setNowMs] = useState(0)

  const isRecurring = task?.trigger.type === "cron" || task?.trigger.type === "interval"
  const start = useMemo(
    () => parseLocalDateTime(startDate, startTime, "00:00"),
    [startDate, startTime]
  )
  const end = useMemo(() => parseLocalDateTime(endDate, endTime, "23:59"), [endDate, endTime])

  const validation = useMemo((): string | null => {
    if (!task || !isRecurring) return t("backfill.unsupportedTrigger")
    if (!start || !end) return null // incomplete input — no error yet, just no preview
    if (end.getTime() <= start.getTime()) return t("backfill.rangeInvalid")
    if (nowMs > 0 && end.getTime() > nowMs) return t("backfill.endMustBePast")
    return null
  }, [task, isRecurring, start, end, nowMs, t])

  const [reprocess, setReprocess] = useState<NonNullable<BackfillRange["reprocess"]>>("missing")
  const [concurrency, setConcurrency] = useState(1)
  const [recheck, setRecheck] = useState(0)
  const [preview, setPreview] = useState<
    { query: string; slots: BackfillSlot[] } | { query: string; error: unknown } | null
  >(null)
  const id = task?.id
  const [approved, setApproved] = useState<typeof preview>(null)
  const createdAt = task?.createdAt.toISOString()
  const updatedAt = task?.updatedAt.toISOString()
  const definitionRevision = task?.definitionRevision
  const expectedTask = useMemo(
    () => (id && updatedAt ? { id, createdAt, updatedAt, definitionRevision } : undefined),
    [id, createdAt, updatedAt, definitionRevision]
  )
  const query = JSON.stringify([expectedTask, start, end, open, recheck])
  useEffect(() => {
    if (!open || !id || !start || !end || validation) return
    let current = true
    void previewBackfill(id, { start, end, expectedTask }).then(
      (slots) => {
        if (current) setPreview({ query, slots })
      },
      (error) => {
        if (current) setPreview({ query, error })
      }
    )
    return () => {
      current = false
    }
  }, [open, id, start, end, validation, query, expectedTask, previewBackfill])
  const ready = preview?.query === query ? preview : null
  const slots = ready && "slots" in ready ? ready.slots : undefined
  const selectedCount = slots?.filter((slot) => selectBackfillSlot(slot, reprocess)).length ?? 0
  const allowParallel = task && resolveOverlapPolicy(task.config) === "allow"
  const width = allowParallel ? concurrency : 1
  const canConfirm = Boolean(
    open &&
    task &&
    start &&
    end &&
    !validation &&
    selectedCount &&
    !isRunning &&
    Number.isSafeInteger(width) &&
    width > 0 &&
    (reprocess !== "all" || approved === ready)
  )

  const handleConfirm = async () => {
    if (!start || !end || !canConfirm) return
    const requestedSlots = selectedCount
    setIsRunning(true)
    setResult(null)
    try {
      const summary = await onBackfill({ start, end, reprocess, concurrency: width, expectedTask })
      setResult({ ok: true, summary, requestedSlots })
    } catch (error) {
      if (error instanceof SchedulerApprovalCancelledError) return
      setResult({ ok: false, error })
    } finally {
      setRecheck((x) => x + 1)
      setIsRunning(false)
    }
  }

  const handleOpenChange = (next: boolean) => {
    if (isRunning) return
    if (!next) {
      setResult(null)
      setApproved(null)
      setReprocess("missing")
      setRecheck((x) => x + 1)
    }
    onOpenChange(next)
  }

  const resultTone = ((): "success" | "warning" | "error" | null => {
    if (!result) return null
    if (!result.ok) return "error"
    const { summary, requestedSlots } = result
    const stoppedEarly = requestedSlots > 0 && summary.total < requestedSlots
    const pendingTotal = summary.pending + summary.running
    if (
      summary.completed > 0 &&
      summary.failed === 0 &&
      summary.skipped === 0 &&
      pendingTotal === 0 &&
      summary.cancelled === 0 &&
      !stoppedEarly
    ) {
      return "success"
    }
    if (summary.failed > 0 && summary.completed === 0) return "error"
    return "warning"
  })()

  const renderSummary = () => {
    if (!result) return null
    if (!result.ok) {
      return (
        <p
          role="alert"
          className="text-xs text-destructive"
          data-testid="backfill-result"
          data-tone="error"
        >
          {t("backfill.error", { message: errorMessage(result.error) })}
        </p>
      )
    }
    const { summary, requestedSlots } = result
    const pendingTotal = summary.pending + summary.running
    const stoppedEarly = requestedSlots > 0 && summary.total < requestedSlots
    const toneClass =
      resultTone === "success"
        ? "text-green-600 dark:text-green-400"
        : resultTone === "error"
          ? "text-destructive"
          : "text-amber-600 dark:text-amber-400"

    const breakdown: string[] = [
      t("backfill.counts.accepted", { count: summary.total }),
      t("backfill.counts.completed", { count: summary.completed }),
    ]
    if (summary.failed > 0) breakdown.push(t("backfill.counts.failed", { count: summary.failed }))
    if (summary.skipped > 0) {
      breakdown.push(t("backfill.counts.skipped", { count: summary.skipped }))
    }
    if (pendingTotal > 0) breakdown.push(t("backfill.counts.pending", { count: pendingTotal }))
    if (summary.cancelled > 0) {
      breakdown.push(t("backfill.counts.cancelled", { count: summary.cancelled }))
    }

    const headline =
      resultTone === "success"
        ? t("backfill.success", { count: summary.completed })
        : stoppedEarly
          ? t("backfill.stoppedEarly", { accepted: summary.total, requested: requestedSlots })
          : t("backfill.summaryHeader", { total: summary.total })

    return (
      <div
        className="space-y-2 rounded-md border p-2.5 text-xs"
        data-testid="backfill-result"
        data-tone={resultTone ?? undefined}
      >
        <p className={toneClass}>{headline}</p>
        <p className="text-muted-foreground" data-testid="backfill-breakdown">
          {breakdown.join(" · ")}
        </p>
        {summary.executions.length > 0 ? (
          <ul
            className="max-h-32 space-y-1 overflow-y-auto border-t pt-2"
            data-testid="backfill-executions"
          >
            {summary.executions.map((execution) => {
              const slotDate = execution.scheduledFor ?? execution.startedAt
              const label = slotDate ? new Date(slotDate).toLocaleString() : execution.id
              const statusText = t(`backfill.statuses.${execution.status}`)
              return (
                <li
                  key={execution.id}
                  className="flex items-center justify-between gap-2 text-[11px]"
                >
                  <span className="truncate font-mono text-muted-foreground">{label}</span>
                  <span className="flex shrink-0 items-center gap-2">
                    <span>{statusText}</span>
                    {onOpenRun ? (
                      <Button
                        type="button"
                        variant="link"
                        size="xs"
                        className="h-auto p-0 text-[11px]"
                        onClick={() => {
                          onOpenRun(execution.id)
                          handleOpenChange(false)
                        }}
                        data-testid={`backfill-open-run-${execution.id}`}
                      >
                        {t("itemActions.viewRun")}
                      </Button>
                    ) : null}
                  </span>
                </li>
              )
            })}
          </ul>
        ) : null}
      </div>
    )
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="sm:max-w-md max-h-[90dvh] overflow-y-auto"
        data-testid="scheduler-backfill-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <History className="h-4 w-4" />
            {t("backfill.title")}
          </DialogTitle>
          <DialogDescription>
            {task?.name} · {t("backfill.description")}
          </DialogDescription>
        </DialogHeader>

        <fieldset className="space-y-3" disabled={isRunning}>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-2">
              <Label className="text-sm">{t("backfill.start")}</Label>
              <Input
                type="date"
                aria-label={t("backfill.start")}
                value={startDate}
                onChange={(e) => {
                  setStartDate(e.target.value)
                  setNowMs(Date.now())
                }}
                data-testid="backfill-start-date"
              />
              <Input
                type="time"
                aria-label={t("backfill.startTime")}
                value={startTime}
                onChange={(e) => {
                  setStartTime(e.target.value)
                  setNowMs(Date.now())
                }}
                disabled={!startDate}
              />
            </div>
            <div className="space-y-2">
              <Label className="text-sm">{t("backfill.end")}</Label>
              <Input
                type="date"
                aria-label={t("backfill.end")}
                value={endDate}
                onChange={(e) => {
                  setEndDate(e.target.value)
                  setNowMs(Date.now())
                }}
                data-testid="backfill-end-date"
              />
              <Input
                type="time"
                aria-label={t("backfill.endTime")}
                value={endTime}
                onChange={(e) => {
                  setEndTime(e.target.value)
                  setNowMs(Date.now())
                }}
                disabled={!endDate}
              />
            </div>
          </div>

          {validation ? (
            <p className="text-xs text-destructive" data-testid="backfill-validation">
              {validation}
            </p>
          ) : start && end ? (
            ready && "error" in ready ? (
              <p role="alert" className="text-xs text-destructive">
                {t("backfill.error", { message: errorMessage(ready.error) })}
              </p>
            ) : slots ? (
              <div className="space-y-3 text-sm">
                <dl className="grid grid-cols-2 gap-1">
                  {(["missing", "failed", "completed", "running"] as const).map((status) => (
                    <div
                      key={status}
                      className="flex justify-between gap-2 rounded-md bg-muted/50 p-2"
                    >
                      <dt>{t(`backfill.statuses.${status}`)}</dt>
                      <dd className="tabular-nums">
                        {slots.filter((row) => row.status === status).length}
                      </dd>
                    </div>
                  ))}
                </dl>
                <RadioGroup
                  value={reprocess}
                  onValueChange={(value) => {
                    setReprocess(value as NonNullable<BackfillRange["reprocess"]>)
                    setApproved(null)
                  }}
                  aria-label={t("backfill.scope")}
                >
                  {(["missing", "failed", "all"] as const).map((mode) => (
                    <div key={mode} className="flex items-center gap-2">
                      <RadioGroupItem value={mode} id={`backfill-${mode}`} />
                      <Label htmlFor={`backfill-${mode}`}>{t(`backfill.mode.${mode}`)}</Label>
                    </div>
                  ))}
                </RadioGroup>
                {reprocess === "all" && (
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id="approve-repeat"
                      checked={approved === ready}
                      onCheckedChange={(v) => setApproved(v === true ? ready : null)}
                    />
                    <Label htmlFor="approve-repeat">{t("backfill.approveReplay")}</Label>
                  </div>
                )}
                <div className="flex items-center justify-between gap-3">
                  <Label htmlFor="backfill-width">{t("backfill.parallelism")}</Label>
                  <Input
                    id="backfill-width"
                    className="w-20"
                    type="number"
                    min={1}
                    step={1}
                    value={width}
                    disabled={!allowParallel}
                    onChange={(event) => setConcurrency(Number(event.target.value))}
                  />
                </div>
                {!allowParallel && (
                  <p className="text-xs text-muted-foreground">{t("backfill.serial")}</p>
                )}
                {slots.length >= BACKFILL_MAX_SLOTS && (
                  <p className="text-xs text-amber-600">
                    {t("backfill.slotCountCapped", { count: BACKFILL_MAX_SLOTS })}
                  </p>
                )}
                <p className="text-xs text-muted-foreground" data-testid="backfill-preview">
                  {slots.length && !selectedCount
                    ? t("backfill.noneEligible")
                    : t("backfill.slotCount", { count: selectedCount })}
                </p>
              </div>
            ) : (
              <p role="status">{t("backfill.loading")}</p>
            )
          ) : null}
        </fieldset>

        {renderSummary()}

        <DialogFooter>
          <Button variant="outline" onClick={() => handleOpenChange(false)} disabled={isRunning}>
            {t("cancel")}
          </Button>
          <Button
            onClick={handleConfirm}
            disabled={!canConfirm}
            data-testid="backfill-confirm"
            data-count={selectedCount}
          >
            {isRunning ? t("backfill.inProgress") : t("backfill.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
