// Cron-driven Attention Radar executor.
//
// The radar's settings create one `radar-report` task
// (`lib/radar/radar-cron-bridge.ts`). Each fire runs `runRadarReport()`; the run
// keeps what came of it: the report, or why there is none, and separately what
// became of the notice. What else the scheduler needs of the radar goes through
// here too. Not Tauri-gated: it reads Dexie and calls a
// renderer-side LLM client, both of which exist in web mode too.

import type {
  ScheduledTask,
  TaskExecution,
  TaskExecutionDeliverySummary,
  TaskExecutorResult,
} from "@/types/scheduler"
import { sendAllClearNotice, sendBriefingNotice } from "@/lib/radar/briefing-notice"
import { runRadarReport, NoRadarModelError } from "@/lib/radar/radar-runner"
import { loggers } from "@cognia/logging"

const log = loggers.scheduler

/** Bring the radar's task in step with its settings, at scheduler start. */
export async function reconcileRadarTask(isCurrent: () => boolean = () => true): Promise<void> {
  // Loaded late: saving the settings creates the task, so that file needs the scheduler.
  const { reconcileRadarSchedule } = await import("@/lib/radar/radar-cron-bridge")
  if (isCurrent()) await reconcileRadarSchedule(isCurrent)
}

/** Send the notice of this run once more; null when it had none to send. */
export async function resendRadarNotice(
  execution: Pick<TaskExecution, "id" | "output" | "taskId">,
  channels?: readonly ("desktop" | "toast")[]
): Promise<TaskExecutionDeliverySummary | null> {
  const { reportId, reason } = execution.output ?? {}
  const targets = channels ? ([channels] as const) : ([] as const)
  if (typeof reportId === "string")
    return sendBriefingNotice(reportId, execution.taskId, ...targets)
  return reason === "all-clear"
    ? sendAllClearNotice(execution.id, execution.taskId, ...targets)
    : null
}

export async function executeRadarReportTask(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
): Promise<TaskExecutorResult> {
  if (signal.aborted) {
    return { success: false, error: "Radar report cancelled" }
  }
  try {
    const outcome = await runRadarReport({
      trigger: execution.triggerSource === "run-now" ? "manual" : "schedule",
      signal,
    })
    if (outcome.status === "skipped") {
      log.info("Scheduler radar-report skipped", {
        taskId: task.id,
        executionId: execution.id,
        reason: outcome.reason,
      })
      return {
        success: true,
        output: {
          skipped: true,
          reason: outcome.reason,
          ...(outcome.coverage ? { coverage: outcome.coverage } : {}),
        },
        ...(outcome.reason === "all-clear"
          ? { delivery: await sendAllClearNotice(execution.id, task.id) }
          : {}),
      }
    }
    const { report } = outcome
    log.info("Scheduler radar-report complete", {
      taskId: task.id,
      executionId: execution.id,
      itemCount: report.itemCount,
    })
    return {
      success: true,
      output: {
        reportId: report.id,
        itemCount: report.itemCount,
        ...(report.coverage ? { coverage: report.coverage } : {}),
      },
      delivery: await sendBriefingNotice(report.id, task.id),
    }
  } catch (err) {
    const error =
      err instanceof NoRadarModelError
        ? "No LLM API key configured — add one in Settings → Providers."
        : err instanceof Error
          ? err.message
          : String(err)
    log.error("Scheduler radar-report failed", { taskId: task.id, error })
    return { success: false, error }
  }
}
