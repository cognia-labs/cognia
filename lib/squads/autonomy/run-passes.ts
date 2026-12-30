/**
 * Runs an autonomous Squad's plan while its members change it (ADR-0278).
 *
 * The workflow engine fixes its graph when it starts, so the plan runs in
 * passes: each pass takes every task still open, with the holders and
 * dependencies the board has at that moment. A task whose dependencies grew
 * while the pass ran is put off instead of started, and it and the tasks
 * members added are in the next pass. The run ends when the plan has nothing
 * left and no plan change waits for a person.
 */

import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"

import { isUnfinishedTask } from "../squad/task-scope"
import { synthesizeTeamWorkflow } from "../synthesize-workflow"
import type { TeamRunContext } from "../team-run-context"
import {
  withinWallClock,
  type TeamWaveRunnerDeps,
  type TeamWaveRunnerResult,
} from "../team-wave-runner"
import type { SquadPlanDesk } from "./desk"

export interface SquadPassesDeps extends Pick<
  TeamWaveRunnerDeps,
  | "initialConcurrency"
  | "wallClockTimeoutMs"
  | "satisfiedDependencyIds"
  | "signal"
  | "runWave"
  | "synthesize"
> {
  teamCtx: Pick<TeamRunContext, "team" | "blockedByCancelledTaskIds">
  desk: SquadPlanDesk
  /** The leg's own filter (`RunTeamLifecycleDeps.taskFilter`), asked of the live board. */
  taskFilter?: (task: AgentTeamTask) => boolean
}

/** Tasks still to do, and those that never will be: something they need was cancelled. */
function openWork(
  tasks: readonly AgentTeamTask[],
  taskFilter: SquadPassesDeps["taskFilter"]
): {
  open: AgentTeamTask[]
  blocked: Set<string>
} {
  const cancelled = new Set(tasks.filter((t) => t.status === "cancelled").map((t) => t.id))
  const blocked = new Set<string>()
  let open = tasks.filter((task) => isUnfinishedTask(task) && (taskFilter?.(task) ?? true))
  for (let before = -1; before !== blocked.size;) {
    before = blocked.size
    for (const task of open)
      if (task.dependencies.some((id) => cancelled.has(id) || blocked.has(id))) blocked.add(task.id)
    open = open.filter((task) => !blocked.has(task.id))
  }
  return { open, blocked }
}

export async function runSquadPasses(deps: SquadPassesDeps): Promise<TeamWaveRunnerResult> {
  return withinWallClock(deps, (signal, deadline) => runPasses({ ...deps, signal }, deadline))
}

async function runPasses(
  deps: SquadPassesDeps,
  deadline: number | undefined
): Promise<TeamWaveRunnerResult> {
  const { desk, signal, teamCtx } = deps
  const synthesize = deps.synthesize ?? synthesizeTeamWorkflow
  const aborted = new Promise<void>((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true })
  )
  const answered = () => Promise.race([desk.nextAnswer(), aborted])
  let waves = 0
  let lastResult: TeamWaveRunnerResult["lastResult"]
  const ended = (
    status: TeamWaveRunnerResult["status"],
    error?: TeamWaveRunnerResult["error"]
  ): TeamWaveRunnerResult => ({
    status,
    waves,
    ...(lastResult ? { lastResult } : {}),
    ...(error ? { error } : {}),
  })

  for (;;) {
    if (signal.aborted) return ended("cancelled")
    const tasks = desk.tasks()
    const { open, blocked } = openWork(tasks, deps.taskFilter)
    teamCtx.blockedByCancelledTaskIds?.clear()
    for (const id of blocked) teamCtx.blockedByCancelledTaskIds?.add(id)
    if (open.length === 0) {
      if (desk.waiting() === 0) return ended("succeeded")
      await answered()
      continue
    }

    const openIds = new Set(open.map((task) => task.id))
    const before = desk.planVersion()
    try {
      const { workflow } = synthesize({
        team: teamCtx.team,
        tasks: open,
        initialConcurrency: deps.initialConcurrency,
        ...(deadline !== undefined
          ? { wallClockTimeoutMs: Math.max(1, deadline - Date.now()) }
          : {}),
        satisfiedDependencyIds: new Set([
          ...(deps.satisfiedDependencyIds ?? []),
          ...tasks.filter((task) => !openIds.has(task.id)).map((task) => task.id),
        ]),
      })
      lastResult = await deps.runWave(workflow, signal)
    } catch (error) {
      if (signal.aborted) return ended("cancelled")
      return ended("failed", { message: error instanceof Error ? error.message : String(error) })
    }
    waves += 1
    if (lastResult.status !== "succeeded")
      return ended(
        lastResult.status === "cancelled" ? "cancelled" : "failed",
        lastResult.error ?? undefined
      )

    const left = desk.tasks().filter((task) => openIds.has(task.id) && isUnfinishedTask(task))
    if (left.length === open.length && desk.planVersion() === before) {
      // Nothing started and the plan is the same: only a person's answer can
      // change that. Without one to wait for, another pass would do the same.
      if (desk.waiting() === 0)
        return ended("failed", {
          message: `no task could start: ${left.map((task) => task.title).join(", ")}`,
        })
      await answered()
    }
  }
}
