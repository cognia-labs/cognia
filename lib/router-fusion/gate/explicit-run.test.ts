import type { AppSettings } from "@cognia/agent-config-types"
import { EXECUTABLE_MODES } from "@/lib/router-fusion/api/run-api"

import { __resetBreakerForTesting, recordFusionFault } from "./breaker"
import { RouterFusionInfrastructureError, RouterFusionRefusalError } from "./faults"
import {
  __resetFusionScopesForTesting,
  DELEGATE_DELIVERY_CHOICES,
  delegateDeliveryOf,
  FUSION_ACTION_CHOICES,
  fusionWorkspaceRootOf,
  fusionActionChoiceOf,
  fusionActionRequested,
  fusionAncestorActive,
  isFusionActionChoice,
  runExplicitAgentFusionTurn,
  validateFusionActionChoice,
  type ExplicitFusionTurnInput,
} from "./explicit-run"
import type { RouterFusionHost } from "./load-engine"

const ON = {
  routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } },
} as unknown as AppSettings
const OFF = {
  routerFusion: { enabled: false, surfaces: { agentsWorkflows: true } },
} as unknown as AppSettings
/** Router + Fusion on, its ledger of ordinary Agent/workflow calls off. */
const LEDGER_OFF = {
  routerFusion: { enabled: true, surfaces: { agentsWorkflows: false } },
} as unknown as AppSettings

const ANSWER = {
  kind: "answered" as const,
  runId: "run-1",
  mode: "panel" as const,
  text: "checked",
  qualityStatus: "accepted" as const,
  usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
  spentMicrousd: 1234,
  modelCalls: 3,
  warnings: [],
}

function hostWith(run: (input: unknown) => Promise<unknown>): () => Promise<RouterFusionHost> {
  return async () => ({ runAgentsWorkflowsFusion: run }) as unknown as RouterFusionHost
}

function turn(overrides: Partial<ExplicitFusionTurnInput> = {}): ExplicitFusionTurnInput {
  return {
    mode: "panel",
    origin: "agent",
    featureId: "teammate:tm1",
    messages: [{ role: "user", content: "compare the two tariffs" }],
    settings: ON,
    loadHost: hostWith(async () => ANSWER),
    ...overrides,
  }
}

beforeEach(() => {
  __resetBreakerForTesting()
  __resetFusionScopesForTesting()
})

describe("action choices", () => {
  it("reads any stored value back as a choice, defaulting to auto", () => {
    expect(fusionActionChoiceOf("cascade")).toBe("cascade")
    expect(fusionActionChoiceOf("nonsense")).toBe("auto")
    expect(fusionActionChoiceOf(undefined)).toBe("auto")
    expect(isFusionActionChoice("panel")).toBe(true)
    expect(isFusionActionChoice("Panel")).toBe(false)
    expect(fusionActionRequested("auto")).toBe(false)
    expect(fusionActionRequested(undefined)).toBe(false)
    expect(fusionActionRequested("direct")).toBe(true)
  })

  it("offers exactly the modes this build executes", () => {
    expect(FUSION_ACTION_CHOICES.filter((choice) => choice !== "auto")).toEqual([
      ...EXECUTABLE_MODES,
    ])
  })
})

describe("validateFusionActionChoice", () => {
  it("accepts auto whatever the settings say", () => {
    expect(
      validateFusionActionChoice({ action: "auto", settings: OFF, hasWorkspace: false })
    ).toBeNull()
    expect(
      validateFusionActionChoice({ action: undefined, settings: OFF, hasWorkspace: false })
    ).toBeNull()
  })

  it("refuses a chosen mode the current settings do not allow", () => {
    expect(
      validateFusionActionChoice({ action: "cascade", settings: OFF, hasWorkspace: true })
    ).toBe("routerFusionOff")
    expect(
      validateFusionActionChoice({ action: "cascade", settings: ON, hasWorkspace: false })
    ).toBeNull()
    // A mode chosen by name needs Router + Fusion, not the surface's ordinary ledger.
    expect(
      validateFusionActionChoice({ action: "panel", settings: LEDGER_OFF, hasWorkspace: false })
    ).toBeNull()
  })

  it("refuses delegate without a workspace, and allows it with one", () => {
    expect(
      validateFusionActionChoice({ action: "delegate", settings: ON, hasWorkspace: false })
    ).toBe("workspaceRequired")
    expect(
      validateFusionActionChoice({ action: "delegate", settings: ON, hasWorkspace: true })
    ).toBeNull()
    // Only delegate edits files; the other modes need no workspace at all.
    expect(
      validateFusionActionChoice({ action: "panel", settings: ON, hasWorkspace: false })
    ).toBeNull()
  })
})

describe("delegate delivery", () => {
  it("reads anything but an explicit workspace delivery as a patch", () => {
    expect(DELEGATE_DELIVERY_CHOICES).toEqual(["patch_only", "workspace_updated"])
    expect(delegateDeliveryOf("workspace_updated")).toBe("workspace_updated")
    for (const value of [undefined, null, "patch_only", "overwrite", 1]) {
      expect(delegateDeliveryOf(value)).toBe("patch_only")
    }
  })
})

describe("fusionWorkspaceRootOf", () => {
  it("answers null for a caller with no project, without looking anything up", async () => {
    await expect(fusionWorkspaceRootOf(null)).resolves.toBeNull()
    await expect(fusionWorkspaceRootOf(undefined)).resolves.toBeNull()
  })
})

