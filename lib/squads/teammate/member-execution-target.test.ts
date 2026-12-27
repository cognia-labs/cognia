import type { DeploymentProfile } from "@cognia/provider-types/provider-profile"
import { parseRateLimitCooldown } from "../gates/nudge-guard"
import {
  DEFAULT_DEPLOYMENT_COOLDOWN_MS,
  DeploymentPoolCoolingError,
  MAX_DEPLOYMENT_COOLDOWN_MS,
  TeammateBindingError,
  __resetDeploymentCooldownsForTests,
  coolDownDeployment,
  deploymentCooldownUntil,
  resolveMemberExecutionTarget,
  type ResolveMemberExecutionTargetInput,
} from "./member-execution-target"
import type { TeammateModelCatalog, TeammateModelSelection } from "./teammate-model-selection"

const NOW = 1_000_000

function deployment(id: string, extra: Partial<DeploymentProfile> = {}): DeploymentProfile {
  return {
    id,
    providerRef: id,
    endpoint: `https://${id}.example`,
    transportProfileRef: "tp-openai",
    credentialProfileRef: { kind: "legacy-provider-settings", providerId: id },
    models: [],
    legacyProviderId: id,
    enabled: true,
    ...extra,
  }
}

const DEPLOYMENTS = [
  deployment("anthropic", { modelRoles: { primary: "claude-sonnet-4-6" } }),
  deployment("openai", { modelRoles: { primary: "gpt-5.6", fast: "gpt-5.6-mini" } }),
  deployment("relay", { modelRoles: { primary: "claude-sonnet-4-6" } }),
  deployment("off", { enabled: false }),
]

const catalog: TeammateModelCatalog = {
  providersServing: (model) =>
    model === "gpt-5.6" || model === "gpt-5.6-mini"
      ? ["openai"]
      : model.startsWith("claude")
        ? ["anthropic", "relay"]
        : [],
  isAlias: (model) => ["auto", "fast", "powerful"].includes(model),
  aliasModelFor: (alias, provider) =>
    alias === "fast" && provider === "anthropic"
      ? "claude-haiku-4-5"
      : alias === "powerful" && provider === "openai"
        ? "gpt-5.6-pro"
        : undefined,
}

const app: TeammateModelSelection = { source: "app" }

function resolve(
  selection: TeammateModelSelection,
  binding: Partial<ResolveMemberExecutionTargetInput["binding"]>,
  extra: Partial<ResolveMemberExecutionTargetInput> = {}
) {
  return resolveMemberExecutionTarget({
    selection,
    binding: { policy: {}, source: "member", ...binding },
    deployments: DEPLOYMENTS,
    catalog,
    now: NOW,
    ...extra,
  })
}

beforeEach(() => __resetDeploymentCooldownsForTests())

