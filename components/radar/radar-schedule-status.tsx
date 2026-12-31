"use client"

import { useState } from "react"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { RadarSkipReason } from "@/lib/radar/radar-runner"
import { pairedSchedulerDataSource } from "@/lib/scheduler/scheduler-data-source"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { showScheduleOf } from "@/lib/scheduler/scheduler-host-target"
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
 * the settings being edited. `epoch` re-reads after an account switch. With
 * `remote` it is the paired Host's, read once each time this opens.
 */
export function RadarScheduleStatus({
  epoch,
  remote = false,
}: {
  epoch: number
  remote?: boolean
}) {
  const t = useTranslations("radar.schedule")
  const tSkip = useTranslations("radar.skip")
  const locale = useLocale()
  const format = (at: Date) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at)
  const [reads, setReads] = useState(0)
  const data = useLiveQuery(async () => {
    const source = remote ? pairedSchedulerDataSource : schedulerDb
    try {
      const [task, runs] = await Promise.all([
        source.getTask(RADAR_REPORT_TASK_ID),
        source.getTaskExecutions(RADAR_REPORT_TASK_ID, 1),
      ])
      return { task, run: runs[0] }
    } catch (error) {
      if (remote) return "unread"
      throw error
    }
  }, [epoch, remote, reads])
  const resume = async () => {
    try {
      await (remote
        ? pairedSchedulerDataSource.resumeTask(RADAR_REPORT_TASK_ID)
        : getTaskScheduler().resumeTask(RADAR_REPORT_TASK_ID, undefined, {
            localAuthorization: LOCAL_PERSON_RUN,
          }))
      if (remote) setReads((n) => n + 1)
    } catch (error) {
      toast.error(
        t("resumeFailed", { message: error instanceof Error ? error.message : String(error) })
      )
    }
  }
  if (!data) return null
  if (data === "unread") {
    return <p className="text-xs text-muted-foreground">{t("hostUnread")}</p>
  }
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
        : skipped
          ? t("skipped", { date: at!, reason: tSkip(skipped) })
          : run.status !== "completed"
            ? t("failed", { date: at!, error: run.error ?? "" })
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
            onClick={() => showScheduleOf(remote ? "paired" : "local")}
          >
            {t("open")}
          </Link>
        </div>
      ) : null}
    </div>
  )
}
