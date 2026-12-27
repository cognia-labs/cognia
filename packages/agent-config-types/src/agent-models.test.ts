import type { Character } from "./index"
import {
  agentModelFields,
  agentModelsOf,
  agentModelTarget,
  agentRoleModel,
  completeAgentModelPatch,
  sameAgentModels,
  withAgentModel,
  type ProviderOfModel,
} from "./agent-models"

const providerOf: ProviderOfModel = ({ model, providerId }) =>
  model === "auto" || (model === "fast" && providerId !== "has-fast")
    ? undefined
    : (providerId ?? "default-one")

describe("agentModelTarget", () => {
  it("reads the agent's model as its execute model only", () => {
    const agent = { model: "sonnet", providerId: "anthropic" }
    expect(agentModelTarget("execute", agent)).toEqual({ model: "sonnet", providerId: "anthropic" })
    expect(agentModelTarget("plan", agent).model).toBeUndefined()
    expect(agentModelTarget("utility", agent).model).toBeUndefined()
  })

  it("answers each role with its own provider, else the agent's", () => {
    const agent = {
      model: "old",
      providerId: "anthropic",
      modelRouting: { plan: "gpt", planProviderId: "openai", execute: "sonnet", utility: "haiku" },
    }
    expect(agentModelTarget("plan", agent)).toEqual({ model: "gpt", providerId: "openai" })
    expect(agentModelTarget("execute", agent)).toEqual({ model: "sonnet", providerId: "anthropic" })
    expect(agentModelTarget("utility", agent)).toEqual({ model: "haiku", providerId: "anthropic" })
  })

  it("reads a choice without a provider as one, whatever the agent's own is", () => {
    const agent = {
      model: "sonnet",
      providerId: "has-fast",
      modelRouting: { plan: "fast", planProviderId: null },
    }
    expect(agentModelTarget("plan", agent)).toEqual({ model: "fast" })
  })

  it("ignores a blank target and a provider left without its model", () => {
    const agent = {
      providerId: "anthropic",
      modelRouting: { execute: "  ", planProviderId: "openai" },
    }
    expect(agentModelTarget("execute", agent)).toEqual({ providerId: "anthropic" })
    expect(agentModelTarget("plan", agent)).toEqual({ providerId: "anthropic" })
  })
})

describe("agentModelFields", () => {
  it("writes back what was stored, without inventing a provider", () => {
    const stored = { model: "e", providerId: "openai", modelRouting: { plan: "p" } }
    expect(agentModelFields(agentModelsOf(stored))).toEqual(stored)
  })

  it("keeps the agent's own model in one place", () => {
    const older = { model: "old", providerId: "openai", modelRouting: { execute: "gpt" } }
    expect(agentModelFields(agentModelsOf(older))).toEqual({ model: "gpt", providerId: "openai" })
  })
})

describe("withAgentModel", () => {
  const openai = { model: "gpt", providerId: "openai" }

  it("keeps the roles that shared the old provider on it when the agent's model moves", () => {
    const models = agentModelsOf({
      ...openai,
      modelRouting: { plan: "gpt-pro", utility: "haiku", utilityProviderId: "anthropic" },
    })
    const next = withAgentModel(
      models,
      "execute",
      { model: "opus", providerId: "anthropic" },
      providerOf
    )
    expect(agentModelFields(next)).toEqual({
      model: "opus",
      providerId: "anthropic",
      modelRouting: {
        plan: "gpt-pro",
        planProviderId: "openai",
        utility: "haiku",
        utilityProviderId: "anthropic",
      },
    })
  })

  it("leaves Auto and an alias without a provider", () => {
    const models = agentModelsOf({ ...openai, modelRouting: { plan: "fast", utility: "auto" } })
    const next = withAgentModel(
      models,
      "execute",
      { model: "opus", providerId: "anthropic" },
      providerOf
    )
    expect(agentModelFields(next).modelRouting).toEqual({
      plan: "fast",
      planProviderId: null,
      utility: "auto",
      utilityProviderId: null,
    })
  })

  it("keeps a role where it ran when no provider was saved anywhere", () => {
    const next = withAgentModel(
      agentModelsOf({ modelRouting: { plan: "opus", utility: "auto" } }),
      "execute",
      { model: "gpt", providerId: "openai" },
      providerOf
    )
    expect(agentModelFields(next).modelRouting).toEqual({
      plan: "opus",
      planProviderId: "default-one",
      utility: "auto",
      utilityProviderId: null,
    })
  })

  it("changes only the role that was picked", () => {
    const models = agentModelsOf(openai)
    const next = withAgentModel(models, "plan", { model: "fast" }, providerOf)
    expect(next.execute).toBe(models.execute)
    expect(agentModelFields(next).modelRouting).toEqual({ plan: "fast", planProviderId: null })
  })

  it("clears every model field when the last model is emptied", () => {
    expect(
      agentModelFields(withAgentModel(agentModelsOf(openai), "execute", {}, providerOf))
    ).toEqual({})
  })
})

