import type { AppSettings, Character, ChatSession } from "@cognia/agent-config-types"

const resolveCharacterById = jest.fn<Promise<Character | undefined>, [id: string]>(
  async () => undefined
)
const createLlmClient = jest.fn((_config: unknown) => ({ complete: jest.fn() }))

jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: (id: string) => resolveCharacterById(id),
}))
jest.mock("@/lib/twin/distill/llm", () => ({
  createLlmClient: (config: unknown) => createLlmClient(config),
}))

import { buildAgentRoleLlmClient } from "./agent-role-client"
import { cheapestModelOf } from "@/lib/ai/background-model"
import { externalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"

beforeEach(() => jest.clearAllMocks())

function character(overrides: Partial<Character> = {}): Character {
  return {
    id: "agent-1",
    name: "Agent",
    avatarColor: "oklch(0.7 0.15 240)",
    systemPrompt: "Help the user.",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

const settings = {
  defaultProvider: "anthropic",
  defaultModel: "claude-sonnet-4-6",
  providerSettings: {
    anthropic: { enabled: true, apiKey: "sk-ant" },
    openai: { enabled: true, apiKey: "sk-openai", defaultModel: "gpt-4o" },
  },
} as unknown as AppSettings

const session = { id: "session-1", characterId: "agent-1" } as ChatSession

/** The provider and model the built client calls. */
async function modelFor(args: Partial<Parameters<typeof buildAgentRoleLlmClient>[0]>) {
  await buildAgentRoleLlmClient({
    role: "plan",
    session,
    appSettings: settings,
    featureId: "plan-decompose",
    ...args,
  })
  const config = createLlmClient.mock.calls.at(-1)?.[0] as { provider: string; model: string }
  return config && `${config.provider}/${config.model}`
}

it("uses the bound Agent planning target and provider", async () => {
  resolveCharacterById.mockResolvedValue(
    character({ providerId: "openai", modelRouting: { plan: "gpt-5" } })
  )
  expect(await modelFor({})).toBe("openai/gpt-5")
  expect(resolveCharacterById).toHaveBeenCalledWith("agent-1")
})

it("keeps a feature override above the Agent target", async () => {
  resolveCharacterById.mockResolvedValue(
    character({ providerId: "openai", modelRouting: { plan: "gpt-5" } })
  )
  expect(
    await modelFor({ override: { providerOverride: "anthropic", model: "claude-opus-5-5" } })
  ).toBe("anthropic/claude-opus-5-5")
})

it("keeps an explicit session model above the Agent semantic target", async () => {
  resolveCharacterById.mockResolvedValue(
    character({ providerId: "openai", modelRouting: { plan: "gpt-5" } })
  )
  expect(
    await modelFor({
      session: { ...session, providerOverride: "anthropic", model: "claude-opus-5-5" },
    })
  ).toBe("anthropic/claude-opus-5-5")
})

it("runs utility work on the cheap model of the Agent's provider, not on its chat model", async () => {
  resolveCharacterById.mockResolvedValue(character({ providerId: "openai", model: "gpt-5" }))
  expect(await modelFor({ role: "utility" })).toBe(`openai/${cheapestModelOf("openai", settings)}`)
})

it("uses the Agent's own utility model when it has one", async () => {
  resolveCharacterById.mockResolvedValue(
    character({ providerId: "openai", modelRouting: { utility: "gpt-4.1" } })
  )
  expect(
    await modelFor({
      role: "utility",
      session: { ...session, providerOverride: "anthropic", model: "claude-opus-5-5" },
    })
  ).toBe("openai/gpt-4.1")
})

it("does not fall back to an app default owned by an external agent", async () => {
  // The app-wide pair doubles as the external lane's default. This client is a
  // BYOK provider path, so an agent's own model id is not a fallback it can use.
  resolveCharacterById.mockResolvedValue(undefined)
  const model = await modelFor({
    appSettings: {
      ...settings,
      defaultModel: "commandcode/meta/muse-spark-1.3-contributor",
      defaultProvider: externalAgentProviderId("pi-rpc"),
    } as AppSettings,
  })
  expect(model).toMatch(/^anthropic\/claude-/)
})

describe("routing placeholder models", () => {
  const mapping = (alias: string, providerId: string, modelId: string) => ({
    id: `m-${alias}`,
    alias,
    providers: [{ providerId, modelId }],
    distribution: "priority",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })
  const withLadder = (enabled: boolean) =>
    ({
      ...settings,
      modelMappings: [
        mapping("fast", "openai", "gpt-4.1-nano"),
        mapping("powerful", "anthropic", "claude-opus-5-5"),
      ],
      autoRouting: { enabled, candidateAliases: ["fast", "powerful"] },
    }) as unknown as AppSettings
  const on = (model: string) => ({ id: "s1", model }) as ChatSession

  it("resolves an 'auto' session model through the role's tier while Auto is on", async () => {
    const appSettings = withLadder(true)
    expect(await modelFor({ role: "utility", session: on("auto"), appSettings })).toBe(
      "openai/gpt-4.1-nano"
    )
    expect(await modelFor({ role: "plan", session: on("auto"), appSettings })).toBe(
      "anthropic/claude-opus-5-5"
    )
  })

  it("resolves an alias to the model it stands for, not to the role's tier", async () => {
    expect(
      await modelFor({ role: "plan", session: on("fast"), appSettings: withLadder(false) })
    ).toBe("openai/gpt-4.1-nano")
  })

  it("counts 'auto' as no model while Auto is off", async () => {
    expect(await modelFor({ session: on("auto") })).toBe("anthropic/claude-sonnet-4-6")
  })

  it("leaves concrete models untouched even when aliases exist", async () => {
    expect(
      await modelFor({
        role: "execute",
        session: { ...on("gpt-4o"), providerOverride: "openai" } as ChatSession,
        appSettings: withLadder(false),
      })
    ).toBe("openai/gpt-4o")
  })
})
