/**
 * `agent_task.retry`: another attempt at a board task that stopped or failed.
 * It goes on in the same conversation, so work that is done is not repeated.
 */

import { z } from "zod"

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
  note: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .optional()
    .describe("What the agent should do differently this time."),
})

type Args = z.infer<typeof schema>

function requestOf(args: Args) {
  return {
    taskId: args.taskId,
    request: (board: BoardTask) => {
      assertOpen("retry", board, args.attemptId)
      // Decided earlier, and the start that should have followed did not happen.
      const waiting = board.task.status === "pending" && board.task.nextAttempt
      if (waiting && !args.note) return { kind: "start" } as const
      return {
        kind: "continue",
        as: waiting ? waiting.kind : "continue",
        attemptId: args.attemptId,
        ...(args.note ? { reason: args.note } : {}),
      } as const
    },
    title: "Retry board task",
    summary: "Start another attempt that goes on from the last one.",
    details: args.note ? [{ label: "Note", value: args.note.slice(0, 400) }] : [],
  }
}

const skill: BuiltInSkill<typeof schema> = {
  id: "agent_task.retry",
  family: AGENT_TASK_FAMILY,
  label: { en: "Retry board task", "zh-CN": "重试看板任务" },
  description: {
    en: "Start another attempt at a board task that was stopped or failed. It goes on from the last attempt in the same conversation. Read why it failed with agent_task_get first. Asks the user first when this conversation did not start the task.",
    "zh-CN":
      "对已停止或失败的看板任务再试一次，在同一个对话里接着上次做。先用 agent_task_get 看清失败原因。任务不是本对话派发的，会先请用户确认。",
  },
  platforms: "any",
  mutation: "write",
  imAccess: "always",
  mcpToolName: AGENT_TASK_TOOL.retry,
  inputSchema: schema,
  preflight: (args, ctx) => reviewTaskRequest(requestOf(args), ctx),
  execute: (args, ctx) => performTaskRequest(requestOf(args), ctx),
  hitlSurface: (args) => {
    const { title, summary, details } = requestOf(args)
    return buildConfirmSurface({
      surfaceId: `sfc_agent_task_retry_${Date.now().toString(36)}`,
      title,
      summary,
      details: [{ label: "Task", value: args.taskId }, ...details],
    })
  },
}

registerBuiltInSkill(skill)
