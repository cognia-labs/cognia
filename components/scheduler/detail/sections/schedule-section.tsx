"use client"

/**
 * When it fires and under what limits (ADR-0179 §1).
 *
 * Every kind has a trigger, a next run and a last run. Only an app-table row
 * carries the execution config (timeout, retries, overlap, end date, max
 * runs, catch-up, jitter, auto-pause), so those facts appear only when the
 * `task` is present.
 */

import { useTranslations } from "next-intl"

import { FactList, FactRow } from "@/components/surface/fact-list"
import { findIssueView } from "@/lib/issues/views"
import { describeCronExpression } from "@/lib/scheduler/cron-parser"
import { formatInterval } from "@/lib/scheduler/format-utils"
import { resolveMissedRunPolicy, resolveOverlapPolicy } from "@/lib/scheduler/runtime-policy"
import type { ScheduledTask, TaskMissedRunPolicy, TaskOverlapPolicy } from "@/types/scheduler"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"

import { useTriggerText } from "../../kind-visuals"

const OVERLAP_POLICY_KEYS: Record<TaskOverlapPolicy, string> = {
  skip: "skip",
  allow: "allow",
  "queue-one": "queueOne",
  "queue-all": "queueAll",
  "cancel-previous": "cancelPrevious",
}

const MISSED_RUN_POLICY_KEYS: Record<TaskMissedRunPolicy, string> = {
  skip: "skip",
  latest: "latest",
  "bounded-all": "boundedAll",
}

const STOP_CONDITION_KEYS = {
  "output-matches": "outputMatches",
  "output-changed": "outputChanged",
  "on-success": "onSuccess",
} as const

export interface ScheduleSectionProps {
  item: UnifiedScheduledItem
  task?: ScheduledTask
}