describe("resolveMemberExecutionTarget — pinned deployment", () => {
  it("runs a Squad default pin on its deployment's primary model", () => {
    expect(resolve(app, { source: "team-default", policy: { deploymentRef: "openai" } })).toEqual({
      ok: true,
      target: {
        provider: "openai",
        deploymentRef: "openai",
        model: "gpt-5.6",
        decidedBy: "binding",
      },
    })
  })

  it("keeps a lower level's model when the pinned deployment serves it", () => {
    const result = resolve(
      { model: "claude-opus-4-8", source: "team" },
      { policy: { deploymentRef: "relay" } }
    )
    expect(result).toMatchObject({
      ok: true,
      target: { provider: "relay", model: "claude-opus-4-8" },
    })
  })

  it("lets a member's own pair beat the Squad default's pin", () => {
    const result = resolve(
      { provider: "anthropic", model: "claude-opus-4-8", source: "member" },
      { source: "team-default", policy: { deploymentRef: "openai", modelBindingRef: "fast" } }
    )
    expect(result).toEqual({
      ok: true,
      target: { provider: "anthropic", model: "claude-opus-4-8", decidedBy: "selection" },
    })
  })

  it("lets a member's binding beat the Squad default pair", () => {
    const result = resolve(
      { provider: "anthropic", model: "claude-opus-4-8", source: "team" },
      { policy: { deploymentRef: "openai" } }
    )
    expect(result).toMatchObject({
      ok: true,
      target: { provider: "openai", model: "gpt-5.6", decidedBy: "binding" },
    })
  })

  it("refuses a member whose own provider and own pin disagree", () => {
    expect(
      resolve({ provider: "anthropic", source: "member" }, { policy: { deploymentRef: "openai" } })
    ).toEqual({
      ok: false,
      diagnostic: {
        code: "provider_conflict",
        fix: "member",
        deploymentRef: "openai",
        providerId: "anthropic",
      },
    })
  })

  it("refuses a member model its own pin cannot serve", () => {
    expect(
      resolve(
        { model: "claude-opus-4-8", source: "member" },
        { policy: { deploymentRef: "openai" } }
      )
    ).toMatchObject({ ok: false, diagnostic: { code: "model_conflict", model: "claude-opus-4-8" } })
  })

  it("lets a managed binding beat everything", () => {
    const result = resolve(
      { provider: "anthropic", model: "claude-opus-4-8", source: "member" },
      { source: "managed", policy: { deploymentRef: "openai" } }
    )
    expect(result).toMatchObject({ ok: true, target: { provider: "openai", model: "gpt-5.6" } })
  })

  it("accepts the worker's old provider: prefix", () => {
    expect(resolve(app, { policy: { deploymentRef: "provider:openai" } })).toMatchObject({
      ok: true,
      target: { deploymentRef: "openai", provider: "openai" },
    })
  })

  it("diagnoses an unknown or disabled pinned deployment", () => {
    expect(resolve(app, { policy: { deploymentRef: "ghost" } })).toEqual({
      ok: false,
      diagnostic: { code: "deployment_unknown", fix: "member", deploymentRef: "ghost" },
    })
    expect(resolve(app, { policy: { deploymentRef: "off" } })).toEqual({
      ok: false,
      diagnostic: {
        code: "deployment_disabled",
        fix: "provider",
        deploymentRef: "off",
        providerId: "off",
      },
    })
  })

  it("lets a legacy member provider through without a profile row", () => {
    // `migrateTeammateExecutionBinding` pins `deploymentRef: provider`; a
    // provider the profile store has not derived yet still names its deployment.
    const result = resolve(
      { provider: "custom-gw", model: "m1", source: "member" },
      { policy: { deploymentRef: "custom-gw" } },
      { implicitBinding: true }
    )
    expect(result).toEqual({
      ok: true,
      target: {
        provider: "custom-gw",
        deploymentRef: "custom-gw",
        model: "m1",
        decidedBy: "binding",
      },
    })
  })
})

describe("resolveMemberExecutionTarget — budget on a derived binding", () => {
  it("lets the budget alias replace a pair whose binding only restates the member provider", () => {
    expect(
      resolve(
        { model: "fast", alias: true, source: "budget" },
        { policy: { deploymentRef: "openai" } },
        { implicitBinding: true }
      )
    ).toEqual({ ok: true, target: { model: "fast", alias: true, decidedBy: "selection" } })
  })
})

