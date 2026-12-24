/**
 * Stage-checkpoint adaptive re-planning (model-in-the-loop). Runs BETWEEN waves
 * of a team run: the lead reviews the just-completed wave's blackboard results
 * and the remaining plan, then returns a {@link ReplanDecision} that may inject,
 * cancel, reorder, or finish the remaining work — or continue unchanged.
 *
 * Reuse-first:
 *   - `dispatchStructured` for the schema-validated lead call (one retry).
 *   - `readDependencyResults` for the just-ran results (off the blackboard).
 *   - `awaitReplanApproval` (same approval-bus gate as deadlock/budget) when the
 *     team requires HITL approval before applying.
 *   - `storeWriter.{addTask,updateTask,setTaskStatus}` to reflect changes in the
 *     store (task panel) and feed the next wave.
 *
 * Fail-open everywhere: any lead/dispatch failure resolves to "continue", so an
 * LLM hiccup never blocks or corrupts a run. A decision is applied whole or not
 * at all (`replan-plan.ts`): one whose references mean nothing leaves the plan
 * as it was, and the run says so.
 */
import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"
import type { TeamRunContext } from "../team-run-context"
import { readDependencyResultsForRun } from "../memory/shared-memory-orchestrator"
import { dispatchStructured } from "../teammate/structured-dispatch"
import {
  planReplanAdditions,
  replanDecisionSchemaFor,
  type ReplanAdditions,
  type ReplanRef,
  type ReplanScope,
} from "./replan-plan"
import { continueDecision, REPLAN_SCHEMA_HINT, type ReplanDecision } from "../gates/replan-schema"
import { addedByRunMetadata } from "../squad/task-scope"
import { awaitReplanApproval, type ReplanGateOutcome } from "../gates/replan-gate"
import { resolvePromptAsync } from "@/lib/prompts/resolve"
import { REPLAN_LEAD_PROMPT, teamPromptContext } from "../team-prompts"

const DEFAULT_MAX_INJECTED = 5

export interface ReplanCheckpointDeps {
  teamCtx: TeamRunContext
  runId: string
  /** Task ids executed in the wave just completed (for the lead's review). */
  justRanTaskIds: string[]
  /** Pending tasks not yet executed — the lead may revise these. */
  remaining: AgentTeamTask[]
  signal?: AbortSignal
  /** Injectable lead call; defaults to `dispatchStructured`. Returns a decision. */
  dispatch?: (input: {
    teamCtx: TeamRunContext
    prompt: string
    signal?: AbortSignal
  }) => Promise<ReplanDecision>
  /** Injectable approval gate; defaults to `awaitReplanApproval`. */
  gate?: (decision: ReplanDecision) => Promise<ReplanGateOutcome>
}

export interface ReplanCheckpointOutcome {
  /** The remaining plan after the decision was applied. */
  remaining: AgentTeamTask[]
  /** True when the lead chose to finish early (remaining cleared). */
  finish: boolean
  /** The decision that was applied (post-approval edit, if any). */
  decision: ReplanDecision
}

/** The lead's re-plan request, resolved once for this checkpoint (ADR-0236). */
async function buildPrompt(
  teamCtx: TeamRunContext,
  results: Awaited<ReturnType<typeof readDependencyResultsForRun>>,
  remaining: AgentTeamTask[],
  scope: ReplanScope
): Promise<string> {
  const resultLines =
    results.length > 0
      ? results
          .map((r) => `- [${r.taskId}] ${r.taskTitle ?? r.taskId}: ${r.value.slice(0, 600)}`)
          .join("\n")
      : "(no captured output)"
  const remainingLines =
    remaining.length > 0
      ? remaining
          .map(
            (t) =>
              `- [${t.id}] ${t.title}${t.stage ? ` (stage: ${t.stage})` : ""}: ${t.description}`
          )
          .join("\n")
      : "(none)"
  // Recruiting is only offered when the run can materialize members AND there
  // are digital employees (twins) to bring in.
  const twins = teamCtx.availableTwins ?? []
  const canRecruit = scope.canRecruit && twins.length > 0
  const rosterLines = teamCtx.pool
    .members()
    .map(
      (member) =>
        `- [${member.id}] ${member.name}${
          member.config?.specialization ? `: ${member.config.specialization}` : ""
        }`
    )
  const recruitRoster = [
    ...(rosterLines.length > 0
      ? ["", "", "Members you may assign new tasks to (assignedTo):", ...rosterLines]
      : []),
    ...(canRecruit
      ? [
          "",
          "",
          "Digital employees you may recruit as new members (set newMembers with their twinId):",
          ...twins.map((t) => `- [${t.id}] ${t.name}${t.expertise ? `: ${t.expertise}` : ""}`),
        ]
      : []),
  ].join("\n")
  const recruitAction = canRecruit
    ? '\n- "recruit": bring in a digital employee whose expertise fits the remaining work (set newMembers). You may also set newTasks and assign them to the new member by the name you gave it.'
    : ""
  return (
    await resolvePromptAsync(REPLAN_LEAD_PROMPT, {
      context: teamPromptContext(teamCtx.team),
      values: {
        teamName: teamCtx.team.name,
        objective: teamCtx.team.task ?? teamCtx.team.description ?? "(unspecified)",
        results: resultLines,
        remaining: remainingLines,
        recruitRoster,
        recruitAction,
      },
    })
  ).text
}

