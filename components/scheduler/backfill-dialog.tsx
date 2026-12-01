"use client"

/**
 * BackfillDialog — manually re-run the past schedule slots of a cron/interval
 * task over a [start, end] range (Temporal backfill semantics). Shows a live
 * slot-count preview via `enumerateBackfillSlots` before confirming; the
 * actual execution goes through `scheduler.backfillTask` (sequential, slot
 * provenance, no `nextRunAt` mutation).
 */

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { History } from "lucide-react"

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
  enumerateBackfillSlots,
  BACKFILL_MAX_SLOTS,
  type BackfillSummary,
} from "@/lib/scheduler/backfill"
import type { ScheduledTask } from "@/types/scheduler"

export interface BackfillDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  task: ScheduledTask | null
  /** Executes the backfill; resolves with a per-status outcome summary. */
  onBackfill: (range: { start: Date; end: Date }) => Promise<BackfillSummary>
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
  onBackfill,
  onOpenRun,
}: BackfillDialogProps) {
  const t = useTranslations("scheduler")
  const [startDate, setStartDate] = useState("")
  const [startTime, setStartTime] = useState("")
  const [endDate, setEndDate] = useState("")
  const [endTime, setEndTime] = useState("")
  const [isRunning, setIsRunning] = useState(false)
  const [result, setResult] = useState<
    | { ok: true; summary: BackfillSummary; requestedSlots: number }
    | { ok: false; error: string }
    | null
  >(null)
  // Sampled in event handlers (render must stay pure); drives the
  // "range must be in the past" validation.
  const [nowMs, setNowMs] = useState(0)

  const isRecurring = task?.trigger.type === "cron" || task?.trigger.type === "interval"
  const start = parseLocalDateTime(startDate, startTime, "00:00")
  const end = parseLocalDateTime(endDate, endTime, "23:59")

  const validation = useMemo((): string | null => {
    if (!task || !isRecurring) return t("backfill.unsupportedTrigger")
    if (!start || !end) return null // incomplete input — no error yet, just no preview
    if (end.getTime() <= start.getTime()) return t("backfill.rangeInvalid")
    if (nowMs > 0 && end.getTime() > nowMs) return t("backfill.endMustBePast")
    return null
  }, [task, isRecurring, start, end, nowMs, t])

  const slots = useMemo(() => {
    if (!task || !isRecurring || !start || !end || validation) return []
    return enumerateBackfillSlots(task, start, end)
  }, [task, isRecurring, start, end, validation])

  const canConfirm = Boolean(
    task && isRecurring && start && end && !validation && slots.length > 0 && !isRunning
  )

  const handleConfirm = async () => {
    if (!start || !end) return
    const requestedSlots = slots.length
    setIsRunning(true)
    setResult(null)
    try {
      const summary = await onBackfill({ start, end })
      setResult({ ok: true, summary, requestedSlots })
    } catch (error) {
      setResult({ ok: false, error: error instanceof Error ? error.message : String(error) })
    } finally {
      setIsRunning(false)
    }
  }

  const handleOpenChange = (next: boolean) => {
    if (!next) setResult(null)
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
        <p className="text-xs text-destructive" data-testid="backfill-result" data-tone="error">
          {t("backfill.error", { message: result.error })}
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
      <DialogContent className="sm:max-w-md" data-testid="scheduler-backfill-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <History className="h-4 w-4" />
            {t("backfill.title")}
          </DialogTitle>
          <DialogDescription>{t("backfill.description")}</DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-2">
            <Label className="text-sm">{t("backfill.start")}</Label>
            <Input
              type="date"
              value={startDate}
              onChange={(e) => {
                setStartDate(e.target.value)
                setNowMs(Date.now())
              }}
              data-testid="backfill-start-date"
            />
            <Input
              type="time"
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
              value={endDate}
              onChange={(e) => {
                setEndDate(e.target.value)
                setNowMs(Date.now())
              }}
              data-testid="backfill-end-date"
            />
            <Input
              type="time"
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
          <p className="text-xs text-muted-foreground" data-testid="backfill-preview">
            {slots.length >= BACKFILL_MAX_SLOTS
              ? t("backfill.slotCountCapped", { count: BACKFILL_MAX_SLOTS })
              : t("backfill.slotCount", { count: slots.length })}
          </p>
        ) : null}

        {renderSummary()}

        <DialogFooter>
          <Button variant="outline" onClick={() => handleOpenChange(false)} disabled={isRunning}>
            {t("cancel")}
          </Button>
          <Button onClick={handleConfirm} disabled={!canConfirm} data-testid="backfill-confirm">
            {isRunning ? t("backfill.inProgress") : t("backfill.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
