/**
 * Which model, key and address a call outside the chat turn runs on: titles,
 * labels, memory, git, canvas, templates, judges, plugin calls.
 *
 * Every such call comes here, so the rules hold for all of them:
 *
 *   - The highest source that names anything decides, as a pair: the feature's
 *     own setting, the conversation, its agent, then the app default.
 *   - `"auto"` stands for the model of the role's tier while Auto is on and for
 *     nothing otherwise, and an alias for a model of its mapping, so neither
 *     reaches a vendor.
 *   - The data policy binds every provider the user did not name for this very
 *     feature. When it refuses, the cheapest tier model it allows is used, and
 *     with none left the call does not run.
 *   - Key, address, headers and protocol come back together, from one row.
 */

import type {
  AgentModelRole,
  AppSettings,
  Character,
  ChatSession,
} from "@cognia/agent-config-types"
import { agentModelTarget } from "@cognia/agent-config-types/agent-models"
import type { ResolutionFailureNextAction } from "@cognia/provider-types"
import { getBuiltInProviderDefaultBaseURL } from "@cognia/provider-types/built-in-provider-catalog"
import { allowsAmbientSdkCredential } from "@cognia/provider-types/keyless-credentials"
import { isBuiltInProtocol } from "@cognia/provider-types/provider-protocol"
import { liveProviderModels } from "@cognia/provider-core/providers/openrouter-catalog-sync"
import {
  isAutoCandidate,
  isModelSetRestricted,
  findProviderOffering,
} from "@cognia/provider-routing/provider-model-catalog"
import { findEnabledMapping, isRoutedChoice } from "@cognia/provider-routing/alias-resolver"
import { tierRankingInput } from "@cognia/provider-routing/build-preview-engine"
import { isLocalProvider } from "@cognia/provider-routing/provider-state"
import { rankModelsForTier } from "@cognia/provider-routing/tier-ranking"
import {
  resolveAppDefaultModel,
  resolveEffectiveBuiltInModelSelection,
  type ModelSource,
} from "@/lib/ai/app-default-model"
import { resolveDerivedDefault, resolveModelForBuiltInProvider } from "@/lib/ai/model-options"
import { providerAvailabilityContext } from "@/lib/ai/provider-availability"
import { activeCcswitchRelay } from "@/lib/ai/providers/ccswitch-relay-env"
import {
  createProviderSettingsSnapshot,
  resolveFeatureProvider,
  type FeatureRouteProfile,
  type ProviderSettingsEntry,
  type ResolvedProvider,
  type RichCustomProviderEntry,
} from "@/lib/ai/provider-resolution"
import {
  cheapestTierModelOf,
  pickAliasModel,
  resolveAutoModel,
  resolveRoleTierModel,
  type AliasPick,
  type ModelPair,
} from "@/lib/ai/routing/auto-model-resolution"
import { mayCogniaPickProvider } from "@/lib/ai/routing/data-policy"
import { announceBillingStart } from "@/lib/ai/routing/route-notices"
import { routingPolicy } from "@/lib/ai/routing/routing-policy"
import { withRemoteHostKeyedProviders } from "@/lib/host-secrets/remote-host-keys"
import { browserDirectHeaders, getStreamingFetch } from "@/lib/runtime/streaming-fetch"
import { SIWC_PROTOCOL } from "../../sidecar/src/providers/siwc-fetch"

export interface BackgroundModelRequest {
  settings: AppSettings
  /** The conversation the call is about. */
  session?: Pick<ChatSession, "model" | "providerOverride"> | null
  /** The conversation's agent. */
  agent?: Pick<Character, "model" | "providerId" | "modelRouting"> | null
  /** What the user set for this very feature. The data policy does not bind it. */
  override?: ModelSource | null
  /** `utility` runs on the provider's cheapest current model. */
  role?: AgentModelRole
  /**
   * The call is a step of the conversation's own turn, so the model that turn
   * runs on may serve it whatever the data policy says. What Auto or an alias
   * picks stays bound.
   */
  ownTurn?: boolean
}

/** Why a background call does not run. */
export type BackgroundModelRefusal = "data-policy" | "not-configured"

