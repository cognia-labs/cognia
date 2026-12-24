"use client"

import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import type { RadarSkipReason } from "@/lib/radar/radar-runner"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import type { TaskExecution } from "@/types/scheduler"
import {
  RADAR_REPORT_TASK_ID,
  type RadarSourceCoverage,
} from "@cognia/plugin-contract/types/radar/index"
import { RadarCoverageNotice } from "./radar-coverage"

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
  const resume = async () => {
    try {
      await getTaskScheduler().resumeTask(RADAR_REPORT_TASK_ID)
    } catch (error) {
      toast.error(
        t("resumeFailed", { message: error instanceof Error ? error.message : String(error) })
      )
    }
  }
  if (!data) return null
  const { task, run } = data

  const at = run && format(run.completedAt ?? run.startedAt)
  const skipped = run && skipReason(run)
  const stopped = task?.status === "paused" && skipped === "all-clear"
  const next = !task
    ? t("none")
    : task.status !== "active"
      ? stopped
        ? t("allClear", { date: at! })
        : t("notActive")
      : task.nextRunAt
        ? t("next", { date: format(task.nextRunAt) })
        : t("notPlanned")
  const last =
    !run || stopped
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
      {skipped ? (
        <RadarCoverageNotice
          title={t("incomplete")}
          coverage={run.output?.coverage as RadarSourceCoverage[] | undefined}
        />
      ) : null}
      {task ? (
        <div className="flex flex-wrap items-center gap-3">
          {task.status === "paused" ? (
            <Button size="xs" variant="outline" onClick={() => void resume()}>
              {t("resume")}
            </Button>
          ) : null}
          <Link
            className="underline"
            href={`/scheduler?taskId=${encodeURIComponent(RADAR_REPORT_TASK_ID)}`}
          >
            {t("open")}
          </Link>
        </div>
      ) : null}
    </div>
  )
}
