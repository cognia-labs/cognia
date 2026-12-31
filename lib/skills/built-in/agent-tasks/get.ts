/**
 * `agent_task.get`: one board task in full. What was asked, what each attempt
 * handed back, what was decided about it, and what can be done about it now.
 */

import { z } from "zod"

import { readAttemptResult } from "@/lib/agent-tasks/attempt-result"
import type { AgentTaskAttempt } from "@/types/agent/agent-task"
import { openRequests } from "@/lib/agent-tasks/supervise"
import { AGENT_TASK_TOOL } from "../_shared/agent-task-tools"
import { registerBuiltInSkill } from "../registry"
import type { BuiltInSkill } from "../types"
import {
  AGENT_TASK_FAMILY,
  agentNames,
  resolveBoardTask,
  summariseTask,
  taskIdSchema,
} from "./_core"

/** Longest result returned for the latest attempt, and for the ones before it. */
const LATEST_RESULT_MAX = 12_000
const EARLIER_RESULT_MAX = 1_000
const ATTEMPTS_SHOWN = 5
const NOTES_SHOWN = 20

const schema = z.object({ taskId: taskIdSchema })

function describeAttempt(attempt: AgentTaskAttempt, latest: boolean) {
  const { text } = readAttemptResult(attempt.result)
  const max = latest ? LATEST_RESULT_MAX : EARLIER_RESULT_MAX
  return {
    id: attempt.id,
    attempt: attempt.attemptNo,
    status: attempt.status,
    ...(text ? { result: text.slice(0, max) } : {}),
    ...(text && text.length > max ? { resultTruncated: true } : {}),
    ...(attempt.errorCode ? { errorCode: attempt.errorCode } : {}),
    ...(attempt.errorMessage ? { error: attempt.errorMessage } : {}),
    ...(attempt.verdict
      ? {
          decided: {
            outcome: attempt.verdict.outcome,
            by: attempt.verdict.by.kind,
            ...(attempt.verdict.reason ? { reason: attempt.verdict.reason } : {}),
          },
        }
      : {}),
    ...(attempt.continues
      ? {
          wentOnFrom: {
            attemptId: attempt.continues.attemptId,
            kind: attempt.continues.kind,
            ...(attempt.continues.reason ? { reason: attempt.continues.reason } : {}),
          },
        }
      : {}),
    ...(attempt.sessionId ? { sessionId: attempt.sessionId } : {}),
    ...(attempt.startedAt ? { startedAt: new Date(attempt.startedAt).toISOString() } : {}),
    ...(attempt.completedAt ? { endedAt: new Date(attempt.completedAt).toISOString() } : {}),
  }
}

const skill: BuiltInSkill<typeof schema> = {
  id: "agent_task.get",
  family: AGENT_TASK_FAMILY,
  label: { en: "Get board task", "zh-CN": "查看看板任务" },
  description: {
    en: "Read one board task: the instructions, its latest attempts with their full results, notes, and which of agent_task_stop, agent_task_steer, agent_task_retry and agent_task_rework apply now. Read a result here before sending it back. Only a person can accept a result.",
    "zh-CN":
      "读取一个看板任务：任务说明、最近几次尝试及其完整结果、备注，以及 agent_task_stop、agent_task_steer、agent_task_retry、agent_task_rework 中哪些现在适用。退回结果前先在这里读完。只有人能验收结果。",
  },
  platforms: "any",
  mutation: "read",
  imAccess: "always",
  mcpToolName: AGENT_TASK_TOOL.get,
  inputSchema: schema,
  execute: async (args, ctx) => {
    const board = await resolveBoardTask(args.taskId, ctx)
    const { task, attempts } = board
    const [names, { UNATTENDED_REWORK_LIMIT, unattendedReworks }] = await Promise.all([
      agentNames([task]),
      import("@/lib/db/agent-tasks"),
    ])
    const summary = summariseTask(task, names.get(task.agentId), ctx)
    const open = openRequests(board)
    return {
      ...summary,
      instructions: task.description,
      ...(task.dependencies.length ? { dependsOn: task.dependencies } : {}),
      ...(board.queued ? { queued: true } : {}),
      history: attempts
        .slice(-ATTEMPTS_SHOWN)
        .reverse()
        .map((attempt, index) => describeAttempt(attempt, index === 0)),
      notes: task.comments.slice(-NOTES_SHOWN).map((comment) => ({
        author: comment.author,
        text: comment.text,
        ...(comment.sentTo ? { sentTo: comment.sentTo } : {}),
      })),
      canDo: open,
      asksTheUser:
        !summary.startedHere ||
        (open.includes("rework") && unattendedReworks(attempts) >= UNATTENDED_REWORK_LIMIT),
    }
  },
}

registerBuiltInSkill(skill)
