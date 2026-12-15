/**
 * @jest-environment node
 */
const mockBuildRendererLlmClient = jest.fn((_args: unknown) => ({ complete: async () => "{}" }))
jest.mock("@/lib/ai/renderer-llm-client", () => ({
  buildRendererLlmClient: (args: unknown) => mockBuildRendererLlmClient(args),
}))

import { AutoOrchestrationPiiError } from "@/lib/squads/auto/auto-orchestrate"
import type { AutoOrchestrationProposal } from "@/lib/squads/auto/types"
import type { LlmClient } from "@/lib/twin/distill/llm"

import { DEFAULT_RESOLVED_CONFIG, type ResolvedConfig } from "../../config/schema"
import type { TuiAction } from "../state/types"
import {
  resolveAutoOrchestrationClient,
  runAutoOrchestrationPlan,
  type AutoOrchestrateBaseDeps,
} from "./auto-orchestrate-shared"

const config: ResolvedConfig = { ...DEFAULT_RESOLVED_CONFIG, cwd: "/w" }
const stubClient: LlmClient = { complete: async () => "{}" }
const proposal: AutoOrchestrationProposal = {
  objective: "Audit auth",
  assessment: {
    recommendedPattern: "parallel_specialists",
    confidence: 0.9,
    reason: "r",
    factors: {
      taskComplexity: "moderate",
      specializationNeeded: true,
      contextIsolationNeeded: false,
      delegationCandidate: false,
      budgetPressure: "low",
    },
    createdAt: new Date(0),
  },
  roster: [],
  tasks: [],
}

function makeDeps(over: Partial<AutoOrchestrateBaseDeps> = {}) {
  const actions: TuiAction[] = []
  const deps: AutoOrchestrateBaseDeps = {
    dispatch: (a) => actions.push(a),
    config,
    sessionId: "s1",
    ensureDb: async () => undefined,
    resolveSettings: () => ({ locale: "en" }) as never,
    getSession: async () => ({ id: "s1" }) as never,
    buildClient: () => stubClient,
    plan: async () => proposal,
    ...over,
  }
  return { deps, actions }
}

beforeEach(() => {
  mockBuildRendererLlmClient.mockClear()
})

describe("resolveAutoOrchestrationClient", () => {
  it("opens the db, resolves settings + session, and books default client to agentsWorkflows", async () => {
    const order: string[] = []
    const { deps } = makeDeps({
      buildClient: undefined,
      ensureDb: async () => {
        order.push("ensureDb")
      },
      resolveSettings: () => {
        order.push("resolveSettings")
        return { k: 1 } as never
      },
      getSession: async (id) => {
        order.push(`getSession:${id}`)
        return { id } as never
      },
    })
    const res = await resolveAutoOrchestrationClient(deps)
    expect(order).toEqual(["ensureDb", "resolveSettings", "getSession:s1"])
    expect(res.appSettings).toEqual({ k: 1 })
    expect(res.client).not.toBeNull()
    expect(mockBuildRendererLlmClient).toHaveBeenCalledWith({
      session: { id: "s1" },
      appSettings: { k: 1 },
      featureId: "agent-team-auto",
      ledgerSurface: "agentsWorkflows",
      ledgerOrigin: "agent",
    })
  })
})

describe("runAutoOrchestrationPlan", () => {
  it("returns proposal, client, and appSettings on success and forwards panelSignal + signal", async () => {
    const ac = new AbortController()
    const plan = jest.fn(async () => proposal)
    const { deps, actions } = makeDeps({ signal: ac.signal, plan: plan as never })
    const result = await runAutoOrchestrationPlan(deps, {
      objective: "Audit auth",
      label: "Orchestrate",
      panelSignal: { panelNeeded: true },
    })
    expect(actions).toEqual([])
    expect(result).toEqual({
      proposal,
      client: stubClient,
      appSettings: { locale: "en" },
    })
    expect(plan).toHaveBeenCalledWith({
      objective: "Audit auth",
      client: stubClient,
      panelSignal: { panelNeeded: true },
      signal: ac.signal,
    })
  })

  it("notices and returns null when no renderer client is available", async () => {
    const plan = jest.fn()
    const { deps, actions } = makeDeps({ buildClient: () => null, plan })
    const result = await runAutoOrchestrationPlan(deps, {
      objective: "do it",
      label: "Auto-compose",
    })
    expect(result).toBeNull()
    expect(plan).not.toHaveBeenCalled()
    expect(actions[0]).toEqual({
      type: "NOTICE",
      message:
        "Auto-compose needs a provider with a renderer-side API key — configure one in settings.",
    })
  })

  it("surfaces PII refusals distinctly from generic planning errors", async () => {
    const pii = makeDeps({
      plan: async () => {
        throw new AutoOrchestrationPiiError()
      },
    })
    expect(
      await runAutoOrchestrationPlan(pii.deps, { objective: "secret", label: "Auto-compose" })
    ).toBeNull()
    expect(pii.actions[0]).toEqual({
      type: "NOTICE",
      message: "Auto-compose refused: the objective still contains sensitive data after redaction.",
    })

    const generic = makeDeps({
      plan: async () => {
        throw new Error("boom")
      },
    })
    expect(
      await runAutoOrchestrationPlan(generic.deps, { objective: "x", label: "Orchestrate" })
    ).toBeNull()
    expect(generic.actions[0]).toEqual({
      type: "NOTICE",
      message: "Orchestrate failed: boom",
    })
  })
})