export type BackgroundModelPick =
  | ({ kind: "picked" } & ModelPair & Pick<AliasPick, "leftPlan">)
  | { kind: "refused"; reason: BackgroundModelRefusal; providerId?: string }

const isAuto = (model: string | undefined) => model?.toLowerCase() === "auto"

/** What a source names once blanks count as nothing, and `"auto"` too unless `auto` is on. */
function named(source: ModelSource | null | undefined, auto = false) {
  const model = source?.model?.trim() || undefined
  return {
    model: isAuto(model) && !auto ? undefined : model,
    provider: source?.provider?.trim() || undefined,
  }
}

function defaultModelOf(providerId: string, settings: AppSettings): string | undefined {
  return resolveModelForBuiltInProvider(
    providerId,
    undefined,
    settings.providerSettings,
    settings.customProviders
  )
}

/**
 * The provider's model in the cheapest tier, else its cheapest current one.
 * Undefined when nothing says which that is: a relay with an unknown list may
 * not serve the vendor's models, a provider without prices has no cheapest one,
 * and a second model on a local engine costs a reload instead of saving money.
 */
export function cheapestModelOf(providerId: string, settings: AppSettings): string | undefined {
  if (isLocalProvider(providerId, settings)) return undefined
  const row = settings.customProviders?.some((provider) => provider.id === providerId)
    ? undefined
    : settings.providerSettings?.[providerId]
  const trim = (url: string | undefined) => url?.trim().replace(/\/+$/, "") ?? ""
  if (
    trim(row?.baseURL) &&
    trim(row?.baseURL) !== trim(getBuiltInProviderDefaultBaseURL(providerId)) &&
    !isModelSetRestricted(row) &&
    liveProviderModels(providerId, row).length === 0
  ) {
    return undefined
  }
  const tierModel = cheapestTierModelOf(providerId, settings)
  if (tierModel) return tierModel
  const input = tierRankingInput(settings)
  return rankModelsForTier("fast", { ...input, providerIds: [providerId] }).find(
    (model) =>
      isAutoCandidate(model, settings) && input.priceOf(providerId, model.modelId) !== undefined
  )?.modelId
}

