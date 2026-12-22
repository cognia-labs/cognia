/**
 * Which of a Squad's tasks belong to one run.
 *
 * A Squad's board outlives its runs, so it can hold tasks another run left
 * failed or pending. A run launched for particular tasks (an issue dispatch)
 * freezes them as `taskScope` in its execution constraints and never picks up
 * the rest, on the first leg, a resume or a restart. A run without a scope
 * works the whole board, which is what starting a Squad by hand means.
 */

import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"

/** `AgentTeamTask.metadata` key naming the run that added the task mid-run. */
const ADDED_BY_RUN_KEY = "addedByRunId"

/** Task metadata for a task a run adds to its own plan, so the run keeps it on a resume. */
export function addedByRunMetadata(runId: string): Record<string, unknown> {
  return { [ADDED_BY_RUN_KEY]: runId }
}

export function isTaskInRunScope(
  task: Pick<AgentTeamTask, "id" | "metadata">,
  run: { runId: string; taskScope?: readonly string[] }
): boolean {
  if (!run.taskScope) return true
  return run.taskScope.includes(task.id) || task.metadata?.[ADDED_BY_RUN_KEY] === run.runId
}
