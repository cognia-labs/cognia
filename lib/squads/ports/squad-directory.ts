// The squads module's implementation of the `squad-directory` port
// (`types/modules/ports/squad-directory.ts`, ADR-0250 §14): the agent-team
// store's Squads, by id and name, for pickers in other modules.

import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type { SquadDirectoryEntry, SquadDirectoryPort } from "@/types/modules/ports/squad-directory"

let lastTeams: Record<string, AgentTeam> | undefined
let lastList: readonly SquadDirectoryEntry[] = []

function list(): readonly SquadDirectoryEntry[] {
  const teams = useAgentTeamStore.getState().teams
  if (teams !== lastTeams) {
    lastTeams = teams
    lastList = Object.values(teams)
      .map((team) => ({ id: team.id, name: team.name }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  }
  return lastList
}

export const port: SquadDirectoryPort = {
  list,
  subscribe: (onChange) =>
    useAgentTeamStore.subscribe((state, previous) => {
      if (state.teams !== previous.teams) onChange()
    }),
}
