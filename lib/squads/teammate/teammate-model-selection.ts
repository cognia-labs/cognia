/**
 * What a Squad member runs on: its provider and model, read as ONE pair, and
 * which of its sampling and reasoning parameters the engine it runs on
 * actually takes.
 *
 * Every rail used to pick the two halves independently. The tool rail took the
 * model from the first of {budget hint, member, backing agent, team} that named
 * one and the provider from the first of {member, backing agent, team} that
 * named one, so a member that set only a model inherited another level's
 * provider and shipped, say, a GPT id to Anthropic. The text rail passed the
 * budget hint alone. {@link resolveTeammateModelSelection} is the one answer
 * all of them, the execution resolver and the editors read.
 *
 * Pair rule: the first level that names either half owns the pair. A level
 * that names only a provider runs on that provider's own default model (the
 * runtime resolves it). A level that names only a model borrows a lower
 * level's provider only when that provider serves the model (or when no
 * catalog was supplied to say otherwise), and otherwise the provider that
 * uniquely serves it; when none can be established the
 * provider is left open and {@link TeammateModelSelection.unresolvedProvider}
 * says so, so the editor can warn before anything runs.
 *
 * A budget downshift (`modelHint`) is a routing alias such as `fast`: the
 * router picks the provider, so the hint replaces the whole pair.
 */

import type { Character } from "@cognia/agent-config-types"
import type {
  AgentTeam,
  AgentTeammate,
  TeammateRuntime,
} from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentPermissionMode, AppSettings } from "@cognia/agent-config-types"
import { agentModelTarget } from "@cognia/agent-config-types/agent-models"
import {
  findEnabledMapping,
  isRoutingPlaceholderModel,
} from "@cognia/provider-routing/alias-resolver"
import { isModelTurnedOff } from "@cognia/provider-routing/provider-model-catalog"
import { defaultEngineForProvider } from "@/lib/ai/agent/runtime-catalog/types"
import { collectModelOptions, resolveModelForBuiltInProvider } from "@/lib/ai/model-options"

/** Where the pair came from, most specific first. */
export type TeammateModelSource = "budget" | "member" | "agent" | "team" | "app"

export interface TeammateModelSelection {
  /** Absent: the provider is chosen downstream (app default or the router). */
  provider?: string
  /** Absent: the provider's own default model applies. */
  model?: string
  source: TeammateModelSource
  /** The model is a routing alias, so the router decides the provider. */
  alias?: boolean
  /**
   * The level named a model whose provider could not be established from the
   * configured catalog. The turn would run on the app default provider, which
   * may not serve it.
   */
  unresolvedProvider?: boolean
}

/** A provider/model catalog view: which providers serve a model id. */
export interface TeammateModelCatalog {
  providersServing(modelId: string): readonly string[]
  /** Enabled routing aliases (`fast`, `powerful`, …), lower-cased. */
  isAlias?(modelId: string): boolean
  /**
   * The model an enabled alias routes to on one provider, when the alias has
   * an entry for it. Resolves a model role (`fast`) on a pinned deployment
   * without handing the router a choice the pin forbids.
   */
  aliasModelFor?(alias: string, providerId: string): string | undefined
  /**
   * The default model configured (or built-in) for one provider, used when a
   * level pins only a provider and leaves the model open.
   */
  defaultModelFor?(providerId: string): string | undefined
}

/**
 * The catalog the person's settings define: the models each enabled provider
 * (built-in or custom) serves, and the enabled routing aliases.
 */
export function teammateModelCatalog(
  settings:
    Pick<AppSettings, "providerSettings" | "customProviders" | "modelMappings"> | null | undefined
): TeammateModelCatalog {
  const options = collectModelOptions(settings?.providerSettings, settings?.customProviders)
  const byModel = new Map<string, string[]>()
  for (const option of options) {
    const providers = byModel.get(option.modelId) ?? []
    if (!providers.includes(option.providerId)) providers.push(option.providerId)
    byModel.set(option.modelId, providers)
  }
  return {
    providersServing: (modelId) => byModel.get(modelId) ?? [],
    isAlias: (modelId) => isRoutingPlaceholderModel(modelId, settings?.modelMappings),
    aliasModelFor: (alias, providerId) =>
      findEnabledMapping(alias, settings?.modelMappings)?.providers.find(
        (entry) =>
          entry.providerId === providerId &&
          !isModelTurnedOff(providerId, entry.modelId, settings ?? {})
      )?.modelId,
    defaultModelFor: (providerId) =>
      resolveModelForBuiltInProvider(
        providerId,
        undefined,
        settings?.providerSettings,
        settings?.customProviders
      ),
  }
}

export interface ResolveTeammateModelSelectionInput {
  teammate: Pick<AgentTeammate, "config" | "role">
  team: Pick<AgentTeam, "config">
  /** The saved agent backing the member, when its capabilities name one. */
  baseAgent?: Pick<Character, "providerId" | "model" | "modelRouting">
  /** The run's budget downshift, a routing alias. */
  modelHint?: string
  /** Settings-backed catalog; without it a model-only level keeps no provider it cannot prove. */
  catalog?: TeammateModelCatalog
}

