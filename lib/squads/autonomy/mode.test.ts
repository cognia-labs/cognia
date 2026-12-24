import type { TeamGovernancePolicy } from "@cognia/plugin-contract/types/agent/agent-team"

import { resolveEffectiveSquadBudget } from "../gates/budget-guard"
import { isAutonomousSquad } from "./mode"

describe("isAutonomousSquad", () => {
  it("needs both the mode and a token budget", () => {
    expect(isAutonomousSquad(undefined)).toBe(false)
    expect(isAutonomousSquad({ executionMode: "coordinated", tokenBudget: 100_000 })).toBe(false)
    expect(isAutonomousSquad({ executionMode: "autonomous" })).toBe(false)
    expect(isAutonomousSquad({ executionMode: "autonomous", tokenBudget: 0 })).toBe(false)
    expect(isAutonomousSquad({ executionMode: "autonomous", tokenBudget: 100_000 })).toBe(true)
  })

  it("holds an autonomous Squad to its whole budget, whatever the policy says", () => {
    const governancePolicy = {
      budget: { tokenBudget: 50_000, criticalThreshold: 0.6, onCritical: "notify" as const },
    } as TeamGovernancePolicy
    expect(
      resolveEffectiveSquadBudget({ executionMode: "autonomous", governancePolicy })
    ).toMatchObject({ limit: 50_000, critAt: 1, onCritical: "pause_for_review" })
    expect(
      resolveEffectiveSquadBudget({ executionMode: "coordinated", governancePolicy })
    ).toMatchObject({ limit: 50_000, critAt: 0.8, onCritical: "notify" })
  })
})
