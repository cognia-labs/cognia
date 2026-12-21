/**
 * In-memory registry of currently executing Squad runs' workspace handles.
 *
 * A teammate calling `team_delegate(external | background)` runs inside a live
 * Squad run that already owns a prepared `durableEnvironment` and/or
 * `workspaceController` (ADR-0227). Keeping a lightweight `runId -> handle`
 * pointer here lets `delegation-orchestrator.ts` allocate an isolated child
 * worktree lease on the live run and enroll completed changes into
 * `integrateTeamRun`, without serializing runtime objects onto Zustand stores
 * or `TeamDispatchContext`.
 *
 * Registered by `runTeamLifecycle` and unregistered in its `finally`.
 */

import type { TeamRunContext } from "../team-run-context"

export interface ActiveSquadRunWorkspace {
  runId: string
  teamId: string
  durableEnvironment?: TeamRunContext["durableEnvironment"]
  workspaceController?: TeamRunContext["workspaceController"]
  personalExecutionRunId?: string
}

const activeRuns = new Map<string, ActiveSquadRunWorkspace>()
const activeRunByTeam = new Map<string, string>()

export function registerActiveSquadRunWorkspace(entry: ActiveSquadRunWorkspace): () => void {
  activeRuns.set(entry.runId, entry)
  activeRunByTeam.set(entry.teamId, entry.runId)
  return () => {
    if (activeRuns.get(entry.runId) === entry) activeRuns.delete(entry.runId)
    if (activeRunByTeam.get(entry.teamId) === entry.runId) activeRunByTeam.delete(entry.teamId)
  }
}

export function getActiveSquadRunWorkspace(
  runId?: string,
  teamId?: string
): ActiveSquadRunWorkspace | undefined {
  if (runId) {
    const direct = activeRuns.get(runId)
    if (direct) return direct
  }
  if (teamId) {
    const liveRunId = activeRunByTeam.get(teamId)
    if (liveRunId) return activeRuns.get(liveRunId)
  }
  return undefined
}

export function __resetActiveSquadRunWorkspacesForTesting(): void {
  activeRuns.clear()
  activeRunByTeam.clear()
}
