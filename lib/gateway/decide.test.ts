import { resolveGatewayDecision } from "./decide"
import {
  ProviderRoutingEngine,
  RoutingNoCandidatesError,
} from "@cognia/provider-routing/provider-routing-engine"
import type { AppSettings } from "@cognia/agent-config-types"
import {
  registerPluginSubscriptionProvider,
  unregisterSubscriptionProvidersByPlugin,
} from "@/lib/subscription/core/provider-registry"
import type { RoutingRequest } from "@cognia/provider-types/auto-router"
import type { ModelMappingEntry } from "@cognia/provider-types/model-mapping"

const settings = {} as AppSettings

/** An engine that answers with these candidates and records what it was asked. */
function engineReturning(orderedCandidates: ModelMappingEntry[], seen: RoutingRequest[] = []) {
  return {
    planRoute: async (request: RoutingRequest) => {
      seen.push(request)
      if (orderedCandidates.length === 0) throw new RoutingNoCandidatesError("fast")
      return { orderedCandidates }
    },
  } as unknown as ProviderRoutingEngine
}

/** The routing request the engine gets for this decide request. */
async function askedOf(
  request: Omit<Parameters<typeof resolveGatewayDecision>[0], "requestId">,
  under: AppSettings = settings
): Promise<RoutingRequest> {
  const seen: RoutingRequest[] = []
  await resolveGatewayDecision({ requestId: "r", ...request }, engineReturning([], seen), under)
  return seen[0]
}

function engineThrowing(err: unknown): ProviderRoutingEngine {
  return {
    planRoute: async () => {
      throw err
    },
  } as unknown as ProviderRoutingEngine
}

const req = { requestId: "r1", model: "fast" }

describe("resolveGatewayDecision", () => {
  it("returns the ordered candidates as plain pairs", async () => {
    const engine = engineReturning([
      { providerId: "groq", modelId: "llama", weight: 2 },
      { providerId: "openai", modelId: "gpt-4o-mini" },
    ])
    await expect(resolveGatewayDecision(req, engine, settings)).resolves.toEqual([
      { providerId: "groq", modelId: "llama" },
      { providerId: "openai", modelId: "gpt-4o-mini" },
    ])
  })

  it("moves from a plan to a key only on an alias of the user's own", async () => {
    const id = registerPluginSubscriptionProvider(
      {
        id: "plan",
        name: "plan",
        baseUrl: "https://plan.example/v1",
        protocol: "openai",
        models: ["m"],
        billingMode: "subscription",
      },
      "decide-test"
    )
    try {
      const orderedCandidates = [
        { providerId: id, modelId: "m" },
        { providerId: "openai", modelId: "m" },
      ]
      const decided = (mayChangePayer?: true) =>
        resolveGatewayDecision(
          req,
          {
            planRoute: async () => ({ orderedCandidates, mayChangePayer }),
          } as unknown as ProviderRoutingEngine,
          settings
        )
      expect(await decided()).toEqual(orderedCandidates.slice(0, 1))
      expect(await decided(true)).toEqual(orderedCandidates)
    } finally {
      unregisterSubscriptionProvidersByPlugin("decide-test")
    }
  })

  it("returns [] when nothing may serve the request, so the gateway uses its snapshot", async () => {
    await expect(resolveGatewayDecision(req, engineReturning([]), settings)).resolves.toEqual([])
  })

  it("falls back to the gateway snapshot when planning exceeds the decision deadline", async () => {
    const engine = {
      planRoute: () => new Promise(() => undefined),
    } as unknown as ProviderRoutingEngine
    await expect(resolveGatewayDecision(req, engine, settings, 5)).resolves.toEqual([])
  })

  it("re-throws unexpected errors", async () => {
    await expect(
      resolveGatewayDecision(req, engineThrowing(new Error("boom")), settings)
    ).rejects.toThrow("boom")
  })

  it.each(["auto", "Auto", "AUTO"])("asks for Auto itself when the model is %s", async (model) => {
    expect((await askedOf({ model })).selection).toEqual({ kind: "auto" })
  })

  it("asks for any other name as an alias", async () => {
    expect((await askedOf({ model: "fast" })).selection).toEqual({ kind: "alias", alias: "fast" })
  })

  it("tells the engine what the request needs", async () => {
    const facts = {
      promptText: "hi",
      estimatedInputTokens: 42,
      requirements: { tools: true, vision: true },
      taskHints: { attachmentKinds: ["image" as const], messageCount: 3, toolCount: 2 },
      sessionId: "gw-cc-abc",
    }
    expect(await askedOf({ model: "fast", ...facts })).toMatchObject({
      surface: "gateway",
      ...facts,
    })
  })

  it("leaves out what the gateway did not say", async () => {
    const asked = await askedOf({ model: "fast" })
    for (const field of ["sessionId", "requirements", "taskHints", "promptText"]) {
      expect(asked).not.toHaveProperty(field)
    }
  })

  const governed = {
    routingConfig: { strategy: "cost" },
    autoRouting: {
      enabled: true,
      candidateAliases: ["cheap", "smart"],
      thresholds: { balanced: 0.2, powerful: 0.5 },
      dataPolicy: { locality: "any", excludedProviderIds: ["cloud"] },
      fallbackTier: "smart",
    },
  } as unknown as AppSettings

  it("plans under the user's own routing settings", async () => {
    expect(await askedOf({ model: "auto" }, governed)).toMatchObject({
      strategy: "cost",
      candidateAliases: ["cheap", "smart"],
      thresholds: { balanced: 0.2, powerful: 0.5 },
      dataPolicy: { locality: "any", excludedProviderIds: ["cloud"] },
      autoFallback: { alias: "smart" },
    })
  })

  it("narrows the policy to local providers when the caller asks for that", async () => {
    expect((await askedOf({ model: "auto", localOnly: true }, governed)).dataPolicy).toEqual({
      locality: "local-only",
      excludedProviderIds: ["cloud"],
    })
  })
})