interface Level {
  source: Exclude<TeammateModelSource, "budget" | "app">
  provider?: string
  model?: string
}

const text = (value: string | null | undefined): string | undefined => value?.trim() || undefined

function levelsOf(input: ResolveTeammateModelSelectionInput): Level[] {
  const { teammate, team } = input
  const baseAgent = agentModelTarget("execute", input.baseAgent)
  const levels: Level[] = [
    {
      source: "member",
      provider: text(teammate.config?.provider),
      model: text(teammate.config?.model),
    },
    { source: "agent", provider: text(baseAgent.providerId), model: text(baseAgent.model) },
  ]
  // The lead runs on its own setting, else the app default: the team default
  // is a default for the members it dispatches.
  if (teammate.role !== "lead") {
    levels.push({
      source: "team",
      provider: text(team.config?.defaultProvider),
      model: text(team.config?.defaultModel),
    })
  }
  return levels
}

/** Resolve the provider/model pair a member runs on. See the module comment. */
export function resolveTeammateModelSelection(
  input: ResolveTeammateModelSelectionInput
): TeammateModelSelection {
  const hint = text(input.modelHint)
  if (hint) return { model: hint, source: "budget", alias: true }

  const levels = levelsOf(input)
  const index = levels.findIndex((level) => level.provider || level.model)
  if (index < 0) return { source: "app" }
  const owner = levels[index]

  if (owner.provider) {
    return {
      provider: owner.provider,
      ...(owner.model ? { model: owner.model } : {}),
      source: owner.source,
    }
  }

  // A model with no provider at its own level.
  const model = owner.model!
  if (input.catalog?.isAlias?.(model)) return { model, source: owner.source, alias: true }
  const serving = input.catalog?.providersServing(model) ?? []
  const lower = levels.slice(index + 1).find((level) => level.provider)?.provider
  // Without a catalog there is no evidence either way, so the nearest lower
  // provider stands (the behaviour callers without settings always had).
  if (lower && (!input.catalog || serving.includes(lower)))
    return { provider: lower, model, source: owner.source }
  if (serving.length === 1) return { provider: serving[0], model, source: owner.source }
  return { model, source: owner.source, ...(input.catalog ? { unresolvedProvider: true } : {}) }
}

/**
 * The sampling temperature a member's turn should carry, or undefined to keep
 * the provider's configured value. An explicit 0 is a choice, not an absence.
 */
export function resolveTeammateTemperature(input: {
  teammate: Pick<AgentTeammate, "config"> & Partial<Pick<AgentTeammate, "role">>
  team: Pick<AgentTeam, "config">
}): number | undefined {
  const member = input.teammate.config?.temperature
  if (typeof member === "number" && Number.isFinite(member)) return member
  // Like the model pair, the Team default is for the members the lead dispatches.
  if (input.teammate.role === "lead") return undefined
  const team = input.team.config?.defaultTemperature
  return typeof team === "number" && Number.isFinite(team) ? team : undefined
}

/** The engine family a member's turn reaches. */
export type TeammateEngine = "claude-agent-sdk" | "ai-sdk" | "external"

/**
 * Where a member's temperature reaches:
 * - `always`: the Cognia loop (AI SDK) on the tool rail, and the text rail;
 * - `textOnly`: Claude Code takes no sampling temperature, so only the member's
 *   text-only turns (pure-reasoning dispatches, a host-less shell) carry it;
 * - `never`: an external agent runs its own sampling;
 * - `remote`: a remote worker runs the turn on its own settings. The handoff
 *   envelope carries neither temperature nor effort, so neither reaches it.
 */
export type TeammateTemperatureReach = "always" | "textOnly" | "never" | "remote"

export interface TeammateParameterSupport {
  engine: TeammateEngine
  temperature: TeammateTemperatureReach
}

/**
 * Which engine a member's tool turns reach, and how far its temperature goes
 * there. Effort reaches every engine (an adapter without a reasoning ladder
 * ignores it) and the permission cap is enforced or the turn refused, so
 * neither needs a verdict here.
 */
export function teammateParameterSupport(input: {
  runtime?: TeammateRuntime
  /** The member's resolved provider (from {@link resolveTeammateModelSelection}). */
  provider?: string
  /** An external preset reached through the capability bundle. */
  externalPresetId?: string
  /** The member's binding targets a remote worker rather than this host. */
  remote?: boolean
}): TeammateParameterSupport {
  const external =
    (input.runtime !== undefined && input.runtime !== "claude") || Boolean(input.externalPresetId)
  if (external) return { engine: "external", temperature: "never" }
  const engine = defaultEngineForProvider(input.provider)
  if (input.remote) return { engine, temperature: "remote" }
  return { engine, temperature: engine === "ai-sdk" ? "always" : "textOnly" }
}

/**
 * A member's permission cap as a session ceiling. External protocols and
 * remote workers have no classifier-backed `auto`, so the cap falls to
 * explicit approval (`default`), the conservative equivalent the chat aside
 * path uses too; every other mode passes through unchanged.
 */
export function teammateCeilingPermissionMode(
  mode: AgentPermissionMode
): Exclude<AgentPermissionMode, "auto"> {
  return mode === "auto" ? "default" : mode
}