describe("runExplicitAgentFusionTurn", () => {
  it("[ACC:OFF-AGENTS] skips, and loads nothing, while Router + Fusion is off", async () => {
    const loadHost = jest.fn(hostWith(async () => ANSWER))
    const outcome = await runExplicitAgentFusionTurn(turn({ settings: OFF, loadHost }))
    expect(outcome).toEqual({ kind: "skipped" })
    expect(loadHost).not.toHaveBeenCalled()
  })

  it("runs a mode chosen by name while the surface's ordinary ledger is off", async () => {
    const outcome = await runExplicitAgentFusionTurn(
      turn({ settings: LEDGER_OFF, loadHost: hostWith(async () => ANSWER) })
    )
    expect(outcome).toMatchObject({ kind: "answered", runId: "run-1" })
  })

  it("runs the chosen mode and hands back the run's answer", async () => {
    const seen: unknown[] = []
    const outcome = await runExplicitAgentFusionTurn(
      turn({
        loadHost: hostWith(async (call) => {
          seen.push(call)
          return ANSWER
        }),
      })
    )
    expect(outcome).toMatchObject({ kind: "answered", text: "checked", runId: "run-1" })
    expect(seen[0]).toMatchObject({
      mode: "panel",
      origin: "agent",
      featureId: "teammate:tm1",
      hasFusionAncestor: false,
      jsonSchema: null,
    })
  })

  it("runs delegate now that this build executes it", async () => {
    const seen: Array<{ mode?: string }> = []
    const outcome = await runExplicitAgentFusionTurn(
      turn({
        mode: "delegate",
        workspaceId: "project-1",
        loadHost: hostWith(async (call) => {
          seen.push(call as { mode?: string })
          return { ...ANSWER, mode: "delegate" as const }
        }),
      })
    )
    expect(outcome).toMatchObject({ kind: "answered", mode: "delegate" })
    expect(seen[0]?.mode).toBe("delegate")
  })

  it("hands the host the caller's run and the delegate delivery", async () => {
    const seen: Array<Record<string, unknown>> = []
    await runExplicitAgentFusionTurn(
      turn({
        mode: "delegate",
        workspaceId: "project-1",
        workspaceRoot: "/repo",
        parentExecutionRunId: "execution:workflow:wf-1",
        delegateDelivery: "workspace_updated",
        loadHost: hostWith(async (call) => {
          seen.push(call as Record<string, unknown>)
          return { ...ANSWER, mode: "delegate" as const }
        }),
      })
    )
    expect(seen[0]).toMatchObject({
      workspaceRoot: "/repo",
      parentExecutionRunId: "execution:workflow:wf-1",
      delegateDelivery: "workspace_updated",
    })
    // Without them the host is told there is no parent and no delivery choice.
    await runExplicitAgentFusionTurn(
      turn({
        loadHost: hostWith(async (call) => {
          seen.push(call as Record<string, unknown>)
          return ANSWER
        }),
      })
    )
    expect(seen[1]).toMatchObject({ parentExecutionRunId: null })
    expect(seen[1]).not.toHaveProperty("delegateDelivery")
  })

  it("[ACC:ISO-03] fails explicitly on a tripped surface instead of answering some other way", async () => {
    recordFusionFault("agentsWorkflows", "db_unavailable", 1, Date.now())
    await expect(runExplicitAgentFusionTurn(turn())).rejects.toMatchObject({
      code: "ROUTER_FUSION_UNAVAILABLE",
    })
  })

  it("[ACC:ISO-03] turns an infrastructure fault into ROUTER_FUSION_UNAVAILABLE, never an ordinary turn", async () => {
    await expect(
      runExplicitAgentFusionTurn(
        turn({
          loadHost: async () => {
            throw new RouterFusionInfrastructureError("db_unavailable", "closed")
          },
        })
      )
    ).rejects.toMatchObject({ code: "ROUTER_FUSION_UNAVAILABLE" })
  })

  it("re-raises a refusal untouched: it is an answer, not a fault", async () => {
    await expect(
      runExplicitAgentFusionTurn(
        turn({
          loadHost: hostWith(async () => {
            throw new RouterFusionRefusalError("TENANT_BUDGET_EXHAUSTED", "no budget")
          }),
        })
      )
    ).rejects.toBeInstanceOf(RouterFusionRefusalError)
  })

  it("[ACC:INV-09] marks its scope so a turn started inside it has a fusion ancestor", async () => {
    let nested: boolean | undefined
    const outcome = await runExplicitAgentFusionTurn(
      turn({
        scopeId: "team-run-1",
        loadHost: hostWith(async () => {
          nested = fusionAncestorActive("team-run-1")
          return ANSWER
        }),
      })
    )
    expect(outcome.kind).toBe("answered")
    expect(nested).toBe(true)
    // The mark is released with the turn.
    expect(fusionAncestorActive("team-run-1")).toBe(false)
    expect(fusionAncestorActive(null)).toBe(false)
  })

  it("[ACC:INV-09] passes the ancestor flag through to the router", async () => {
    const seen: Array<{ hasFusionAncestor?: boolean }> = []
    const inner = hostWith(async (call) => {
      seen.push(call as { hasFusionAncestor?: boolean })
      return ANSWER
    })
    await runExplicitAgentFusionTurn(
      turn({
        scopeId: "run-a",
        loadHost: hostWith(async () => {
          await runExplicitAgentFusionTurn(turn({ scopeId: "run-a", loadHost: inner }))
          return ANSWER
        }),
      })
    )
    expect(seen[0]?.hasFusionAncestor).toBe(true)
  })

  it("lets a caller force the ancestor flag", async () => {
    const seen: Array<{ hasFusionAncestor?: boolean }> = []
    await runExplicitAgentFusionTurn(
      turn({
        hasFusionAncestor: true,
        loadHost: hostWith(async (call) => {
          seen.push(call as { hasFusionAncestor?: boolean })
          return ANSWER
        }),
      })
    )
    expect(seen[0]?.hasFusionAncestor).toBe(true)
  })
})
