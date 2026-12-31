/**
 * `agent_task.list`: the board tasks of this conversation's workspace, latest
 * change first, with which of them this conversation started.
 */

import { z } from "zod"

import type { AgentTaskStatus } from "@/types/agent/agent-task"
import { AGENT_TASK_TOOL } from "../_shared/agent-task-tools"
import { resolveWorkspaceId } from "../issues/_core"
import { registerBuiltInSkill } from "../registry"
import type { BuiltInSkill } from "../types"
import { AGENT_TASK_FAMILY, agentNames, isOwnTask, summariseTask } from "./_core"

const STATUSES = [
  "pending",
  "blocked",
  "in_progress",
  "review",
  "paused",
  "completed",
  "failed",
  "cancelled",
] as const satisfies readonly AgentTaskStatus[]

const schema = z.object({
  startedHere: z
    .boolean()
    .optional()
    .describe("Only the tasks this conversation started. Default: every task of the workspace."),
  statuses: z
    .array(z.enum(STATUSES))
    .min(1)
    .optional()
    .describe("Only tasks in these states. `review` waits for a person's decision."),
  limit: z.number().int().min(1).max(100).optional().describe("Most tasks to return. Default 30."),
})

const skill: BuiltInSkill<typeof schema> = {
  id: "agent_task.list",
  family: AGENT_TASK_FAMILY,
  label: { en: "List board tasks", "zh-CN": "列出看板任务" },
  description: {
    en: "List the agent tasks on this workspace's task board: state, agent, number of attempts, the start of the latest result and whether this conversation started it. Running an issue with a single agent creates such a task.",
    "zh-CN":
      "列出当前工作区任务看板上的智能体任务：状态、执行者、尝试次数、最新结果的开头，以及是否由本对话派发。让单个智能体执行议题时会产生这样的任务。",
  },
  platforms: "any",
  mutation: "read",
  imAccess: "always",
  mcpToolName: AGENT_TASK_TOOL.list,
  inputSchema: schema,
  execute: async (args, ctx) => {
    const workspaceId = await resolveWorkspaceId(ctx)
    const { listAgentTasksByProject } = await import("@/lib/db/agent-tasks")
    const wanted = args.statuses && new Set<AgentTaskStatus>(args.statuses)
    const matching = (await listAgentTasksByProject(workspaceId))
      .filter(
        (task) =>
          (!wanted || wanted.has(task.status)) && (!args.startedHere || isOwnTask(task, ctx))
      )
      .reverse()
    const shown = matching.slice(0, args.limit ?? 30)
    const names = await agentNames(shown)
    return {
      workspaceId,
      total: matching.length,
      tasks: shown.map((task) => summariseTask(task, names.get(task.agentId), ctx)),
    }
  },
}

registerBuiltInSkill(skill)
