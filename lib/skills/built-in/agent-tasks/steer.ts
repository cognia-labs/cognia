/**
 * `agent_task.steer`: say something to the agent of a board task, now while it
 * works or as an instruction its next attempt starts with (ADR-0288 §14).
 */

import { z } from "zod"

import type { BoardTask } from "@/lib/agent-tasks/supervise"
import { AGENT_TASK_TOOL } from "../_shared/agent-task-tools"
import { buildConfirmSurface } from "../_shared/confirm-surface"
import { registerBuiltInSkill } from "../registry"
import type { BuiltInSkill } from "../types"
import {
  AGENT_TASK_FAMILY,
  assertOpen,
  performTaskRequest,
  reviewTaskRequest,
  taskIdSchema,
} from "./_core"

const schema = z.object({
  taskId: taskIdSchema,
  message: z.string().trim().min(1).max(4_000).describe("What the agent should know or do."),
  when: z
    .enum(["now", "next"])
    .optional()
    .describe(
      "now (default): deliver it to the attempt that is running. next: keep it for the next attempt, which starts with it."
    ),
})

type Args = z.infer<typeof schema>

function requestOf(args: Args) {
  const next = args.when === "next"
  return {
    taskId: args.taskId,
    request: (board: BoardTask) => {
      if (!next) assertOpen("steer", board)
      else if (board.task.status === "cancelled") {
        throw new Error(`Board task ${args.taskId} is cancelled, so it has no next attempt.`)
      }
      return {
        kind: "comment",
        text: args.message,
        sendTo: next ? "next" : "agent",
      } as const
    },
    title: "Instruct board task",
    summary: next
      ? "Give the next attempt at this task an instruction."
      : "Send a message to the agent working on this task.",
    details: [{ label: "Message", value: args.message.slice(0, 400) }],
  }
}

const skill: BuiltInSkill<typeof schema> = {
  id: "agent_task.steer",
  family: AGENT_TASK_FAMILY,
  label: { en: "Instruct board task", "zh-CN": "向看板任务追加指令" },
  description: {
    en: "Send an instruction to the agent of a board task: to the attempt running now, or kept for the next one. Reports whether it was delivered. To have a finished result changed, use agent_task_rework. Asks the user first when this conversation did not start the task.",
    "zh-CN":
      "向某个看板任务的智能体追加指令：发给正在进行的这次尝试，或留给下一次尝试。会返回是否送达。要修改已经交出的结果，请用 agent_task_rework。任务不是本对话派发的，会先请用户确认。",
  },
  platforms: "any",
  mutation: "write",
  imAccess: "always",
  mcpToolName: AGENT_TASK_TOOL.steer,
  inputSchema: schema,
  preflight: (args, ctx) => reviewTaskRequest(requestOf(args), ctx),
  execute: (args, ctx) => performTaskRequest(requestOf(args), ctx),
  hitlSurface: (args) => {
    const { title, summary, details } = requestOf(args)
    return buildConfirmSurface({
      surfaceId: `sfc_agent_task_steer_${Date.now().toString(36)}`,
      title,
      summary,
      details: [{ label: "Task", value: args.taskId }, ...details],
    })
  },
}

registerBuiltInSkill(skill)