describe("a role on a model that shares its name with an alias", () => {
  const change = (plan: { model: string; providerId?: string }, main: string) =>
    withAgentModel(
      { plan, execute: { model: "m", providerId: main }, utility: {} },
      "execute",
      { model: "other", providerId: "elsewhere" },
      providerOf
    ).plan

  it("keeps the provider it was saved with, or the one it shared when that one offers it", () => {
    expect(change({ model: "fast", providerId: "openai" }, "groq")).toEqual({
      model: "fast",
      providerId: "openai",
    })
    expect(change({ model: "fast" }, "has-fast")).toEqual({ model: "fast", providerId: "has-fast" })
    expect(change({ model: "fast" }, "groq")).toEqual({ model: "fast", providerId: null })
  })

  it("stays the alias once the alias was picked", () => {
    const models = agentModelsOf({ model: "m", providerId: "has-fast" })
    const picked = withAgentModel(models, "plan", { model: "fast" }, providerOf)
    expect(agentRoleModel(picked, "plan", providerOf)).toEqual({ model: "fast", providerId: null })
    const main = { model: "other", providerId: "elsewhere" }
    expect(withAgentModel(picked, "execute", main, providerOf).plan).toEqual({
      model: "fast",
      providerId: null,
    })
  })
})

describe("completeAgentModelPatch", () => {
  const agent = {
    model: "old",
    providerId: "openai",
    modelRouting: { execute: "gpt", plan: "gpt-pro" },
  }

  it("moves the agent to the patch's pair and replaces the older place", () => {
    const patch = { model: "opus", providerId: "anthropic" }
    expect(completeAgentModelPatch(agent, patch, providerOf)).toEqual({
      model: "opus",
      providerId: "anthropic",
      modelRouting: { plan: "gpt-pro", planProviderId: "openai" },
    })
  })

  it("does not carry the old provider over to another model", () => {
    const next = completeAgentModelPatch(agent, { model: "opus" }, providerOf)
    expect(next).toMatchObject({ model: "opus", providerId: undefined })
  })

  it("changes nothing when the patch repeats what the agent runs on", () => {
    for (const patch of [{ model: "gpt" }, { model: "gpt", providerId: "openai" }]) {
      expect(completeAgentModelPatch(agent, patch, providerOf)).toBe(patch)
    }
    expect(
      completeAgentModelPatch(agent, { model: "gpt", providerId: "relay" }, providerOf)
    ).toMatchObject({ model: "gpt", providerId: "relay" })
  })

  it("leaves a patch alone that names no model or carries every model field", () => {
    const rename: Partial<Character> = { name: "New" }
    expect(completeAgentModelPatch(agent, rename, providerOf)).toBe(rename)
    const whole = { model: "opus", providerId: "anthropic", modelRouting: undefined }
    expect(completeAgentModelPatch(agent, whole, providerOf)).toBe(whole)
  })
})

describe("sameAgentModels", () => {
  it("compares what the agents run on, wherever each one stores it", () => {
    const older = { providerId: "openai", modelRouting: { execute: "gpt" } }
    expect(sameAgentModels(older, { model: "gpt", providerId: "openai" })).toBe(true)
    expect(sameAgentModels(older, { model: "gpt", providerId: "relay" })).toBe(false)
    expect(sameAgentModels(older, { model: "gpt" })).toBe(false)
  })
})
