/**
 * What `AppSettings.defaultModel` + `defaultProvider` mean to the lane asking.
 *
 * The pair can hold a model of an external agent. A model chosen from an
 * agent's own list on a brand-new chat has no session row to land on, so the
 * picker writes it to the app default under a reserved provider
 * (`externalAgentProviderId`), and `createSession` copies the marked pair onto
 * the row it creates. Such an id names no provider model, so readers say which
 * lane they are:
 *
 *   - the built-in lane calls {@link resolveAppDefaultModel} without an agent
 *     id and gets the pair with an agent's default resolved away
 *   - the external lane passes its own agent id and gets the model back, never
 *     the marker, which is not a provider
 *   - a surface that explains the absence calls {@link externalAgentAppDefault}
 *     for the agent id holding the pair
 */

import type { AppSettings, Character } from "@cognia/agent-config-types"
import {
  findProviderOffering,
  type ProviderModelSources,
} from "@cognia/provider-routing/provider-model-catalog"
import { isRoutedChoice } from "@cognia/provider-routing/alias-resolver"
import { getAllProviders } from "@cognia/provider-types/provider"

import { agentModelTarget } from "@cognia/agent-config-types/agent-models"
import {
  externalAgentIdFromProviderId,
  isExternalAgentProviderId,
} from "@/lib/ai/agent/external/session/agent-provider-id"
import { isRemoteHostKeyedProvider } from "@/lib/host-secrets/remote-host-keys"

/**
 * The fields this module reads, so a caller need not hold all of AppSettings.
 * It must pass the provider lists it has: a custom provider that is not in them
 * is one this device lacks.
 */
export type AppDefaultModelSlice =
  (Pick<AppSettings, "defaultModel" | "defaultProvider"> & ProviderModelSources) | null | undefined

export interface AppDefaultModelPair {
  /** `undefined` when the stored default belongs to a lane other than the caller's. */
  model: string | undefined
  /** Never the external-agent marker, which does not name a provider. */
  provider: string | undefined
}

export interface ExternalAgentAppDefault {
  /**
   * `null` for the legacy unscoped marker, which names no agent and is
   * therefore unsafe to replay. Mirrors {@link externalAgentIdFromProviderId}.
   */
  agentId: string | null
  model: string | undefined
  /** The marker verbatim, for a caller that has to write the row back. */
  provider: string
}

/**
 * The app-wide default as an external-agent-owned pair, or `null` when it is
 * an ordinary provider default.
 *
 * Returns the pair even when `model` is empty. A marker with no model beside it
 * is a real state (the user cleared the model but not the lane) and a caller
 * explaining the absence still needs to name the agent.
 */
export function externalAgentAppDefault(
  settings: AppDefaultModelSlice
): ExternalAgentAppDefault | null {
  const provider = settings?.defaultProvider
  if (!provider || !isExternalAgentProviderId(provider)) return null
  return {
    agentId: externalAgentIdFromProviderId(provider),
    model: settings?.defaultModel?.trim() || undefined,
    provider,
  }
}

export interface ResolveAppDefaultModelOptions {
  /**
   * The external agent the caller is resolving FOR. A marked default is kept
   * only when it names this same agent, because one agent's vocabulary is not
   * another's and replaying it across agents asks for a model the receiving
   * agent never offered.
   *
   * Omit it (or pass `null`/`undefined`) on the provider / built-in lane.
   */
  forExternalAgentId?: string | null
}

/**
 * Whether this device has no such provider. The default pair syncs between
 * devices and custom providers do not, so a default can name one that exists
 * only on the device it was chosen on. A plugin's provider (`plugin:id`) can
 * still be loading, so it is never called missing here.
 */
function isMissingHere(providerId: string, sources: ProviderModelSources): boolean {
  return (
    !providerId.includes(":") &&
    !(providerId in getAllProviders()) &&
    !sources.providerSettings?.[providerId] &&
    !sources.customProviders?.some((provider) => provider.id === providerId) &&
    !isRemoteHostKeyedProvider(providerId)
  )
}