/** Leave the plan as it was and say why, so a lost revision is not mistaken for "no change". */
function keepPlan(deps: ReplanCheckpointDeps, reason: string): ReplanCheckpointOutcome {
  deps.teamCtx.notifier.notify({
    level: "warn",
    title: "Re-plan not applied",
    body: `The run continues with its current plan: ${reason}`,
    runId: deps.runId,
    teamId: deps.teamCtx.teamId,
  })
  return { remaining: [...deps.remaining], finish: false, decision: continueDecision(reason) }
}

/** Create the members and tasks of a resolved decision; returns the new tasks. */
function materialize(
  teamCtx: TeamRunContext,
  runId: string,
  additions: ReplanAdditions
): AgentTeamTask[] {
  const knownTwinIds = new Set((teamCtx.availableTwins ?? []).map((t) => t.id))
  // Members first: a task may be assigned to one, whose id exists only now.
  const members = additions.members.map((nm) => {
    const twinBind = nm.twinId && knownTwinIds.has(nm.twinId) ? { twinId: nm.twinId } : {}
    const created = teamCtx.storeWriter.addTeammate!({
      teamId: teamCtx.teamId,
      name: nm.name,
      description: nm.description ?? "",
      role: "teammate",
      config: {
        ...twinBind,
        ...(nm.specialization ? { specialization: nm.specialization } : {}),
      },
    })
    // Claimable from the next wave on.
    teamCtx.pool.register(created)
    teamCtx.notifier.notify({
      level: "info",
      title: `Recruited teammate: ${created.name}`,
      body: twinBind.twinId
        ? `Digital employee bound (${twinBind.twinId}).`
        : "New generalist member.",
      runId,
      teamId: teamCtx.teamId,
    })
    return created
  })
  const tasks: AgentTeamTask[] = []
  const idOf = (ref: ReplanRef, created: ReadonlyArray<{ id: string }>) =>
    "id" in ref ? ref.id : created[ref.proposed]!.id
  for (const { task, assignee, dependencies } of additions.tasks) {
    tasks.push(
      teamCtx.storeWriter.addTask!({
        teamId: teamCtx.teamId,
        title: task.title,
        description: task.description,
        ...(task.stage ? { stage: task.stage } : {}),
        ...(task.expectedOutput ? { expectedOutput: task.expectedOutput } : {}),
        ...(assignee ? { assignedTo: idOf(assignee, members) } : {}),
        dependencies: dependencies.map((dep) => idOf(dep, tasks)),
        metadata: addedByRunMetadata(runId),
      })
    )
  }
  return tasks
}

