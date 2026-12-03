// Agent-team runs → pet events. Tracks each team so active runs project
// immediately on mount (F33), completed runs celebrate with 8 XP, failed runs
// emit `error` (0 XP), and cancelled/paused runs release as `idle` (0 XP) (F47).

import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import type { PetEmit } from "../pet-event-bus"

type TeamStatus = string

function isTeamActiveStatus(status: TeamStatus | undefined): boolean {
  return status === "executing" || status === "planning"
}

export function anyTeamActive(): boolean {
  return Object.values(useAgentTeamStore.getState().teams).some((t) =>
    isTeamActiveStatus(t?.status)
  )
}

export function wireAgentTeamSource(emit: PetEmit): () => void {
  const prevStatuses = new Map<string, TeamStatus>()
  const initialTeams = useAgentTeamStore.getState().teams
  for (const [teamId, team] of Object.entries(initialTeams)) {
    if (!team) continue
    prevStatuses.set(teamId, team.status)
    if (isTeamActiveStatus(team.status)) {
      emit({ source: "agent-team", kind: "teamRun", xp: 0, meta: { teamId } })
    }
  }

  return useAgentTeamStore.subscribe((state) => {
    const seen = new Set<string>()
    for (const [teamId, team] of Object.entries(state.teams)) {
      if (!team) continue
      seen.add(teamId)
      const prev = prevStatuses.get(teamId)
      prevStatuses.set(teamId, team.status)
      if (prev === team.status) continue

      const wasActive = isTeamActiveStatus(prev)
      const nowActive = isTeamActiveStatus(team.status)
      if (nowActive && !wasActive) {
        emit({ source: "agent-team", kind: "teamRun", xp: 0, meta: { teamId } })
      } else if (wasActive && !nowActive) {
        if (team.status === "completed") {
          emit({ source: "agent-team", kind: "success", xp: 8, meta: { teamId } })
        } else if (team.status === "failed") {
          emit({ source: "agent-team", kind: "error", xp: 0, meta: { teamId } })
        } else {
          emit({ source: "agent-team", kind: "idle", xp: 0, meta: { teamId } })
        }
      }
    }

    for (const [teamId, prev] of [...prevStatuses]) {
      if (seen.has(teamId)) continue
      prevStatuses.delete(teamId)
      if (isTeamActiveStatus(prev)) {
        emit({ source: "agent-team", kind: "idle", xp: 0, meta: { teamId } })
      }
    }
  })
}