/**
 * The app-wide default pair as the calling lane may actually use it.
 *
 * The provider half is dropped for ANY marked default, matched agent or not.
 * The marker is a lane stamp, and handing it downstream as a provider id is
 * what would send a turn to a base URL that does not exist.
 *
 * A default whose provider this device lacks counts as none. It stays stored:
 * it is right where it was set.
 */
export function resolveAppDefaultModel(
  settings: AppDefaultModelSlice,
  options?: ResolveAppDefaultModelOptions
): AppDefaultModelPair {
  const model = settings?.defaultModel?.trim() || undefined
  const provider = settings?.defaultProvider || undefined
  if (!isExternalAgentProviderId(provider)) {
    return provider && isMissingHere(provider, settings ?? {})
      ? { model: undefined, provider: undefined }
      : { model, provider }
  }

  const wanted = options?.forExternalAgentId
  const owner = externalAgentIdFromProviderId(provider)
  const matches = Boolean(wanted) && owner !== null && owner === wanted
  return { model: matches ? model : undefined, provider: undefined }
}

/** A place that may name a model, a provider or both. */
export interface ModelSource {
  model?: string | null
  provider?: string | null
}

export interface EffectiveBuiltInModelSelectionInput {
  session?: { model?: string; providerOverride?: string } | null
  character?: Pick<Character, "model" | "providerId" | "modelRouting"> | null
  appSettings?:
    | (Pick<AppSettings, "defaultModel" | "defaultProvider" | "autoRouting"> &
        Partial<Pick<AppSettings, "modelMappings">> &
        ProviderModelSources)
    | null
  /** External runtime lane skips built-in auto stripping and matches its own marker. */
  externalRuntimeId?: string | null
  /** Sources that beat the session, highest first (a run's grant, an IM channel's override). */
  overrides?: readonly ModelSource[]
  /** The pick on screen while its write is in flight. Replaces the session's, as a pair. */
  optimistic?: ModelSource | null
  /** Sources between the session and the character, highest first (a team member, a mode, a bot). */
  inherited?: readonly ModelSource[]
  /** Optimistic UI flag while Auto is being enabled. */
  autoEnablePending?: boolean
  /**
   * In-memory derived default when no `defaultProvider` is persisted and
   * exactly one provider is ready on this device. Never persisted silently.
   */
  soleEligibleDefault?: { provider: string; model?: string } | null
  /** `false` marks a turn that names nothing as `unconfigured` (`resolveDerivedDefault`). */
  unsetDefaultRuns?: boolean | null
  /** A model saved without a provider goes to one of these last (`resolveDerivedDefault`). */
  needsSetup?: ReadonlySet<string>
}

export interface EffectiveBuiltInModelSelection {
  /** Empty when the saved default names a provider this device does not have. */
  appDefault: AppDefaultModelPair
  /** The pick on screen, else the session's, without foreign agent markers and disabled Auto. */
  sessionModel: string | undefined
  /** The provider half of the same source. */
  sessionProviderOverride: string | undefined
  /** True when the resolved turn should enter Auto routing. */
  autoRequested: boolean
  /** Set when `model` is the name of an alias, which routing resolves. */
  alias?: string
  /** Effective model id ("auto" when autoRequested, otherwise concrete/alias or undefined). */
  model: string | undefined
  /** Effective provider id before routing overrides it. */
  provider: string
  /** What the deciding source says itself, before a missing provider is filled in. */
  named: { model?: string; provider?: string }
  /** Nothing names a model or provider, and this device has none to assume. */
  unconfigured?: boolean
}

/**
 * Which model and provider a built-in turn starts from, for the pickers and the
 * send path alike:
 *
 *   overrides > on-screen pick > session > inherited > character > Auto or the app default
 *
 * The highest source that names a model or a provider decides, as a pair. A
 * model saved without a provider goes to one that offers it, and a provider
 * named without a model never borrows another provider's.
 */
