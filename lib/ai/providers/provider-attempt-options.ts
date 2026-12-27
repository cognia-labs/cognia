import { getAllProviders, type ModelConfig } from "@cognia/provider-types/provider"
import type { BedrockConnectionSettings } from "@cognia/provider-types/bedrock"
import type { ModelMappingParameterDefaults } from "@cognia/provider-types/model-mapping"
import type {
  AppSettings,
  BuiltinEngine,
  Character,
  ChatSession,
  SendOptions,
} from "@cognia/agent-config-types"
import {
  createProviderSettingsSnapshot,
  resolveFeatureProvider,
} from "@/lib/ai/provider-resolution"
import {
  buildModelInferenceParams,
  providerConcurrencyLimit,
} from "@cognia/provider-core/providers/inference-params"
import { getSchemaForProvider } from "@cognia/provider-core/providers/provider-parameter-schemas"
import {
  recordKeyUse,
  selectApiKey,
  type ApiKeySelection,
} from "@cognia/provider-core/providers/api-key-rotation"
import { resolveEffectiveBaseURL } from "@cognia/provider-core/providers/completeness"
import {
  isVendorEndpoint,
  sameEndpointOrigin,
} from "@cognia/provider-core/providers/endpoint-origin"
import { resolveOpencodeVaultCredential } from "@/lib/subscription/opencode/chat-bridge"
import { resolveCommandcodeVaultCredential } from "@/lib/subscription/commandcode/chat-bridge"
import { getSubscriptionProvider } from "@/lib/subscription/core/provider-registry"
import { resolveManagedSubscriptionCredential } from "@/lib/subscription/core/managed-key-credential"
import { resolveCodexVaultCredential } from "@/lib/subscription/codex/chat-bridge"
import {
  isCodexChatProviderId,
  isOpencodeChatProviderId,
} from "@cognia/plugin-contract/types/subscription/index"
import { getBuiltInProviderDefaultModel } from "@cognia/provider-types/built-in-provider-catalog"
import {
  resolveModelContextLength,
  resolveModelMaxOutputTokens,
  resolveModelMeta,
} from "@/lib/ai/model-options"
import { getModelContextWindow } from "@/lib/usage/context-usage"
import { DEFAULT_COMPRESSION_SETTINGS } from "@cognia/agent-config-types/compression"
import { hasOwnKey, isRemoteHostKeyedProvider } from "@/lib/host-secrets/remote-host-keys"
import {
  EFFORT_TO_BUDGET,
  claude55CapabilitiesForModel,
} from "@cognia/provider-types/reasoning-effort-tables"

export interface ProviderAttemptOptions {
  providerCredentials?: SendOptions["providerCredentials"]
  protocolAdapterSpec?: SendOptions["protocolAdapterSpec"]
  modelParams?: SendOptions["modelParams"]
  defaultModel?: string
  concurrentLimit?: number
}

/** Match documented DeepSeek defaults; other providers retain their existing policy. */
function defaultOutputTokens(
  provider: string | undefined,
  model: string | undefined,
  ceiling: number,
  params: SendOptions["modelParams"]
): number {
  if (provider !== "deepseek" || !/^deepseek-(?:flash|v4-)/.test(model ?? "")) return ceiling
  const options = params?.providerOptions?.deepseek as
    { thinking?: { type?: string }; reasoningEffort?: string } | undefined
  return Math.min(
    ceiling,
    options?.thinking?.type === "disabled" || options?.reasoningEffort === "none"
      ? 8_192
      : options?.reasoningEffort === "max" || options?.reasoningEffort === "xhigh"
        ? 131_072
        : 65_536
  )
}