/** The provider and model a background call runs on. */
export function pickBackgroundModel(request: BackgroundModelRequest): BackgroundModelPick {
  const { settings, session, agent, role = "execute" } = request

  /** `pair` when the data policy lets Cognia pick it, else what it leaves for this work. */
  const underPolicy = (pair: ModelPair & Pick<AliasPick, "leftPlan">): BackgroundModelPick => {
    if (mayCogniaPickProvider(pair.providerId, settings)) return { kind: "picked", ...pair }
    const allowed = resolveRoleTierModel({ role, appSettings: settings })
    return allowed
      ? { kind: "picked", ...allowed }
      : { kind: "refused", reason: "data-policy", providerId: pair.providerId }
  }
  const ofAlias = (alias: string): BackgroundModelPick => {
    const pick = pickAliasModel(alias, settings)
    if (pick) return { kind: "picked", ...pick.pair, leftPlan: pick.leftPlan }
    const barred = findEnabledMapping(alias, settings.modelMappings)?.providers.find(
      (entry) => !mayCogniaPickProvider(entry.providerId, settings)
    )
    return barred ? underPolicy(barred) : { kind: "refused", reason: "not-configured" }
  }
  const ofProvider = (providerId: string, model: string | undefined): BackgroundModelPick => {
    const modelId = model ?? defaultModelOf(providerId, settings)
    return modelId
      ? { kind: "picked", providerId, modelId }
      : { kind: "refused", reason: "not-configured", providerId }
  }

  const ofAuto = (): BackgroundModelPick => {
    const pair = resolveAutoModel({ role, appSettings: settings })
    if (pair) return { kind: "picked", ...pair }
    const barred = routingPolicy(settings).autoFallback?.entries?.find(
      (entry) => !mayCogniaPickProvider(entry.providerId, settings)
    )
    return barred
      ? { kind: "refused", reason: "data-policy", providerId: barred.providerId }
      : { kind: "refused", reason: "not-configured" }
  }

  // The model an agent names for light work is a setting for this very work. Its
  // planning and main models rank below the one picked for the conversation.
  const auto = settings.autoRouting?.enabled === true
  const target = agentModelTarget(role, agent)
  const roleTarget = named({ model: target.model, provider: target.providerId }, auto)
  const explicit = [
    named(request.override, auto),
    ...(role === "utility" && roleTarget.model ? [roleTarget] : []),
  ].find((source) => source.model || source.provider)
  if (explicit) {
    const { model, provider } = explicit
    if (isAuto(model)) return ofAuto()
    if (model && isRoutedChoice({ model, providerId: provider }, settings)) return ofAlias(model)
    if (provider) return ofProvider(provider, model)
    // Settings list the app default provider's models beside an unset provider.
    const preferred = [resolveAppDefaultModel(settings).provider, session?.providerOverride]
    const { needsSetup } = resolveDerivedDefault(providerAvailabilityContext(settings))
    const providerId =
      findProviderOffering(model!, preferred, settings, needsSetup) ??
      preferred.find(Boolean) ??
      "anthropic"
    return underPolicy({ providerId, modelId: model! })
  }

  const fallbacks = {
    appSettings: settings,
    ...resolveDerivedDefault(providerAvailabilityContext(settings)),
  }
  const ownTurns = resolveEffectiveBuiltInModelSelection({
    session,
    character: agent,
    ...fallbacks,
  })
  const conversationNames = ownTurns.sessionModel || ownTurns.sessionProviderOverride
  const selection =
    role === "plan" && roleTarget.model && !conversationNames
      ? resolveEffectiveBuiltInModelSelection({
          character: { model: roleTarget.model, providerId: roleTarget.provider },
          ...fallbacks,
        })
      : ownTurns
  if (selection.autoRequested) return ofAuto()
  const base = selection.alias
    ? ofAlias(selection.alias)
    : ofProvider(selection.provider, selection.model)
  if (base.kind === "refused") return base
  const { providerId } = base
  const modelId =
    (role === "utility" ? cheapestModelOf(providerId, settings) : undefined) ?? base.modelId
  const pair = { providerId, modelId, leftPlan: base.leftPlan }
  return request.ownTurn ? { kind: "picked", ...pair } : underPolicy(pair)
}

export interface BackgroundConnectionRequest extends Omit<BackgroundModelRequest, "settings"> {
  /** Absent while they load, and nothing runs then. */
  settings: AppSettings | null | undefined
  /** Telemetry id of the feature making the call. */
  featureId: string
  /** The paired Host sends the request and fills in a key it holds itself. */
  viaPairedHost?: boolean
  routeProfile?: FeatureRouteProfile
}

/** A model with everything a request to it needs. */
export type BackgroundConnection = ResolvedProvider &
  Pick<AliasPick, "leftPlan"> & { model: string }

/** Tell the user, once a day, of a call their alias bills to a key instead of a plan. */
export function announceBackgroundBilling({ leftPlan, providerId }: BackgroundConnection): void {
  if (leftPlan) announceBillingStart(leftPlan, providerId)
}

export type BackgroundConnectionResult =
  | BackgroundConnection
  | {
      kind: "refused"
      reason: BackgroundModelRefusal
      message: string
      nextAction?: ResolutionFailureNextAction
      providerId?: string
    }

/** Thrown by callers that report a refusal as an error. */
export class BackgroundModelUnavailableError extends Error {
  constructor(readonly refusal: Extract<BackgroundConnectionResult, { kind: "refused" }>) {
    super(refusal.message)
    this.name = "BackgroundModelUnavailableError"
  }
}

/**
 * The settings with every key this call may use in its provider's row.
 *
 * An active CC Switch relay stands in for Anthropic's row, as it does in the
 * chat turn. On a paired Host, a key the Host holds sealed counts as this
 * device's own.
 */