describe("resolveMemberExecutionTarget — model roles", () => {
  it("resolves a role from the deployment's own roles first", () => {
    expect(resolve(app, { policy: { deploymentRef: "openai", modelBindingRef: "fast" } })).toEqual({
      ok: true,
      target: {
        provider: "openai",
        deploymentRef: "openai",
        model: "gpt-5.6-mini",
        modelRole: "fast",
        decidedBy: "binding",
      },
    })
  })

  it("falls back to the same-named alias's entry for the deployment's provider", () => {
    expect(
      resolve(app, { policy: { deploymentRef: "anthropic", modelBindingRef: "fast" } })
    ).toMatchObject({ ok: true, target: { model: "claude-haiku-4-5", modelRole: "fast" } })
  })

  it("diagnoses a role nothing defines for the pinned provider", () => {
    expect(resolve(app, { policy: { deploymentRef: "relay", modelBindingRef: "fast" } })).toEqual({
      ok: false,
      diagnostic: {
        code: "role_unresolved",
        fix: "routing",
        role: "fast",
        deploymentRef: "relay",
        providerId: "relay",
      },
    })
  })

  it("lets a role with no pinned provider route through its alias", () => {
    expect(resolve(app, { policy: { modelBindingRef: "fast" } })).toEqual({
      ok: true,
      target: { model: "fast", alias: true, modelRole: "fast", decidedBy: "binding" },
    })
  })

  it("resolves a role on the provider a lower level names", () => {
    expect(
      resolve({ provider: "openai", source: "team" }, { policy: { modelBindingRef: "powerful" } })
    ).toMatchObject({ ok: true, target: { provider: "openai", model: "gpt-5.6-pro" } })
  })

  it("refuses a member model that contradicts its own role", () => {
    expect(
      resolve(
        { provider: "openai", model: "gpt-5.6", source: "member" },
        { policy: { deploymentRef: "openai", modelBindingRef: "fast" } }
      )
    ).toMatchObject({ ok: false, diagnostic: { code: "model_conflict", role: "fast" } })
  })

  it("lets a budget downshift take the cheap alias on a pinned deployment, never moving it", () => {
    expect(
      resolve(
        { model: "fast", alias: true, source: "budget" },
        { policy: { deploymentRef: "anthropic" } }
      )
    ).toMatchObject({
      ok: true,
      target: { provider: "anthropic", deploymentRef: "anthropic", model: "claude-haiku-4-5" },
    })
    expect(
      resolve(
        { model: "fast", alias: true, source: "budget" },
        { policy: { deploymentRef: "relay" } }
      )
    ).toMatchObject({ ok: true, target: { provider: "relay", model: "claude-sonnet-4-6" } })
  })

  it("lets a member's routing alias beat a Squad default pin it has no entry on", () => {
    expect(
      resolve(
        { model: "auto", alias: true, source: "member" },
        { source: "team-default", policy: { deploymentRef: "relay" } }
      )
    ).toEqual({ ok: true, target: { model: "auto", alias: true, decidedBy: "selection" } })
  })
})

describe("resolveMemberExecutionTarget — credentials", () => {
  it("canonicalises the deployment's own credential", () => {
    expect(
      resolve(app, {
        policy: { deploymentRef: "openai", credentialProfileRef: " credential:openai " },
      })
    ).toMatchObject({ ok: true, target: { credentialProfileRef: "credential:openai" } })
  })

  it("diagnoses a reference that names no slot, or another deployment's credential", () => {
    expect(
      resolve(app, { policy: { deploymentRef: "openai", credentialProfileRef: "sk-live-abc" } })
    ).toMatchObject({ ok: false, diagnostic: { code: "credential_invalid" } })
    expect(
      resolve(app, {
        policy: { deploymentRef: "openai", credentialProfileRef: "credential:anthropic" },
      })
    ).toMatchObject({
      ok: false,
      diagnostic: { code: "credential_mismatch", credentialRef: "credential:anthropic" },
    })
  })
})