/** Anthropic's AI SDK adds enabled thinking to the text limit before clamping. */
export function resolveProviderOutputReserve(options: SendOptions, ceiling?: number): number {
  const output = Math.max(0, options.modelParams?.maxOutputTokens ?? 0)
  const thinking = options.modelParams?.providerOptions?.anthropic?.thinking as
    { type?: string; budgetTokens?: number } | undefined
  const protocol = options.providerCredentials?.protocol ?? options.provider
  const effortBudget = options.effort
    ? ((EFFORT_TO_BUDGET as Readonly<Record<string, number>>)[options.effort] ??
      EFFORT_TO_BUDGET.high)
    : 0
  const generated = protocol === "anthropic" && (options.maxThinkingTokens || effortBudget)
  const added = generated
    ? claude55CapabilitiesForModel(options.model)
      ? 0
      : options.maxThinkingTokens || effortBudget
    : protocol === "anthropic" && thinking?.type === "enabled"
      ? (thinking.budgetTokens ?? 0)
      : 0
  return Math.min(ceiling ?? Infinity, output + Math.max(0, added))
}

/** Recompute model-dependent retry limits for chat and Room/team dispatch alike. */
export function applyProviderAttemptLimits(
  options: SendOptions,
  settings: AppSettings | undefined,
  previousOutputLimit?: number
): Pick<SendOptions, "modelParams" | "compaction"> {
  let modelParams = options.modelParams
  const knownOutput = resolveModelMaxOutputTokens(
    options.model,
    options.provider,
    settings?.providerSettings,
    settings?.customProviders
  )
  const requestedOutput =
    modelParams?.maxOutputTokens ??
    (knownOutput !== undefined
      ? defaultOutputTokens(options.provider, options.model, knownOutput, modelParams)
      : undefined)
  const outputLimits = [requestedOutput, previousOutputLimit, knownOutput].filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0
  )
  if (outputLimits.length)
    modelParams = { ...modelParams, maxOutputTokens: Math.min(...outputLimits) }
  let compaction = options.compaction
  if (compaction?.enabled && options.model && options.provider) {
    const contextWindow =
      resolveModelContextLength(
        options.model,
        options.provider,
        settings?.providerSettings,
        settings?.customProviders
      ) ?? getModelContextWindow(options.model)
    const maxInput = resolveModelMeta(
      options.provider,
      options.model,
      settings?.providerSettings,
      settings?.customProviders
    ).maxInputTokens
    const outputReserve = resolveProviderOutputReserve({ ...options, modelParams }, knownOutput)
    compaction = {
      ...compaction,
      contextWindow: Math.max(
        1,
        Math.min(contextWindow - outputReserve, maxInput ?? contextWindow)
      ),
    }
    const summaryOutput = resolveModelMaxOutputTokens(
      compaction.summary?.model ?? options.model,
      compaction.summary?.providerId ?? options.provider,
      settings?.providerSettings,
      settings?.customProviders
    )
    if (!compaction.summaryTokenBudgetIsDefault && compaction.maxSummaryTokens !== undefined) {
      const requested = compaction.requestedMaxSummaryTokens ?? compaction.maxSummaryTokens
      compaction.requestedMaxSummaryTokens = requested
      compaction.maxSummaryTokens = Math.min(requested, summaryOutput ?? Infinity)
    }
    const summaryProvider = compaction.summary?.providerId ?? options.provider
    const summaryModel = compaction.summary?.model ?? options.model
    const summaryWindow =
      resolveModelContextLength(
        summaryModel,
        summaryProvider,
        settings?.providerSettings,
        settings?.customProviders
      ) ?? getModelContextWindow(summaryModel)
    const summaryMaxInput = resolveModelMeta(
      summaryProvider,
      summaryModel,
      settings?.providerSettings,
      settings?.customProviders
    ).maxInputTokens
    if (compaction.summaryTokenBudgetIsDefault) {
      // A delta need not regenerate the cumulative checkpoint. Reserve a
      // half of small windows, bounded on large models, rather than their
      // full output capacity. Explicit caps above remain authoritative.
      const summaryProtocol =
        compaction.summary?.protocol ??
        compaction.summary?.credentials?.protocol ??
        compaction.summary?.providerId ??
        options.providerCredentials?.protocol ??
        options.provider
      const thinking = modelParams?.providerOptions?.anthropic?.thinking as
        { type?: string; budgetTokens?: number } | undefined
      const explicitThinking =
        summaryProtocol === "anthropic" &&
        !claude55CapabilitiesForModel(summaryModel) &&
        thinking?.type === "enabled"
          ? (thinking.budgetTokens ?? 1024)
          : 0
      compaction.maxSummaryTokens = Math.min(
        summaryOutput ?? Infinity,
        Math.max(1, summaryWindow - 1),
        Math.max(
          Math.min(32_768, Math.max(1, Math.floor(summaryWindow / 2))),
          explicitThinking > 0 ? explicitThinking + 1024 : 0
        )
      )
    }
    // The sidecar enforces this as total generated output, including thinking.
    const summaryReserve = compaction.maxSummaryTokens ?? 16_384
    compaction.summaryInputBudget = Math.max(
      1,
      Math.min(summaryWindow - summaryReserve, summaryMaxInput ?? summaryWindow)
    )
    if (
      compaction.checkpointTokenBudget === undefined ||
      compaction.checkpointTokenBudgetIsDefault
    ) {
      // Cumulative findings can exceed one generated delta. Leave a quarter
      // of retained input and summary input for navigation and new source.
      compaction.checkpointTokenBudget = Math.max(
        1,
        Math.floor(
          Math.min(
            compaction.contextWindow! *
              (compaction.retainedFraction ??
                DEFAULT_COMPRESSION_SETTINGS.retainedThreshold / 100) *
              0.75,
            compaction.summaryInputBudget * 0.75
          )
        )
      )
      compaction.checkpointTokenBudgetIsDefault = true
    }
    if (
      compaction.postCompactionTokenBudget === undefined ||
      compaction.postCompactionTokenBudgetIsDefault
    ) {
      compaction.postCompactionTokenBudget = Math.max(
        1,
        Math.floor(
          compaction.contextWindow! *
            (compaction.retainedFraction ?? DEFAULT_COMPRESSION_SETTINGS.retainedThreshold / 100)
        )
      )
      compaction.postCompactionTokenBudgetIsDefault = true
    }
  }
  return { modelParams, ...(compaction ? { compaction } : {}) }
}