export async function runReplanCheckpoint(
  deps: ReplanCheckpointDeps
): Promise<ReplanCheckpointOutcome> {
  const { teamCtx, runId, justRanTaskIds, signal } = deps
  const remaining = [...deps.remaining]
  const cfg = teamCtx.team.config.adaptiveReplan ?? {}
  const maxInjected = cfg.maxInjectedTasksPerCheckpoint ?? DEFAULT_MAX_INJECTED
  let results: Awaited<ReturnType<typeof readDependencyResultsForRun>> = []
  try {
    results = await readDependencyResultsForRun(teamCtx, justRanTaskIds)
  } catch (error) {
    return keepPlan(deps, error instanceof Error ? error.message : "the results are unreadable")
  }
  const scope: ReplanScope = {
    tasks: [
      ...remaining,
      ...justRanTaskIds.map((id) => ({
        id,
        title: results.find((result) => result.taskId === id)?.taskTitle ?? id,
      })),
    ],
    isFinished: (id) => teamCtx.storeWriter.getTaskStatus?.(teamCtx.teamId, id) === "completed",
    members: teamCtx.pool.members(),
    canAddTasks: Boolean(teamCtx.storeWriter.addTask),
    canRecruit: Boolean(teamCtx.storeWriter.addTeammate),
    maxInjected,
  }

  // ── 1. Ask the lead (fail-open to continue) ──
  const dispatch =
    deps.dispatch ??
    (async ({ teamCtx: ctx, prompt, signal: sig }) => {
      const r = await dispatchStructured(
        ctx,
        { taskId: `replan:${runId}`, phase: "plan", prompt, ...(sig ? { signal: sig } : {}) },
        replanDecisionSchemaFor(scope),
        {
          schemaHint: `${REPLAN_SCHEMA_HINT}\nAt most ${maxInjected} newTasks and ${maxInjected} newMembers.`,
        }
      )
      return r.value
    })

  let decision: ReplanDecision
  try {
    const prompt = await buildPrompt(teamCtx, results, remaining, scope)
    signal?.throwIfAborted()
    decision = await dispatch({
      teamCtx,
      prompt,
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    if (signal?.aborted) {
      return { remaining, finish: false, decision: continueDecision("The run was stopped.") }
    }
    return keepPlan(deps, error instanceof Error ? error.message : "the lead is unavailable")
  }

  if (decision.action === "continue") {
    return { remaining, finish: false, decision }
  }

  // ── 2. Optional HITL approval ──
  if (cfg.requireApproval) {
    const gate =
      deps.gate ??
      ((d: ReplanDecision) =>
        awaitReplanApproval({
          notifier: teamCtx.notifier,
          runId,
          teamId: teamCtx.teamId,
          ...(teamCtx.team.projectId ? { projectId: teamCtx.team.projectId } : {}),
          // One review per checkpoint: the tasks that just ran name it.
          instance: `after-${[...justRanTaskIds].sort().join("+") || "start"}`,
          decision: d,
          ...(teamCtx.gatePolicy ? { behavior: teamCtx.gatePolicy.replan } : {}),
          ...(signal ? { signal } : {}),
        }))
    const outcome = await gate(decision)
    if (!outcome.approved) {
      return { remaining, finish: false, decision: continueDecision("Operator declined re-plan.") }
    }
    decision = outcome.decision
  }

  // The operator may have edited what the lead's own answer was checked for.
  const planned = planReplanAdditions(decision, scope)
  if (!planned.ok) return keepPlan(deps, planned.issues.join("; "))

  // ── 3. Apply the (possibly edited) decision ──
  teamCtx.notifier.notify({
    level: "info",
    title: `Re-plan: ${decision.action}`,
    body: decision.reasoning,
    runId,
    teamId: teamCtx.teamId,
  })

  switch (decision.action) {
    case "recruit":
    case "inject":
      return {
        remaining: [...remaining, ...materialize(teamCtx, runId, planned.additions)],
        finish: false,
        decision,
      }
    case "cancel": {
      const toCancel = new Set(decision.cancelTaskIds)
      const kept: AgentTeamTask[] = []
      for (const t of remaining) {
        if (toCancel.has(t.id)) {
          teamCtx.storeWriter.setTaskStatus(t.id, "cancelled")
        } else {
          kept.push(t)
        }
      }
      return { remaining: kept, finish: false, decision }
    }
    case "reorder": {
      const order = decision.reorderTaskIds
      const byId = new Map(remaining.map((t) => [t.id, t]))
      const isPermutation = order.length === remaining.length && order.every((id) => byId.has(id))
      if (!isPermutation) return { remaining, finish: false, decision }
      const reordered = order.map((id, i) => {
        teamCtx.storeWriter.updateTask?.(id, { order: i })
        return byId.get(id)!
      })
      return { remaining: reordered, finish: false, decision }
    }
    case "finish": {
      for (const t of remaining) teamCtx.storeWriter.setTaskStatus(t.id, "cancelled")
      return { remaining: [], finish: true, decision }
    }
    default:
      return { remaining, finish: false, decision }
  }
}
