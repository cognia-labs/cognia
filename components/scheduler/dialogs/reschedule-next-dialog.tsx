"use client"

/**
 * RescheduleNextDialog — move ONLY the next scheduled occurrence of a task
 * to a chosen date & time without altering its recurring cron/interval rule.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { CalendarClockIcon } from "lucide-react"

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
import { isPastEndAt } from "@/lib/scheduler/runtime-policy"
import { readLocalInstant, toLocalDateInput, toLocalTimeInput } from "@/lib/scheduler/task-edit"
import type { ScheduledTask } from "@/types/scheduler"

export interface RescheduleNextDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  task: ScheduledTask | null
  onReschedule: (runAt: Date) => Promise<ScheduledTask | null>
}

function parseDateTime(date: string, time: string, original?: Date): Date | null {
  if (!date || !time) return null
  const parsed = readLocalInstant(date, time, original)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export function RescheduleNextDialog({
  open,
  onOpenChange,
  task,
  onReschedule,
}: RescheduleNextDialogProps) {
  const t = useTranslations("scheduler")
  const [date, setDate] = useState("")
  const [time, setTime] = useState("")
  const [nowMs, setNowMs] = useState(0)
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [seededForId, setSeededForId] = useState<string | null>(null)

  const seedKey = open && task ? `${task.id}:${task.nextRunAt?.getTime() ?? 0}` : null
  if (seedKey && seedKey !== seededForId) {
    setSeededForId(seedKey)
    setDate(task?.nextRunAt ? toLocalDateInput(task.nextRunAt) : "")
    setTime(task?.nextRunAt ? toLocalTimeInput(task.nextRunAt) : "")
    setError(null)
  } else if (!open && seededForId !== null) {
    setSeededForId(null)
  }

  const targetDate = parseDateTime(date, time, task?.nextRunAt)
  const validationError =
    targetDate && task?.endAt && isPastEndAt(task, targetDate)
      ? t("personalSchedule.rescheduleBeforeEnd", { when: task.endAt.toLocaleString() })
      : targetDate && targetDate.getTime() <= nowMs
        ? t("personalSchedule.rescheduleMustBeFuture")
        : null
  const canConfirm = Boolean(task && targetDate && !validationError && !isSaving)
  const isRecurring = task?.trigger.type === "cron" || task?.trigger.type === "interval"

  const handleConfirm = async () => {
    const currentNow = Date.now()
    setNowMs(currentNow)
    if (!targetDate || targetDate.getTime() <= currentNow) return
    setIsSaving(true)
    setError(null)
    try {
      const updated = await onReschedule(targetDate)
      if (!updated) {
        setError(t("personalSchedule.rescheduleFailed"))
        return
      }
      onOpenChange(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : t("personalSchedule.rescheduleFailed"))
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="reschedule-next-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CalendarClockIcon className="size-4" aria-hidden="true" />
            {t("personalSchedule.rescheduleTitle")}
          </DialogTitle>
          <DialogDescription>
            {isRecurring
              ? t("personalSchedule.rescheduleRecurringDescription")
              : t("personalSchedule.rescheduleOnceDescription")}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {task?.nextRunAt ? (
            <p className="text-xs text-muted-foreground" data-testid="reschedule-current-slot">
              {t("personalSchedule.currentNextRun", {
                when: task.nextRunAt.toLocaleString(),
              })}
            </p>
          ) : null}

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="reschedule-next-date">{t("date")}</Label>
              <Input
                id="reschedule-next-date"
                type="date"
                value={date}
                onChange={(e) => {
                  setDate(e.target.value)
                  setNowMs(Date.now())
                  setError(null)
                }}
                data-testid="reschedule-next-date"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="reschedule-next-time">{t("time")}</Label>
              <Input
                id="reschedule-next-time"
                type="time"
                value={time}
                onChange={(e) => {
                  setTime(e.target.value)
                  setNowMs(Date.now())
                  setError(null)
                }}
                data-testid="reschedule-next-time"
              />
            </div>
          </div>

          {validationError ? (
            <p
              role="alert"
              className="text-xs text-destructive"
              data-testid="reschedule-validation-error"
            >
              {validationError}
            </p>
          ) : error ? (
            <p className="text-xs text-destructive" data-testid="reschedule-submit-error">
              {error}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={isSaving}
          >
            {t("cancel")}
          </Button>
          <Button
            type="button"
            onClick={() => void handleConfirm()}
            disabled={!canConfirm}
            data-testid="reschedule-next-confirm"
          >
            {isSaving ? t("saving") : t("personalSchedule.rescheduleConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