/** Project the selected model's supported inference settings without reading credentials. */
export function buildProviderAttemptModelParams(
  providerId: string,
  targetModelId: string | undefined,
  appSettings: AppSettings
): SendOptions["modelParams"] {
  const subscriptionDefinition = getSubscriptionProvider(providerId, appSettings.customProviders)
  const providerConfig =
    appSettings.providerSettings?.[providerId] ??
    appSettings.customProviders?.find((provider) => provider.id === providerId)
  const params = buildModelInferenceParams(providerConfig, {
    providerId,
    // Capability conditions accept partial metadata: unknown fields are not
    // treated as explicit lack of support by the parameter resolver.
    modelConfig: targetModelId
      ? ({
          id: targetModelId,
          ...resolveModelMeta(
            providerId,
            targetModelId,
            appSettings.providerSettings,
            appSettings.customProviders
          ),
        } as ModelConfig)
      : undefined,
    schema: getSchemaForProvider(providerId, {
      ...Object.fromEntries(
        (appSettings.customProviders ?? []).map((provider) => [
          provider.id,
          { apiProtocol: provider.apiProtocol, name: provider.customName },
        ])
      ),
      ...(subscriptionDefinition?.source === "plugin" && subscriptionDefinition.protocol
        ? {
            [providerId]: {
              apiProtocol: subscriptionDefinition.protocol,
              name: subscriptionDefinition.name,
            },
          }
        : {}),
    }),
  })
  const limit = resolveModelMaxOutputTokens(
    targetModelId,
    providerId,
    appSettings.providerSettings,
    appSettings.customProviders
  )
  return limit !== undefined
    ? {
        ...params,
        maxOutputTokens: Math.min(
          params?.maxOutputTokens ?? defaultOutputTokens(providerId, targetModelId, limit, params),
          limit
        ),
      }
    : params
}

/**
 * An alias's own parameters over the provider's. Claude Code takes no sampling
 * parameters, and a model that has none is not given them.
 */