export function ScheduleSection({ item, task }: ScheduleSectionProps) {
  const t = useTranslations("scheduler")
  const tCron = useTranslations("scheduler.cronDescribe")
  const tViews = useTranslations("issues.views")
  const triggerText = useTriggerText()

  const schedule = ((): string => {
    if (task?.trigger.type === "cron" && task.trigger.cronExpression) {
      return describeCronExpression(task.trigger.cronExpression, tCron)
    }
    if (item.triggerSummary.type === "cron" && item.triggerSummary.cron) {
      return describeCronExpression(item.triggerSummary.cron, tCron)
    }
    return triggerText(item.triggerSummary)
  })()

  return (
    <FactList>
      <FactRow label={t("triggerType")}>{t(`triggerTypes.${item.triggerSummary.type}`)}</FactRow>
      <FactRow label={t("schedule")}>{schedule}</FactRow>
      {item.triggerSummary.cron ? (
        <FactRow label={t("cron")} mono>
          {item.triggerSummary.cron}
        </FactRow>
      ) : null}
      <FactRow label={t("timezone")}>{item.triggerSummary.timezone ?? t("systemDefault")}</FactRow>
      <FactRow label={t("nextRun")}>
        {item.nextRunAt ? new Date(item.nextRunAt).toLocaleString() : t("noSchedule")}
      </FactRow>
      <FactRow label={t("lastRun")}>
        {item.lastRunAt ? new Date(item.lastRunAt).toLocaleString() : t("never")}
      </FactRow>
      {task ? (
        <>
          <FactRow label={t("timeout")}>
            {formatInterval(task.config.timeout) || `${Math.round(task.config.timeout / 1000)}s`}
          </FactRow>
          <FactRow label={t("maxRetries")}>{String(task.config.maxRetries)}</FactRow>
          <FactRow label={t("overlapPolicies.label")}>
            {t(`overlapPolicies.${OVERLAP_POLICY_KEYS[resolveOverlapPolicy(task.config)]}.title`)}
          </FactRow>
          <FactRow label={t("missedRunPolicies.label")}>
            {t(
              `missedRunPolicies.${MISSED_RUN_POLICY_KEYS[resolveMissedRunPolicy(task.config)]}.title`
            )}
          </FactRow>
          {task.endAt ? (
            <FactRow label={t("lifecycle.endDate")}>
              {new Date(task.endAt).toLocaleString()}
            </FactRow>
          ) : null}
          {task.config.maxRuns && task.config.maxRuns > 0 ? (
            <FactRow
              label={t("lifecycle.maxRuns")}
            >{`${task.runCount}/${task.config.maxRuns}`}</FactRow>
          ) : null}
          {task.config.pauseAfterConsecutiveFailures &&
          task.config.pauseAfterConsecutiveFailures > 0 ? (
            <FactRow label={t("pauseAfterFailures.label")}>
              {String(task.config.pauseAfterConsecutiveFailures)}
            </FactRow>
          ) : null}
          {task.config.catchupWindowMs && task.config.catchupWindowMs > 0 ? (
            <FactRow label={t("catchupWindow.label")}>
              {/* The label already says "(minutes)" in the form; here the
                  value carries its own unit, so a day reads "1d", not "1440 min". */}
              {formatInterval(task.config.catchupWindowMs)}
            </FactRow>
          ) : null}
          {task.trigger.nextRunOverride ? (
            <FactRow label={t("personalSchedule.oneOffOverride")}>
              {task.trigger.nextRunOverride.replacesSlot
                ? t("personalSchedule.oneOffOverrideReplaces", {
                    from: task.trigger.nextRunOverride.replacesSlot.toLocaleString(),
                    to: task.trigger.nextRunOverride.runAt.toLocaleString(),
                  })
                : task.trigger.nextRunOverride.runAt.toLocaleString()}
            </FactRow>
          ) : null}
          {task.trigger.excludedDates && task.trigger.excludedDates.length > 0 ? (
            <FactRow label={t("personalSchedule.excludedDates")}>
              {task.trigger.excludedDates.join(", ")}
            </FactRow>
          ) : null}
          {task.notification.notifyOnlyOnChange ? (
            <FactRow label={t("monitoring.notifyOnlyOnChange")}>{t("yes")}</FactRow>
          ) : null}
          {task.config.stopCondition ? (
            <FactRow label={t("monitoring.stopCondition")}>
              {(() => {
                const sc = task.config.stopCondition
                const base = t(`monitoring.stopModes.${STOP_CONDITION_KEYS[sc.mode]}`)
                const withPattern =
                  sc.mode === "output-matches" && sc.pattern ? `${base} (${sc.pattern})` : base
                const required = Math.max(1, sc.matchCount ?? 1)
                const matched = task.monitorState?.stopConditionMatches ?? 0
                return required > 1 ? `${withPattern} · ${matched}/${required}` : withPattern
              })()}
            </FactRow>
          ) : null}
          {task.config.conditions?.length ? (
            <FactRow label={t("runConditions.title")}>
              {[
                ...task.config.conditions.map((condition) =>
                  condition.kind === "new-commits"
                    ? t("runConditions.newCommits")
                    : t("runConditions.issueInView", {
                        view: tViews(findIssueView(condition.viewId)?.labelKey ?? "all"),
                      })
                ),
                ...(task.conditionState?.undecided
                  ? [t("runConditions.undecided", { count: task.conditionState.undecided })]
                  : []),
              ].reduce((first, second) => t("runConditions.and", { first, second }))}
            </FactRow>
          ) : null}
          {task.monitorState?.lastOutputPreview ? (
            <FactRow label={t("monitoring.lastResult")}>
              {task.monitorState.lastOutputPreview}
            </FactRow>
          ) : null}
          {task.trigger.jitterMs && task.trigger.jitterMs > 0 ? (
            <FactRow
              label={t("jitter.label")}
            >{`${Math.round(task.trigger.jitterMs / 1_000)}s`}</FactRow>
          ) : null}
        </>
      ) : null}
    </FactList>
  )
}