describe("resolveMemberExecutionTarget — deployment pool", () => {
  it("diagnoses an empty pool and a pool of unknown or disabled deployments", () => {
    expect(resolve(app, { candidateIds: [" "] })).toMatchObject({
      ok: false,
      diagnostic: { code: "pool_empty" },
    })
    expect(resolve(app, { candidateIds: ["ghost", "off"] })).toMatchObject({
      ok: false,
      diagnostic: { code: "pool_unavailable" },
    })
  })

  it("picks the first healthy candidate and records the pool", () => {
    expect(resolve(app, { candidateIds: ["ghost", "openai", "anthropic"] })).toEqual({
      ok: true,
      target: {
        provider: "openai",
        deploymentRef: "openai",
        model: "gpt-5.6",
        pool: ["ghost", "openai", "anthropic"],
        decidedBy: "binding",
      },
    })
  })

  it("skips a deployment cooling down after a rate limit, and tried or unhealthy ones", () => {
    coolDownDeployment("openai", 30_000, NOW)
    expect(resolve(app, { candidateIds: ["openai", "anthropic", "relay"] })).toMatchObject({
      ok: true,
      target: { deploymentRef: "anthropic" },
    })
    expect(
      resolve(
        app,
        { candidateIds: ["openai", "anthropic", "relay"] },
        { exclude: new Set(["anthropic"]) }
      )
    ).toMatchObject({ ok: true, target: { deploymentRef: "relay" } })
    expect(
      resolve(
        app,
        { candidateIds: ["anthropic", "relay"] },
        { modelAvailable: (provider) => provider !== "anthropic" }
      )
    ).toMatchObject({ ok: true, target: { deploymentRef: "relay" } })
  })

  it("asks about the model each candidate would run, not about its provider", () => {
    const asked = (
      selection: TeammateModelSelection,
      policy: ResolveMemberExecutionTargetInput["binding"]["policy"] = {}
    ) => {
      const pairs: string[] = []
      resolve(
        selection,
        { policy, candidateIds: ["openai", "anthropic"] },
        {
          modelAvailable: (provider, model) => {
            pairs.push(`${provider}:${model}`)
            return provider === "anthropic"
          },
        }
      )
      return pairs
    }
    expect(asked(app)).toEqual(["openai:gpt-5.6", "anthropic:claude-sonnet-4-6"])
    expect(asked({ model: "claude-opus-4-8", source: "team" })).toEqual([
      "openai:gpt-5.6",
      "anthropic:claude-opus-4-8",
    ])
    expect(asked(app, { modelBindingRef: "fast" })).toEqual([
      "openai:gpt-5.6-mini",
      "anthropic:claude-haiku-4-5",
    ])
    expect(asked({ model: "fast", alias: true, source: "budget" })).toEqual([
      "openai:gpt-5.6",
      "anthropic:claude-haiku-4-5",
    ])
  })

  it("keeps an in-turn rotation on providers the caller can switch to", () => {
    expect(
      resolve(
        app,
        { candidateIds: ["openai", "anthropic"] },
        { acceptsProvider: (provider) => provider === "anthropic" }
      )
    ).toMatchObject({ ok: true, target: { deploymentRef: "anthropic" } })
  })

  it("waits as a rate limit when every candidate is cooling down", () => {
    coolDownDeployment("openai", 30_000, NOW)
    coolDownDeployment("anthropic", 90_000, NOW)
    let thrown: unknown
    try {
      resolve(app, { candidateIds: ["openai", "anthropic"] })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(DeploymentPoolCoolingError)
    expect((thrown as DeploymentPoolCoolingError).retryAt).toBe(NOW + 30_000)
    // The run's rate-limit resume reads the delay out of the message.
    expect(parseRateLimitCooldown((thrown as Error).message)).toEqual({ retryAfterMs: 30_000 })
  })
})

describe("deployment cooldowns", () => {
  it("benches for Retry-After, clamped, or the default, and expires", () => {
    expect(coolDownDeployment("provider:openai", undefined, NOW)).toBe(
      NOW + DEFAULT_DEPLOYMENT_COOLDOWN_MS
    )
    expect(deploymentCooldownUntil("openai", NOW)).toBe(NOW + DEFAULT_DEPLOYMENT_COOLDOWN_MS)
    expect(coolDownDeployment("anthropic", 10 * MAX_DEPLOYMENT_COOLDOWN_MS, NOW)).toBe(
      NOW + MAX_DEPLOYMENT_COOLDOWN_MS
    )
    expect(deploymentCooldownUntil("openai", NOW + DEFAULT_DEPLOYMENT_COOLDOWN_MS)).toBeUndefined()
  })

  it("never shortens a longer cooldown already in place", () => {
    coolDownDeployment("openai", 90_000, NOW)
    expect(coolDownDeployment("openai", 5_000, NOW)).toBe(NOW + 90_000)
  })
})

describe("TeammateBindingError", () => {
  it("names the member, the problem and where to fix it", () => {
    const error = new TeammateBindingError("Reviewer", {
      code: "role_unresolved",
      fix: "routing",
      role: "fast",
      deploymentRef: "relay",
    })
    expect(error.message).toContain('Teammate "Reviewer" cannot run')
    expect(error.message).toContain("model role")
    expect(error.message).toContain("relay, fast")
    expect(error.diagnostic.code).toBe("role_unresolved")
  })
})
