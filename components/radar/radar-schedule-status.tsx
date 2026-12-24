"use client"

import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useLocale, useTranslations } from "next-intl"
import type { RadarSkipReason } from "@/lib/radar/radar-runner"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import type { TaskExecution } from "@/types/scheduler"
import { RADAR_REPORT_TASK_ID } from "@cognia/plugin-contract/types/radar/index"

function skipReason(run: TaskExecution): RadarSkipReason | undefined {
  const reason = run.output?.skipped === true ? run.output.reason : undefined
  return typeof reason === "string" ? (reason as RadarSkipReason) : undefined
}

/**
 * What the schedule really does: the scheduler's own row and its last run, not
 * the settings being edited. `epoch` re-reads after an account switch.
 */
export function RadarScheduleStatus({ epoch }: { epoch: number }) {
  const t = useTranslations("radar.schedule")
  const tSkip = useTranslations("radar.skip")
  const locale = useLocale()
  const format = (at: Date) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at)
  const data = useLiveQuery(async () => {
    const [task, runs] = await Promise.all([
      schedulerDb.getTask(RADAR_REPORT_TASK_ID),
      schedulerDb.getTaskExecutions(RADAR_REPORT_TASK_ID, 1),
    ])
    return { task, run: runs[0] }
  }, [epoch])
  if (!data) return null
  const { task, run } = data

  const next = !task
    ? t("none")
    : task.status !== "active"
      ? t("notActive")
      : task.nextRunAt
        ? t("next", { date: format(task.nextRunAt) })
        : t("notPlanned")
  const at = run && format(run.completedAt ?? run.startedAt)
  const skipped = run && skipReason(run)
  const last = !run
    ? null
    : run.status === "running" || run.status === "pending"
      ? t("running")
      : run.status !== "completed"
        ? t("failed", { date: at!, error: run.error ?? "" })
        : skipped
          ? t("skipped", { date: at!, reason: tSkip(skipped) })
          : t("made", { date: at! })

  return (
    <div className="space-y-1 text-xs text-muted-foreground" data-testid="radar-schedule-status">
      <p>{next}</p>
      {last ? <p>{last}</p> : null}
      {task ? (
        <Link
          className="underline"
          href={`/scheduler?taskId=${encodeURIComponent(RADAR_REPORT_TASK_ID)}`}
        >
          {t("open")}
        </Link>
      ) : null}
    </div>
  )
}
