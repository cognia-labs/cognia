"use client"

/** The atlas's words: every name, state and event as one view after another reads it. */

import { useCallback, useMemo } from "react"
import { useFormatter, useTranslations } from "next-intl"

import {
  ATLAS_TASK_STATES,
  type Atlas,
  type AtlasFrame,
  type AtlasHappening,
  type AtlasStage,
  type AtlasTaskState,
  type AtlasUsage,
} from "@/lib/execution/atlas/model"
import { formatTokens } from "@/lib/observability/format-utils"

/** Actions a trajectory names that have words of their own. */
const CONTROL_ACTIONS = new Set(["pause", "resume", "stop", "terminate", "steer"])
const BOARD_STATUSES: Record<string, AtlasTaskState> = {
  completed: "done",
  failed: "failed",
  cancelled: "stopped",
  review: "review",
  in_progress: "running",
  claimed: "claimed",
  blocked: "blocked",
}

export interface AtlasText {
  taskState(state: AtlasTaskState): string
  stage(stage: Pick<AtlasStage, "name" | "number">): string
  stageOf(id: string): string
  member(id: string): string
  task(id: string): string
  /** Tokens, marked as a floor when some use was not reported. */
  tokens(usage: AtlasUsage): string
  /** The same under a heading that already says what is counted. */
  tokenCount(usage: AtlasUsage): string
  clock(at: number): string
  happening(item: AtlasHappening): string
}

export function useAtlasText(atlas: Atlas, frame: AtlasFrame): AtlasText {
  const t = useTranslations("runAtlas")
  const format = useFormatter()

  const names = useMemo(
    () => ({
      members: new Map(atlas.members.map((member) => [member.id, member.name])),
      tasks: new Map([
        ...atlas.source.events.flatMap((event) =>
          event.kind === "task_changed"
            ? [[event.payload.task.id, event.payload.task.title] as const]
            : []
        ),
        ...frame.tasks.map((task) => [task.id, task.title] as const),
      ]),
      stages: new Map(atlas.stages.map((stage) => [stage.id, stage])),
      approvals: new Map(atlas.approvals.map((approval) => [approval.id, approval])),
    }),
    [atlas, frame]
  )
  // A run inside one day reads as times; a longer one needs the day too.
  const oneDay = atlas.endedAt - atlas.startedAt < 20 * 60 * 60 * 1000

  const taskState = useCallback((state: AtlasTaskState) => t(`state.${state}`), [t])
  const stage = useCallback(
    ({ name, number }: Pick<AtlasStage, "name" | "number">) => name ?? t("stageStep", { number }),
    [t]
  )
  const stageOf = useCallback(
    (id: string) => {
      const found = names.stages.get(id)
      return found ? stage(found) : ""
    },
    [names, stage]
  )
  const member = useCallback(
    (id: string) => names.members.get(id) ?? t(id === "user" ? "you" : "unknownMember"),
    [names, t]
  )
  const task = useCallback((id: string) => names.tasks.get(id) ?? t("unknownTask"), [names, t])
  const tokens = useCallback(
    ({ tokens, unmeasured, open }: AtlasUsage) => {
      if (tokens === 0 && unmeasured > 0) return t("tokensUnknown")
      if (tokens === 0 && open > 0) return t("tokensPending")
      return t(unmeasured > 0 ? "tokensAtLeast" : "tokens", { tokens: formatTokens(tokens) })
    },
    [t]
  )
  const tokenCount = useCallback(
    ({ tokens, unmeasured, open }: AtlasUsage) =>
      tokens === 0 && unmeasured + open > 0
        ? "–"
        : unmeasured > 0
          ? t("countAtLeast", { tokens: formatTokens(tokens) })
          : formatTokens(tokens),
    [t]
  )
  const clock = useCallback(
    (at: number) =>
      format.dateTime(new Date(at), {
        ...(oneDay ? {} : { month: "numeric", day: "numeric" }),
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
    [format, oneDay]
  )
  const happening = useCallback(
    (item: AtlasHappening): string => {
      switch (item.kind) {
        case "plan":
          return t(`happened.plan_${item.reason}`, { count: item.tasks })
        case "task_added":
        case "task_removed":
          return t(`happened.${item.kind}`, { task: task(item.taskId) })
        case "task_assigned":
          return t("happened.task_assigned", {
            member: member(item.memberId),
            task: task(item.taskId),
          })
        case "task_status":
          return t("happened.task_status", {
            task: task(item.taskId),
            state: taskState(BOARD_STATUSES[item.status] ?? "ready"),
          })
        case "handoff":
        case "task_offered":
          return t(`happened.${item.kind}`, {
            from: member(item.memberId),
            to: member(item.toId),
            task: task(item.taskId),
          })
        case "message":
          return item.toId
            ? t("happened.message", { from: member(item.memberId), to: member(item.toId) })
            : t("happened.message_all", { from: member(item.memberId) })
        case "attempt":
          return item.phase === "started" && item.number > 1
            ? t("happened.attempt_retried", {
                member: member(item.memberId),
                task: task(item.taskId),
                number: item.number,
              })
            : t(`happened.attempt_${item.phase}`, {
                member: member(item.memberId),
                task: task(item.taskId),
              })
        case "approval_asked":
        case "approval_answered":
          return item.taskId
            ? t(`happened.${item.kind}_task`, { task: task(item.taskId) })
            : t(`happened.${item.kind}`)
        case "control":
          return CONTROL_ACTIONS.has(item.action)
            ? t(`happened.control_${item.action as "pause"}`)
            : t("happened.control_other")
      }
    },
    [t, member, task, taskState]
  )

  return useMemo(
    () => ({ taskState, stage, stageOf, member, task, tokens, tokenCount, clock, happening }),
    [taskState, stage, stageOf, member, task, tokens, tokenCount, clock, happening]
  )
}

/** The states a frame holds, in the order of urgency, with how many tasks each has. */
export function countStates(frame: AtlasFrame): { state: AtlasTaskState; count: number }[] {
  return ATLAS_TASK_STATES.flatMap((state) => {
    const count = frame.tasks.filter((task) => task.state === state).length
    return count > 0 ? [{ state, count }] : []
  })
}