export function resolveEffectiveBuiltInModelSelection(
  input: EffectiveBuiltInModelSelectionInput
): EffectiveBuiltInModelSelection {
  const { session, appSettings, externalRuntimeId, optimistic } = input
  const character = agentModelTarget("execute", input.character)
  const appDefault = resolveAppDefaultModel(appSettings, {
    forExternalAgentId: externalRuntimeId,
  })
  const autoEnabled = appSettings?.autoRouting?.enabled === true || input.autoEnablePending === true
  // "auto" names no model: it means something only while Auto is on.
  const named = ({ model, provider }: ModelSource) => ({
    model:
      model?.trim() && (model !== "auto" || autoEnabled || externalRuntimeId)
        ? model.trim()
        : undefined,
    provider: provider || undefined,
  })

  const sessionAgentId = externalAgentIdFromProviderId(session?.providerOverride)
  const foreignAgentRow =
    isExternalAgentProviderId(session?.providerOverride) &&
    (sessionAgentId === null || sessionAgentId !== externalRuntimeId)
  const sessionSource = named(
    optimistic ?? {
      model: foreignAgentRow ? undefined : session?.model,
      provider: isExternalAgentProviderId(session?.providerOverride)
        ? undefined
        : session?.providerOverride,
    }
  )

  const sources = [
    ...(input.overrides ?? []),
    sessionSource,
    ...(input.inherited ?? []),
    { model: character.model, provider: character.providerId },
  ]
    .map(named)
    .filter((source) => source.model || source.provider)
  const [winner] = sources

  const offering = (model: string, preferred: readonly (string | undefined)[]) =>
    model === "auto"
      ? undefined
      : findProviderOffering(model, preferred, appSettings ?? {}, input.needsSetup)

  const { model: defaultModel, provider: defaultProvider } = named(appDefault)
  const derived = defaultProvider ? null : input.soleEligibleDefault
  const defaultPair = {
    model: defaultModel ?? named({ model: derived?.model }).model,
    provider:
      defaultProvider ??
      (defaultModel ? offering(defaultModel, [derived?.provider]) : undefined) ??
      derived?.provider ??
      "anthropic",
  }

  let model: string | undefined
  let provider: string
  if (winner?.model) {
    model = winner.model
    const namedProviders = sources.map((source) => source.provider)
    provider =
      winner.provider ??
      offering(model, [...namedProviders, defaultPair.provider]) ??
      namedProviders.find(Boolean) ??
      defaultPair.provider
  } else if (winner?.provider) {
    provider = winner.provider
    model =
      sources.find((source) => source.model && source.provider === provider)?.model ??
      (provider === defaultPair.provider ? defaultPair.model : undefined)
  } else {
    ;({ model, provider } = defaultPair)
  }

  const autoRequested = Boolean(
    !externalRuntimeId &&
    autoEnabled &&
    (model === "auto" ||
      (!sources.some((source) => source.model) &&
        provider === defaultPair.provider &&
        appSettings?.autoRouting?.defaultSelection === "auto"))
  )
  const unconfigured = Boolean(
    !externalRuntimeId &&
    !autoRequested &&
    !winner &&
    !appDefault.provider &&
    !appDefault.model &&
    input.unsetDefaultRuns === false
  )

  // Only the provider named beside a model can say that it is one of its own.
  const providerId = winner ? winner.provider : defaultProvider
  const routed =
    !externalRuntimeId &&
    !autoRequested &&
    !unconfigured &&
    isRoutedChoice({ model, providerId }, appSettings ?? {})

  return {
    appDefault,
    sessionModel: sessionSource.model,
    sessionProviderOverride: sessionSource.provider,
    autoRequested,
    model: autoRequested ? "auto" : unconfigured ? undefined : model,
    provider,
    named: winner ?? { model: defaultModel, provider: defaultProvider },
    ...(routed ? { alias: model } : {}),
    ...(unconfigured ? { unconfigured: true } : {}),
  }
}

/**
 * The provider a turn would run a saved choice on, for the places that write
 * one choice down because of another. Undefined for no choice, for Auto and for
 * an alias, whose provider routing picks.
 */
export function providerOfChoice(
  { model, providerId }: { model?: string; providerId?: string },
  device: Pick<
    EffectiveBuiltInModelSelectionInput,
    "appSettings" | "soleEligibleDefault" | "needsSetup"
  >
): string | undefined {
  if (!model || model === "auto") return undefined
  const { alias, provider } = resolveEffectiveBuiltInModelSelection({
    ...device,
    overrides: [{ model, provider: providerId }],
  })
  return alias ? undefined : provider
}
