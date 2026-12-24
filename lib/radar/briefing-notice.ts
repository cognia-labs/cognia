/**
 * Tells the person a scheduled briefing has suggestions for them. The notice
 * is content-free: what the model wrote stays out of lock screens and paired
 * device feeds (F6, B8). It opens the report's own suggestions.
 */

import { getRadarReport } from "@/lib/db/radar-reports"
import { captureDatabaseScope } from "@/lib/db/schema"
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { notifyWithReceipt } from "@/lib/notifications/runtime"
import { aggregateDeliveryStatus } from "@/lib/scheduler/delivery-status"
import { channelRecord } from "@/lib/scheduler/notification-integration"
import type { TaskChannelDeliveryRecord, TaskExecutionDeliverySummary } from "@/types/scheduler"
import { briefingHref } from "./briefing-link"
import { radarSuggestions } from "./suggestions"

/**
 * Send the notice of a stored report, and say what became of it as the ledger
 * entry of the run that made it. The desktop is the channel that reaches a
 * person who is not looking.
 */
export async function sendBriefingNotice(
  reportId: string,
  taskId: string
): Promise<TaskExecutionDeliverySummary> {
  const scope = captureDatabaseScope()
  const at = Date.now()
  const summary = (channels: TaskChannelDeliveryRecord[]): TaskExecutionDeliverySummary => ({
    status: aggregateDeliveryStatus(channels),
    eventType: "complete",
    updatedAt: at,
    channels,
  })
  const row = { channel: "desktop", eventType: "complete", attemptedAt: at } as const
  try {
    const report = await getRadarReport(reportId)
    scope.assertActive()
    const count = report ? radarSuggestions(report).filter((s) => s.status === "pending").length : 0
    if (count === 0) {
      return summary([{ ...row, status: "skipped", attempts: 0, reason: "nothing-to-decide" }])
    }
    const t = await getRuntimeTranslator("radar")
    scope.assertActive()
    const { channels } = await notifyWithReceipt(
      {
        source: "scheduler",
        level: "info",
        directed: true,
        title: t("notify.briefingTitle", { count }),
        body: t("notify.briefingBody"),
        href: briefingHref(reportId),
        dedupeKey: `radar-report:actionable:${reportId}`,
        groupKey: `task:${taskId}`,
        sourceRef: { kind: "radar-report", id: reportId },
      },
      { personalContext: explicitHostPersonalSinkContext("fixed-notice") }
    )
    return summary([
      channelRecord(
        "desktop",
        channels.os ?? { status: "skipped", reason: "preferences" },
        "complete",
        at
      ),
      ...(channels.toast ? [channelRecord("toast", channels.toast, "complete", at)] : []),
    ])
  } catch (error) {
    return summary([
      {
        ...row,
        status: "failed",
        attempts: 1,
        error: error instanceof Error ? error.message : String(error),
      },
    ])
  }
}
