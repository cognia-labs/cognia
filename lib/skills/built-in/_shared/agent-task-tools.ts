/**
 * The `agent_task.*` family's MCP tool names, in one place: the skills register
 * under them, and the approval card names the task behind their arguments. A
 * pure module, so the card can import it without pulling the skills in.
 */

export const AGENT_TASK_TOOL = {
  list: "agent_task_list",
  get: "agent_task_get",
  stop: "agent_task_stop",
  steer: "agent_task_steer",
  retry: "agent_task_retry",
  rework: "agent_task_rework",
} as const

export type AgentTaskToolVerb = keyof typeof AGENT_TASK_TOOL

/** The verbs that change a task, which a person can be asked about. */
export type AgentTaskWriteVerb = Exclude<AgentTaskToolVerb, "list" | "get">

const WRITE_VERB_BY_NAME = new Map<string, AgentTaskWriteVerb>([
  [AGENT_TASK_TOOL.stop, "stop"],
  [AGENT_TASK_TOOL.steer, "steer"],
  [AGENT_TASK_TOOL.retry, "retry"],
  [AGENT_TASK_TOOL.rework, "rework"],
])

/** The verb behind a tool name that changes a task (bare, prefix already folded). */
export function agentTaskWriteVerb(toolName: string | undefined): AgentTaskWriteVerb | undefined {
  return toolName ? WRITE_VERB_BY_NAME.get(toolName) : undefined
}
