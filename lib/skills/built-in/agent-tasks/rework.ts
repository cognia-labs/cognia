/**
 * `agent_task.rework`: send a finished result back with what has to change.
 *
 * It is the assistant's own judgement that the work is not done yet, never an
 * acceptance: the next result waits for a person by the same policy as before.
 * After two in a row without a person, the next one is confirmed by a person.
 */

import { z } from "zod"

import { RESULT_VERDICT_REASON_MAX } from "@/lib/agent-tasks/attempt-result"
import { AGENT_TASK_TOOL } from "../_shared/agent-task-tools"
import { buildConfirmSurface } from "../_shared/confirm-surface"
import { registerBuiltInSkill } from "../registry"
import type { BuiltInSkill } from "../types"
import {
  AGENT_TASK_FAMILY,
  assertOpen,
  attemptIdSchema,
  performTaskRequest,
  reviewTaskRequest,
  taskIdSchema,
  type BoardTask,
} from "./_core"

const schema = z.object({
  taskId: taskIdSchema,
  attemptId: attemptIdSchema,
  reason: z
    .string()
    .trim()
    .min(1)
    .max(RESULT_VERDICT_REASON_MAX)
    .describe("What is wrong with the result and what has to change. The agent gets this."),
})

type Args = z.infer<typeof schema>

function requestOf(args: Args) {
  return {
    taskId: args.taskId,
    rework: true as const,
    request: (board: BoardTask) => {
      assertOpen("rework", board, args.attemptId)
      return {
        kind: "continue",
        as: "rework",
        attemptId: args.attemptId,
        reason: args.reason,
      } as const
    },
    title: "Send board task back",
    summary: "Send the result back and start another attempt that works on it again.",
    details: [{ label: "What has to change", value: args.reason.slice(0, 400) }],
  }
}

const skill: BuiltInSkill<typeof schema> = {
  id: "agent_task.rework",
  family: AGENT_TASK_FAMILY,
  label: { en: "Send board task back", "zh-CN": "退回看板任务返工" },
  description: {
    en: "Send the result of a board task back with what has to change, and start another attempt in the same conversation. Read the whole result with agent_task_get first. After two reworks in a row without the user, the user confirms the next one, and also when this conversation did not start the task. Accepting a result is always the user's decision.",
    "zh-CN":
      "把看板任务的结果退回，说明要改什么，并在同一个对话里开始新的尝试。先用 agent_task_get 读完整个结果。连续两次返工都没有用户参与后，下一次要由用户确认；任务不是本对话派发的也要确认。是否验收始终由用户决定。",
  },
  platforms: "any",
  mutation: "write",
  imAccess: "always",
  mcpToolName: AGENT_TASK_TOOL.rework,
  inputSchema: schema,
  preflight: (args, ctx) => reviewTaskRequest(requestOf(args), ctx),
  execute: (args, ctx) => performTaskRequest(requestOf(args), ctx),
  hitlSurface: (args) => {
    const { title, summary, details } = requestOf(args)
    return buildConfirmSurface({
      surfaceId: `sfc_agent_task_rework_${Date.now().toString(36)}`,
      title,
      summary,
      details: [{ label: "Task", value: args.taskId }, ...details],
    })
  },
}

registerBuiltInSkill(skill)
