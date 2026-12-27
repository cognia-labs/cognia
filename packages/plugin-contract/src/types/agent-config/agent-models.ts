// The models an agent names, one per purpose.
//
// The agent's own model is `model` on `providerId`; planning and light work may
// have others in `modelRouting`. Together they are one choice: a model says
// nothing without its provider, so they are read, moved and inherited as a unit.
// `modelRouting.execute` is an older place for the agent's own model. It is
// still read, and the next write folds it into `model`.

import type { AgentModelRole, Character } from "./index"

export type AgentModelFields = Pick<Character, "model" | "providerId" | "modelRouting">

/** The fields that hold an agent's models. A variant or a pack update owns all or none. */
export const AGENT_MODEL_FIELDS = [
  "model",
  "modelRouting",
  "providerId",
] as const satisfies readonly (keyof AgentModelFields)[]

/** A model and the provider it was picked under. Auto and an alias have none. */
export interface AgentModelPick {
  model?: string
  providerId?: string
}

/**
 * The same for planning or light work. `null` says that the choice has no
 * provider. Unset, as older agents have it, it shares the one `execute` names.
 */
export interface AgentRolePick {
  model?: string
  providerId?: string | null
}

export interface AgentModels {
  plan: AgentRolePick
  execute: AgentModelPick
  utility: AgentRolePick
}

function nonBlank(value: string | undefined): string | undefined {
  return value?.trim() || undefined
}

/**
 * The model an agent names for a role, with its provider. Only the agent-owned
 * part of the chain: a channel, session, team-member or mode choice outranks it.
 */
export function agentModelTarget(
  role: AgentModelRole,
  agent: AgentModelFields | null | undefined
): AgentModelPick {
  const routing = agent?.modelRouting
  const model =
    nonBlank(routing?.[role]) ?? (role === "execute" ? nonBlank(agent?.model) : undefined)
  const own = role === "execute" ? undefined : routing?.[`${role}ProviderId`]
  if (model && own === null) return { model }
  return { model, providerId: (model && nonBlank(own ?? undefined)) ?? agent?.providerId }
}

/** What is stored for each role. */
export function agentModelsOf(agent: AgentModelFields): AgentModels {
  const { plan, planProviderId, utility, utilityProviderId } = agent.modelRouting ?? {}
  return {
    plan: { model: plan, providerId: planProviderId },
    execute: agentModelTarget("execute", agent),
    utility: { model: utility, providerId: utilityProviderId },
  }
}

/** The stored form. Every field is present, so clearing a model clears what was saved. */
export function agentModelFields({ plan, execute, utility }: AgentModels): AgentModelFields {
  return {
    model: execute.model,
    providerId: execute.providerId,
    modelRouting:
      plan.model || utility.model
        ? {
            plan: plan.model,
            utility: utility.model,
            planProviderId: plan.providerId,
            utilityProviderId: utility.providerId,
          }
        : undefined,
  }
}

/**
 * The provider a saved choice runs on: its own, or for one saved without a
 * provider the one that serves the model. None for Auto and an alias.
 */
export type ProviderOfModel = (choice: AgentModelPick) => string | undefined

/** What a role runs, with the provider it shares with the agent's main model filled in. */
export function agentRoleModel(
  models: AgentModels,
  role: AgentModelRole,
  providerOf: ProviderOfModel
): AgentRolePick {
  const { model, providerId } = models[role]
  if (!model) return {}
  if (providerId !== undefined) return { model, providerId }
  return { model, providerId: providerOf({ model, providerId: models.execute.providerId }) ?? null }
}

/** Put a role on another model. The ones without a provider of their own stay where they ran. */
export function withAgentModel(
  models: AgentModels,
  role: AgentModelRole,
  pick: AgentModelPick,
  providerOf: ProviderOfModel
): AgentModels {
  if (role !== "execute") {
    return { ...models, [role]: pick.model ? { ...pick, providerId: pick.providerId ?? null } : {} }
  }
  return {
    plan: agentRoleModel(models, "plan", providerOf),
    execute: pick,
    utility: agentRoleModel(models, "utility", providerOf),
  }
}

/**
 * The whole change behind a patch from a writer that knows only `model`. The
 * provider stored so far belongs to the previous model and does not carry over
 * to another one.
 */
export function completeAgentModelPatch<T extends Partial<AgentModelFields>>(
  agent: AgentModelFields,
  patch: T,
  providerOf: ProviderOfModel
): T {
  if (!("model" in patch) || "modelRouting" in patch) return patch
  const models = agentModelsOf(agent)
  const model = nonBlank(patch.model)
  const sameModel = model === models.execute.model
  const providerId =
    "providerId" in patch ? patch.providerId : sameModel ? models.execute.providerId : undefined
  if (sameModel && providerId === models.execute.providerId) return patch
  return {
    ...patch,
    ...agentModelFields(withAgentModel(models, "execute", { model, providerId }, providerOf)),
  }
}

/** Whether two agents name the same models, wherever each one stores them. */
export function sameAgentModels(a: AgentModelFields, b: AgentModelFields): boolean {
  const roles: AgentModelRole[] = ["plan", "execute", "utility"]
  return roles.every((role) => {
    const left = agentModelTarget(role, a)
    const right = agentModelTarget(role, b)
    return left.model === right.model && left.providerId === right.providerId
  })
}