function withConnectionKeys(settings: AppSettings, viaPairedHost: boolean): AppSettings {
  let { providerSettings } = settings
  const row = providerSettings?.anthropic
  const relay = activeCcswitchRelay(settings)
  if (relay && row?.enabled !== false) {
    providerSettings = {
      ...providerSettings,
      anthropic: {
        providerId: "anthropic",
        defaultModel: "",
        enabled: true,
        ...row,
        apiKeys: undefined,
        ...relay,
      },
    }
  }
  if (viaPairedHost) providerSettings = withRemoteHostKeyedProviders(providerSettings)
  return providerSettings === settings.providerSettings
    ? settings
    : { ...settings, providerSettings }
}

/**
 * Whether a call from this process can sign in: it has a key, or it goes to an
 * endpoint other than the SDK vendor's own, where an absent key is the
 * configuration and not a missing secret.
 */
export function canSignIn(resolution: ResolvedProvider): boolean {
  if (resolution.apiKey || resolution.bedrock) return true
  if (!resolution.baseURL) return false
  return !allowsAmbientSdkCredential({ sdk: resolution.protocol, baseURL: resolution.baseURL })
}

/** {@link pickBackgroundModel} with the key, address and headers to call it. */
export function resolveBackgroundConnection(
  request: BackgroundConnectionRequest
): BackgroundConnectionResult {
  const { featureId, viaPairedHost = false, routeProfile = "general-text" } = request
  if (!request.settings) {
    return { kind: "refused", reason: "not-configured", message: "Settings are not loaded." }
  }
  const settings = withConnectionKeys(request.settings, viaPairedHost)
  const pick = pickBackgroundModel({ ...request, settings })
  if (pick.kind === "refused") {
    return {
      ...pick,
      message:
        pick.reason === "data-policy"
          ? `The data policy does not allow provider "${pick.providerId}" for background work, and no allowed provider is connected.`
          : pick.providerId
            ? `Provider "${pick.providerId}" has no model selected.`
            : "None of the configured models can do this work now.",
      ...(pick.reason === "not-configured" ? { nextAction: "select_default_model" as const } : {}),
    }
  }
  const { providerId, modelId } = pick
  const resolution = resolveFeatureProvider(
    {
      featureId,
      routeProfile,
      selectionMode: "explicit-provider",
      providerId,
      viaPairedHost,
      fallbackMode: "none",
    },
    createProviderSettingsSnapshot({
      defaultProvider: undefined,
      providerSettings: settings.providerSettings as
        Record<string, ProviderSettingsEntry> | undefined,
      customProviders: settings.customProviders as RichCustomProviderEntry[] | undefined,
    })
  )
  if (resolution.kind !== "resolved") {
    return {
      kind: "refused",
      reason: "not-configured",
      message: resolution.reason,
      providerId,
      ...(resolution.nextAction ? { nextAction: resolution.nextAction } : {}),
    }
  }
  if (!isBuiltInProtocol(resolution.protocol) || resolution.protocol === SIWC_PROTOCOL) {
    return {
      kind: "refused",
      reason: "not-configured",
      message: `Provider "${providerId}" can only be used in the chat.`,
      nextAction: "open_provider_settings",
      providerId,
    }
  }
  if (!viaPairedHost && !canSignIn(resolution)) {
    return {
      kind: "refused",
      reason: "not-configured",
      message: `Provider "${providerId}" has no API key on this device.`,
      nextAction: "add_api_key",
      providerId,
    }
  }
  return { ...resolution, model: modelId, ...(pick.leftPlan ? { leftPlan: pick.leftPlan } : {}) }
}

/** {@link resolveBackgroundConnection} as an AI SDK model; throws when refused. */
export async function openBackgroundLanguageModel(request: BackgroundConnectionRequest) {
  const connection = resolveBackgroundConnection(request)
  if (connection.kind === "refused") throw new BackgroundModelUnavailableError(connection)
  announceBackgroundBilling(connection)
  const { createFeatureProviderModel } = await import("@/lib/ai/provider-consumption")
  return {
    model: createFeatureProviderModel(connection, {
      fetch: getStreamingFetch(),
      headers: browserDirectHeaders(connection.protocol),
    }),
    providerId: connection.providerId,
    modelId: connection.model,
  }
}
