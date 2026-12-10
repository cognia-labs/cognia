// Cron-driven Attention Radar executor.
//
// Pairs with the settings card in `components/settings/radar/radar-card.tsx`:
// the card creates one `radar-report` task; this executor runs
// `runRadarReport()` on each fire (respecting the interval guard unless the
// report is due) and surfaces the outcome. Not Tauri-gated — it reads Dexie +
// a renderer-side LLM client, both of which exist in web mode too.

import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import { captureDatabaseScope } from "@/lib/db/schema"
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { notify as centerNotify } from "@/lib/notifications/runtime"
import { runRadarReport, NoRadarModelError } from "@/lib/radar/radar-runner"
import { loggers } from "@cognia/logging"

const log = loggers.scheduler

interface ExecutorResult {
  success: boolean
  output?: Record<string, unknown>
  error?: string
}

export async function executeRadarReportTask(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
): Promise<ExecutorResult> {
  if (signal.aborted) {
    return { success: false, error: "Radar report cancelled" }
  }
  const scope = captureDatabaseScope()
  const isManualRun = execution.triggerSource === "run-now"
  try {
    const report = await runRadarReport(
      isManualRun ? { signal, force: true } : { signal, scheduled: true }
    )
    if (!report) {
      log.info("Scheduler radar-report skipped (guard)", {
        taskId: task.id,
        executionId: execution.id,
      })
      return { success: true, output: { skipped: true } }
    }
    log.info("Scheduler radar-report complete", {
      taskId: task.id,
      executionId: execution.id,
      itemCount: report.itemCount,
    })
    // Actionable-only, content-free localized notification (F6, A4, B8):
    // never place LLM-generated private prose inside a `fixed-notice` envelope
    // that fans out to lock-screen OS notifications and remote companion feeds;
    // verify the originating account scope is still active before writing.
    const actionCount = Array.isArray(report.actions) ? report.actions.length : 0
    if (actionCount > 0 && scope.isActive()) {
      try {
        const t = await getRuntimeTranslator("radar")
        if (!scope.isActive()) {
          return { success: true, output: { itemCount: report.itemCount, reportId: report.id } }
        }
        await centerNotify(
          {
            source: "scheduler",
            level: "info",
            directed: true,
            title: t("notify.briefingTitle", { count: actionCount }),
            body: t("notify.briefingBody"),
            href: "/inbox/needs-me",
            dedupeKey: `radar-report:actionable:${report.id}`,
            groupKey: `task:${task.id}`,
            sourceRef: { kind: "radar-report", id: report.id },
          },
          { personalContext: explicitHostPersonalSinkContext("fixed-notice") }
        )
      } catch (notifyErr) {
        log.error("Failed to dispatch actionable radar notification", {
          taskId: task.id,
          reportId: report.id,
          error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
        })
      }
    }
    return { success: true, output: { itemCount: report.itemCount, reportId: report.id } }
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