export function applyParameterDefaults(
  params: SendOptions["modelParams"],
  defaults: ModelMappingParameterDefaults | undefined,
  target: { providerId: string; modelId: string; settings: AppSettings; engine?: BuiltinEngine }
): SendOptions["modelParams"] {
  if (!defaults) return params
  const { providerId, modelId, settings, engine } = target
  const samples =
    engine !== "claude-agent-sdk" &&
    claude55CapabilitiesForModel(modelId)?.supportsSampling !== false &&
    resolveModelMeta(providerId, modelId, settings.providerSettings, settings.customProviders)
      .supportsTemperature !== false
  const { maxTokens, ...sampling } = defaults
  const next = {
    ...params,
    ...(samples
      ? Object.fromEntries(
          Object.entries(sampling).filter(
            ([, value]) => typeof value === "number" && Number.isFinite(value)
          )
        )
      : {}),
    ...(typeof maxTokens === "number" && maxTokens > 0
      ? { maxOutputTokens: Math.min(maxTokens, params?.maxOutputTokens ?? Infinity) }
      : {}),
  }
  return Object.keys(next).length > 0 ? next : params
}

async function resolveProtocolAdapterSpec(
  protocol: string
): Promise<SendOptions["protocolAdapterSpec"] | undefined> {
  const { getProtocolAdapter } =
    await import("@cognia/provider-core/providers/protocol-adapter-registry")
  const adapterDef = getProtocolAdapter(protocol)
  if (!adapterDef) return undefined
  if (adapterDef.spec.kind === "code") {
    const separator = protocol.indexOf(":")
    return {
      kind: "code",
      pluginId: separator > 0 ? protocol.slice(0, separator) : protocol,
      adapterId: protocol,
    }
  }
  return adapterDef.spec
}

/** Counted on the row as it is when the write runs: turns overlap, and the pool may be edited. */
async function persistRotation(
  providerId: string,
  isCustomProvider: boolean,
  selection: ApiKeySelection
): Promise<void> {
  try {
    const { useSettingsStore } = await import("@/stores/settings")
    const store = useSettingsStore.getState()
    if (isCustomProvider) {
      await store.updateCustomProvider(providerId, (row) => recordKeyUse(row, selection))
    } else {
      await store.setProviderConfig(providerId, (row) => recordKeyUse(row, selection))
    }
  } catch (error) {
    console.warn("api key rotation advance persist failed", error)
  }
}

/** Whether the conversation or its agent names this account, which then goes before a saved key. */
export function isNamedAccount(
  accountId: string | null,
  session: Pick<ChatSession, "accountId"> | null | undefined,
  character: Pick<Character, "accountIdOverride"> | null | undefined
): boolean {
  return (
    Boolean(accountId) &&
    (accountId === session?.accountId || accountId === character?.accountIdOverride)
  )
}

