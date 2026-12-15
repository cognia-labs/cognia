/**
 * Pure helpers for presenting sub-agent dispatches as first-class units rather
 * than opaque tool cards. A sub-agent call (the `task` / `dispatch_agent` /
 * `agent` tools) still travels through the normal ToolCell pipeline
 * (TOOL_CALL → inflight.tools → cells); these helpers let the renderer pick it
 * out and pull a readable agent name + task description from the tool input, and
 * let the footer summarize the dispatches currently in flight. No Ink, no I/O.
 */
import { bareToolName } from "../markdown/diff"
import type { ToolCell } from "../state/types"
import { firstString } from "./tools"

/** The tool names that dispatch a sub-agent (case-insensitive). */
const SUBAGENT_TOOLS = new Set(["task", "dispatch_agent", "agent"])

/** Whether a tool name is a sub-agent dispatch (`task` / `dispatch_agent` / `agent`). */
export function isSubagentTool(toolName: string): boolean {
  return SUBAGENT_TOOLS.has(bareToolName(toolName.toLowerCase()))
}

/** Number of sibling agents represented by one dispatch tool call. */
export function subagentDispatchCount(input: Record<string, unknown>): number {
  if (!Array.isArray(input.dispatches)) return 1
  const count = input.dispatches.filter(
    (item) => item !== null && typeof item === "object" && !Array.isArray(item)
  ).length
  return Math.max(1, count)
}

/** The dispatched agent's id/type, or "agent". */
export function subagentName(input: Record<string, unknown>): string {
  const count = subagentDispatchCount(input)
  if (count > 1) return `${count} agents`
  return (
    firstString(input, ["subagent_type", "subagentId", "subagent_id", "agent", "name"], 40, true) ??
    "agent"
  )
}

/** The task handed to the sub-agent — its `description`, falling back to the prompt. */
export function subagentTask(input: Record<string, unknown>): string {
  if (Array.isArray(input.dispatches)) {
    const names = input.dispatches
      .map((item) =>
        item !== null && typeof item === "object" && !Array.isArray(item)
          ? firstString(
              item as Record<string, unknown>,
              ["subagentId", "subagent_id", "subagent_type"],
              24,
              true
            )
          : undefined
      )
      .filter((name): name is string => Boolean(name))
    if (names.length > 0) return names.join(" · ")
  }
  return firstString(input, ["description", "prompt"], 120, true) ?? ""
}

/**
 * Summarize the sub-agent dispatches still running among a turn's in-flight
 * tools, for the footer indicator. Returns the most recent running one's name
 * plus how many are running, or `null` when none are.
 */
export function runningSubagents(tools: ToolCell[]): { name: string; count: number } | null {
  const running = tools.filter((t) => t.status === "running" && isSubagentTool(t.toolName))
  if (running.length === 0) return null
  return {
    name: subagentName(running[running.length - 1].input),
    count: running.reduce((sum, tool) => sum + subagentDispatchCount(tool.input), 0),
  }
}

/** One in-turn sub-agent dispatch still running, distilled for the agents panel. */
export interface InflightSubagentRow {
  /** The tool cell's correlation key — stable id for the panel row. */
  callKey: string
  name: string
  task: string
}

/**
 * All sub-agent dispatches still running among a turn's in-flight tools, each as
 * a {@link InflightSubagentRow}. Unlike {@link runningSubagents} (a footer
 * summary) this keeps every row so the agents panel can list them individually.
 */
export function inflightSubagentRows(tools: ToolCell[]): InflightSubagentRow[] {
  return tools
    .filter((t) => t.status === "running" && isSubagentTool(t.toolName))
    .map((t) => ({ callKey: t.callKey, name: subagentName(t.input), task: subagentTask(t.input) }))
}
