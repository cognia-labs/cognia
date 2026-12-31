/**
 * `agent_task.stop`: stop the agent that works on a board task, or take back a
 * start that still waits for a slot. The attempt keeps what it did, and
 * `agent_task.retry` goes on from there, unless the task is given up.
 */

import { z } from "zod"

import { guardAgentTaskMove } from "@/lib/agent-tasks/state-machine"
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
  type BoardTask,
} from "./_core"

const schema = z.object({
  taskId: taskIdSchema,
  giveUp: z
    .boolean()
    .optional()
    .describe(
      "Also cancel the task for good: it leaves the board's open work and cannot be retried. Default false, which only stops it."
    ),
})

type Args = z.infer<typeof schema>

function requestOf(args: Args) {
  return {
    taskId: args.taskId,
    request: (board: BoardTask) => {
      if (args.giveUp) {
        const { status } = board.task
        if (!guardAgentTaskMove(status, "cancelled").allowed) {
          throw new Error(`Board task ${args.taskId} is ${status}, so it cannot be given up.`)
        }
        return { kind: "move", to: "cancelled" } as const
      }
      assertOpen("stop", board)
      return board.queued ? ("withdraw" as const) : ({ kind: "move", to: "paused" } as const)
    },
    title: args.giveUp ? "Give up board task" : "Stop board task",
    summary: args.giveUp
      ? "Stop the agent if it is working, and cancel the task for good."
      : "Stop the agent that works on it. The work so far is kept and can go on later.",
  }
}

const skill: BuiltInSkill<typeof schema> = {
  id: "agent_task.stop",
  family: AGENT_TASK_FAMILY,
  label: { en: "Stop board task", "zh-CN": "停止看板任务" },
  description: {
    en: "Stop the agent working on a board task, or withdraw a start that is still queued. The attempt keeps what it did and agent_task_retry goes on from it. With giveUp the task is cancelled for good. Asks the user first when this conversation did not start the task.",
    "zh-CN":
      "停止正在执行某个看板任务的智能体，或撤回仍在排队的启动。这次尝试已做的内容会保留，可用 agent_task_retry 接着做。带 giveUp 时任务会被彻底取消。任务不是本对话派发的，会先请用户确认。",
  },
  platforms: "any",
  mutation: "write",
  imAccess: "always",
  mcpToolName: AGENT_TASK_TOOL.stop,
  inputSchema: schema,
  preflight: (args, ctx) => reviewTaskRequest(requestOf(args), ctx),
  execute: (args, ctx) => performTaskRequest(requestOf(args), ctx),
  hitlSurface: (args) => {
    const { title, summary } = requestOf(args)
    return buildConfirmSurface({
      surfaceId: `sfc_agent_task_stop_${Date.now().toString(36)}`,
      title,
      summary,
      details: [{ label: "Task", value: args.taskId }],
    })
  },
}

registerBuiltInSkill(skill)