/** Resolve the account-bound transport without mutating manual API settings. */
export async function resolveSubscriptionProviderCredential(
  providerId: string,
  appSettings: AppSettings,
  selectedAccountId?: string | null
): Promise<{
  apiKey: string
  baseURL: string
  headers?: Record<string, string>
  protocol?: string
  apiFlavor?: "chat" | "responses"
  plan?: true
  account: true
} | null> {
  const definition = getSubscriptionProvider(providerId, appSettings.customProviders)
  const accountProvider = definition?.id
  const subscriptionAccountId =
    selectedAccountId === undefined && accountProvider
      ? (appSettings.defaultAccountIds?.[accountProvider] ?? null)
      : (selectedAccountId ?? null)
  const credential = isOpencodeChatProviderId(providerId)
    ? await resolveOpencodeVaultCredential(providerId, subscriptionAccountId)
    : isCodexChatProviderId(providerId)
      ? await resolveCodexVaultCredential(providerId, subscriptionAccountId)
      : providerId === "commandcode"
        ? await resolveCommandcodeVaultCredential(providerId, subscriptionAccountId)
        : definition
          ? await resolveManagedSubscriptionCredential(definition, subscriptionAccountId)
          : null
  if (!credential) return null
  const config =
    appSettings.providerSettings?.[providerId] ??
    appSettings.customProviders?.find((provider) => provider.id === providerId)
  // The account's key goes to the account's address, and the row's headers,
  // entered for the row's, only join it when that is the same server.
  const headers = {
    ...(definition?.billingMode !== "subscription" &&
    sameEndpointOrigin(
      credential.baseURL,
      resolveEffectiveBaseURL(providerId, config) ?? definition?.baseUrl
    )
      ? config?.customHeaders
      : {}),
    ...credential.headers,
  }
  return {
    ...credential,
    ...(definition?.protocol && definition.source !== "builtin"
      ? { protocol: definition.protocol }
      : {}),
    ...(definition?.protocol === "openai" && definition.apiFlavor
      ? { apiFlavor: definition.apiFlavor }
      : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(definition?.billingMode === "subscription" ? { plan: true as const } : {}),
    account: true,
  }
}

/** The Bedrock part of a request's credentials. */
export function bedrockCredentials(bedrock: BedrockConnectionSettings | undefined) {
  if (!bedrock) return {}
  return {
    bedrockAuthMode: bedrock.authMode,
    region: bedrock.region,
    accessKeyId: bedrock.accessKeyId,
    secretAccessKey: bedrock.secretAccessKey,
    sessionToken: bedrock.sessionToken,
    profile: bedrock.profile,
    roleArn: bedrock.roleArn,
    roleSessionName: bedrock.roleSessionName,
  }
}

/** Stands in for a key the driven Host holds; never leaves this module. */
const HOST_KEY_PLACEHOLDER = "cognia-host-sealed-key"

/**
 * Resolve credentials and protocol metadata for one concrete provider
 * attempt. The result is intentionally separate from RoutingPlan so secrets
 * are obtained immediately before dispatch and never persisted with a plan.
 */
export async function resolveProviderAttemptOptions(
  providerId: string,
  appSettings: AppSettings,
  selectedAccountId?: string | null,
  preferSelectedAccount = Boolean(selectedAccountId),
  selectedModelId?: string
): Promise<ProviderAttemptOptions> {
  if (
    providerId.includes(":") &&
    !getAllProviders()[providerId] &&
    !appSettings.customProviders?.some((provider) => provider.id === providerId)
  )
    return {}
  const subscriptionDefinition = getSubscriptionProvider(providerId, appSettings.customProviders)
  const hasApiSubscription =
    !!subscriptionDefinition && subscriptionDefinition.authMode !== "anthropic-oauth"
  const preferSubscriptionAccount =
    (preferSelectedAccount || subscriptionDefinition?.billingMode === "subscription") &&
    hasApiSubscription
  // ADR-0224 A6: the `/pair` Host this device drives holds a key for this
  // built-in provider and this device has none. The turn names the provider
  // and its endpoint; the Host fills the key (`fill_host_provider_key`), which
  // never comes here. The placeholder only lets the resolver answer with the
  // endpoint, and is removed below before anything is sent.
  const localProviderConfig = appSettings.providerSettings?.[providerId]
  const hostKeyed =
    isRemoteHostKeyedProvider(providerId) &&
    !hasOwnKey(localProviderConfig) &&
    isVendorEndpoint(providerId, localProviderConfig?.baseURL) &&
    !appSettings.customProviders?.some((provider) => provider.id === providerId) &&
    !preferSubscriptionAccount
  const resolvableProviderSettings = hostKeyed
    ? {
        ...appSettings.providerSettings,
        [providerId]: {
          ...(appSettings.providerSettings?.[providerId] ?? { providerId }),
          enabled: true,
          apiKey: HOST_KEY_PLACEHOLDER,
        },
      }
    : appSettings.providerSettings
  const snapshot = createProviderSettingsSnapshot({
    defaultProvider: appSettings.defaultProvider,
    providerSettings: resolvableProviderSettings as
      Record<string, import("@/lib/ai/provider-resolution").ProviderSettingsEntry> | undefined,
    customProviders: appSettings.customProviders as
      import("@/lib/ai/provider-resolution").RichCustomProviderEntry[] | undefined,
  })
  const resolution = resolveFeatureProvider(
    {
      featureId: "chat-send",
      routeProfile: "general-text",
      selectionMode: "explicit-provider",
      providerId,
      fallbackMode: "none",
    },
    snapshot
  )
  const providerConfig =
    appSettings.providerSettings?.[providerId] ??
    appSettings.customProviders?.find((provider) => provider.id === providerId)
  const buildAttemptModelParams = (modelId?: string) =>
    buildProviderAttemptModelParams(providerId, selectedModelId ?? modelId, appSettings)
  const concurrentLimit = providerConcurrencyLimit(providerConfig?.connectionParams)
  const concurrency = concurrentLimit ? { concurrentLimit } : {}

  if (resolution.kind === "resolved") {
    const providerCredentials: NonNullable<SendOptions["providerCredentials"]> = {
      apiKey: resolution.apiKey,
      baseURL: resolution.baseURL,
      protocol:
        subscriptionDefinition?.source === "plugin"
          ? subscriptionDefinition.protocol!
          : resolution.protocol,
      ...(subscriptionDefinition?.source === "plugin" &&
      subscriptionDefinition.protocol === "openai"
        ? { apiFlavor: subscriptionDefinition.apiFlavor ?? "chat" }
        : resolution.apiFlavor
          ? { apiFlavor: resolution.apiFlavor }
          : {}),
      ...bedrockCredentials(resolution.bedrock),
    }
    // Parameters tab → AI SDK call options, including the provider-specific
    // knobs projected through the provider's parameter schema (`providerOptions`).
    const modelParams = buildAttemptModelParams(resolution.model)
    // Static transport headers from the settings UI (`customHeaders`) — the
    // resolver already folded them into `resolution.headers`. An account brings
    // its own set below.
    if (resolution.headers) providerCredentials.headers = { ...resolution.headers }

    if (hostKeyed) {
      delete providerCredentials.apiKey
      return {
        providerCredentials,
        protocolAdapterSpec: await resolveProtocolAdapterSpec(
          providerCredentials.protocol ?? resolution.protocol
        ),
        ...(modelParams ? { modelParams } : {}),
        ...(resolution.model ? { defaultModel: resolution.model } : {}),
        ...concurrency,
      }
    }

    if (providerConfig?.apiKeyRotationEnabled && !preferSubscriptionAccount) {
      const selection = selectApiKey(providerConfig)
      if (selection.apiKey) providerCredentials.apiKey = selection.apiKey
      if (selection.index !== undefined) {
        void persistRotation(providerId, resolution.isCustomProvider, selection)
      }
    }
    if ((!resolution.apiKey || preferSubscriptionAccount) && hasApiSubscription) {
      const vaultCredential = await resolveSubscriptionProviderCredential(
        providerId,
        appSettings,
        selectedAccountId
      )
      // A deliberate account switch must never silently bill the manual key.
      if (
        !vaultCredential &&
        (preferSubscriptionAccount ||
          subscriptionDefinition?.source === "custom" ||
          subscriptionDefinition?.source === "plugin")
      )
        return {}
      if (vaultCredential) {
        providerCredentials.apiKey = vaultCredential.apiKey
        providerCredentials.baseURL = vaultCredential.baseURL
        if (vaultCredential.protocol) providerCredentials.protocol = vaultCredential.protocol
        if (vaultCredential.apiFlavor) providerCredentials.apiFlavor = vaultCredential.apiFlavor
        if (vaultCredential.headers) providerCredentials.headers = vaultCredential.headers
        else delete providerCredentials.headers
        if (vaultCredential.plan) providerCredentials.plan = true
        providerCredentials.account = true
      }
    }

    return {
      providerCredentials,
      protocolAdapterSpec: await resolveProtocolAdapterSpec(
        providerCredentials.protocol ?? resolution.protocol
      ),
      ...(modelParams ? { modelParams } : {}),
      ...(resolution.model ? { defaultModel: resolution.model } : {}),
      ...concurrency,
    }
  }

  if (hasApiSubscription && resolution.nextAction !== "enable_provider") {
    const vaultCredential = await resolveSubscriptionProviderCredential(
      providerId,
      appSettings,
      selectedAccountId
    )
    if (vaultCredential) {
      const defaultModel =
        subscriptionDefinition?.models?.[0] ?? getBuiltInProviderDefaultModel(providerId)
      const modelParams = buildAttemptModelParams(defaultModel)
      return {
        providerCredentials: {
          ...vaultCredential,
          protocol: subscriptionDefinition?.protocol ?? "openai",
        },
        defaultModel,
        ...(modelParams ? { modelParams } : {}),
        ...concurrency,
      }
    }
  }
  return {}
}
