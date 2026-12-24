// Storybook-only fixtures for the Agent Team subsystem (ADR-0022). Builds
// fully-typed `AgentTeam` / `AgentTeammate` records so team workspace panels
// and the plan-approval surfaces render without a live team runtime.
import type {
  AgentTeam,
  AgentTeamConfig,
  AgentTeammate,
} from "@cognia/plugin-contract/types/agent/agent-team"

const ZERO_TOKENS = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }

const DEFAULT_CONFIG: AgentTeamConfig = {
  maxTeammates: 5,
  maxConcurrentTeammates: 3,
  executionMode: "coordinated",
  displayMode: "expanded",
  requirePlanApproval: true,
}

const CREATED_AT = new Date("2026-06-29T00:00:00.000Z")

export function buildTeammate(over: Partial<AgentTeammate> = {}): AgentTeammate {
  return {
    id: "tm-lead",
    teamId: "team-1",
    name: "Lead",
    description: "Coordinates the team and proposes the plan.",
    role: "lead",
    status: "awaiting_approval",
    config: {},
    completedTaskIds: [],
    tokenUsage: { ...ZERO_TOKENS },
    progress: 0,
    createdAt: CREATED_AT,
    ...over,
  }
}

export function buildTeam(over: Partial<AgentTeam> = {}): AgentTeam {
  return {
    id: "team-1",
    name: "Bug-fix squad",
    description: "Reproduce, fix, and ship the reducer regression.",
    task: "Fix the off-by-one in the plan reducer and add a regression test.",
    status: "planning",
    config: DEFAULT_CONFIG,
    leadId: "tm-lead",
    teammateIds: ["tm-lead", "tm-coder"],
    taskIds: [],
    messageIds: [],
    progress: 20,
    totalTokenUsage: { ...ZERO_TOKENS },
    createdAt: CREATED_AT,
    ...over,
  }
}

export const SAMPLE_PROPOSED_PLAN = `1. Reproduce the failing test locally.
2. Trace the off-by-one in computePlanCounts.
3. Patch the reducer and add a regression test.
4. Run the full suite and open a PR.`
