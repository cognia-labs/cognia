/**
 * Tells the person a scheduled briefing has suggestions for them, or that the
 * schedule stopped because nothing is left open. The notice is content-free:
 * what the model wrote stays out of lock screens and paired device feeds (F6,
 * B8). It opens the report's own suggestions.
 */

import { getRadarReport, markRadarReportTold } from "@/lib/db/radar-reports"
import { captureDatabaseScope } from "@/lib/db/schema"
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"
import { getRuntimeTranslator, type RuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { notifyWithReceipt } from "@/lib/notifications/runtime"
import { aggregateDeliveryStatus } from "@/lib/scheduler/delivery-status"
import { channelRecord } from "@/lib/scheduler/notification-integration"
import { settingsHref } from "@/lib/settings/deep-link"
import type { NotificationInput } from "@/types/notifications"
import type { TaskChannelDeliveryRecord, TaskExecutionDeliverySummary } from "@/types/scheduler"
import { briefingHref } from "./briefing-link"
import { askedBefore, radarSuggestions, suggestionKey } from "./suggestions"

type Notice = Pick<NotificationInput, "title" | "body" | "href" | "dedupeKey" | "sourceRef">
type BriefingChannels = readonly ("desktop" | "toast")[]

/** Send what `compose` answers, or keep why it answers with a reason instead, as a ledger entry. */
async function sendNotice(
  taskId: string,
  compose: (t: RuntimeTranslator) => Promise<Notice | string>,
  targets?: BriefingChannels,
  /** Called once it got to where the person wants such notices. */
  onArrived?: () => Promise<void>
): Promise<TaskExecutionDeliverySummary> {
  const scope = captureDatabaseScope()
  const at = Date.now()
  const summary = (channels: TaskChannelDeliveryRecord[]): TaskExecutionDeliverySummary => ({
    status: aggregateDeliveryStatus(channels),
    eventType: "complete",
    updatedAt: at,
    channels,
  })
  // The desktop is the channel that reaches a person who is not looking.
  const rows = (targets ?? (["desktop"] as const)).map(
    (channel) => ({ channel, eventType: "complete", attemptedAt: at }) as const
  )
  try {
    const notice = await compose(await getRuntimeTranslator("radar"))
    scope.assertActive()
    if (typeof notice === "string") {
      return summary(
        rows.map((row) => ({ ...row, status: "skipped", attempts: 0, reason: notice }))
      )
    }
    const { channels } = await notifyWithReceipt(
      {
        source: "scheduler",
        level: "info",
        directed: true,
        groupKey: `task:${taskId}`,
        ...notice,
        ...(targets && {
          channels: [
            "center",
            ...targets.map((channel) =>
              channel === "desktop" ? ("os" as const) : ("toast" as const)
            ),
          ],
        }),
      },
      { personalContext: explicitHostPersonalSinkContext("fixed-notice") }
    )
    const recorded =
      targets ?? (channels.toast ? (["desktop", "toast"] as const) : (["desktop"] as const))
    const records = recorded.map((channel) =>
      channelRecord(
        channel,
        channels[channel === "desktop" ? "os" : "toast"] ?? {
          status: "skipped",
          reason: "preferences",
        },
        "complete",
        at
      )
    )
    // Who keeps such notices to the list is told there. Quiet hours only put it off.
    const listed =
      channels.center?.status === "delivered" &&
      records.every((row) => row.status === "skipped" && row.reason === "preferences")
    if (listed || records.some((row) => row.status === "delivered")) {
      await onArrived?.().catch(() => undefined)
    }
    return summary(records)
  } catch (error) {
    return summary(
      rows.map((row) => ({
        ...row,
        status: "failed",
        attempts: 1,
        error: error instanceof Error ? error.message : String(error),
      }))
    )
  }
}

/**
 * Send the notice of a stored report, and say what became of it as the ledger
 * entry of the run that made it. A suggestion the person already knows of from
 * an earlier report is not announced twice. One whose notice never got through
 * is.
 */
export function sendBriefingNotice(
  reportId: string,
  taskId: string,
  targets?: BriefingChannels
): Promise<TaskExecutionDeliverySummary> {
  return sendNotice(
    taskId,
    async (t) => {
      const report = await getRadarReport(reportId)
      const waiting = report ? radarSuggestions(report).filter((s) => s.status === "pending") : []
      if (!report || waiting.length === 0) return "nothing-to-decide"
      const asked = await askedBefore(report.generatedAt)
      const count = waiting.filter(
        (row) => asked.get(suggestionKey(report, row.actionIndex) ?? "") !== "told"
      ).length
      if (count === 0) return "already-told"
      return {
        title: t("notify.briefingTitle", { count }),
        body: t("notify.briefingBody"),
        href: briefingHref(reportId),
        dedupeKey: `radar-report:actionable:${reportId}`,
        sourceRef: { kind: "radar-report", id: reportId },
      }
    },
    targets,
    () => markRadarReportTold(reportId)
  )
}

/** Say that the schedule found nothing left open and stopped, as the person asked it to. */
export function sendAllClearNotice(
  executionId: string,
  taskId: string,
  targets?: BriefingChannels
): Promise<TaskExecutionDeliverySummary> {
  return sendNotice(
    taskId,
    async (t) => ({
      title: t("notify.allClearTitle"),
      body: t("notify.allClearBody"),
      href: settingsHref("radar"),
      dedupeKey: `radar-report:all-clear:${executionId}`,
      sourceRef: { kind: "scheduled-task", id: taskId },
    }),
    targets
  )
}
