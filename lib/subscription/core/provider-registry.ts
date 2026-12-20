import type { CustomProviderSettings } from "@cognia/provider-types/provider"
import {
  getBuiltInProviderDefaultBaseURL,
  getBuiltInProviderDefaultModel,
  isBuiltInProviderId,
} from "@cognia/provider-types"
import {
  registerProviderDefinition,
  unregisterProvider,
} from "@cognia/provider-core/providers/provider-loader"
import { createOverlayRegistry } from "@/lib/plugin/registries/createOverlayRegistry"
import { resolvePluginIcon } from "@/lib/plugin/utils/icon"
import {
  registerRuntimeBrand,
  unregisterRuntimeBrandsByPlugin,
} from "@/lib/plugin/registries/runtime-brand-registry"
import { unregisterSubscriptionUsageParsersByPlugin } from "@/lib/subscription/limits/usage-parser-registry"
import {
  expandPluginSubscriptionProviders,
  isSubscriptionProviderFamily,
  validateSubscriptionProvider,
  type PluginSubscriptionProviderDefinition,
  type PluginSubscriptionProviderSingleDefinition,
  type SubscriptionProviderDefinition,
  type SubscriptionModelDefinition,
} from "@cognia/plugin-contract/types/subscription/provider-definition"
export {
  expandPluginSubscriptionProviders,
  isSubscriptionProviderFamily,
  validateSubscriptionProvider,
} from "@cognia/plugin-contract/types/subscription/provider-definition"

import { notifySubscriptionChanged } from "./subscription-events"
import type { getDb } from "@/lib/db/schema"
import { isValidSubscriptionProviderId } from "@cognia/plugin-contract/types/subscription/credential"

/**
 * An account-bound settings write: the database a person-started save was
 * captured in (`captureDatabaseScope`), the same shape `saveSettings` takes.
 */
export interface SettingsWriteScope {
  db: ReturnType<typeof getDb>
  assertActive(): void
}

export type {
  PluginSubscriptionProviderDefinition,
  SubscriptionProviderDefinition,
} from "@cognia/plugin-contract/types/subscription/provider-definition"

const builtins: readonly SubscriptionProviderDefinition[] = [
  { id: "anthropic", name: "Anthropic", authMode: "anthropic-oauth", source: "builtin" },
  { id: "codex", name: "Codex", authMode: "codex-oauth", source: "builtin" },
  {
    id: "opencode",
    name: "OpenCode",
    authMode: "api-key",
    source: "builtin",
    legacyCredentialKind: "opencode",
    protocol: "openai",
    baseUrl: getBuiltInProviderDefaultBaseURL("opencode"),
    apiKeyUrl: "https://opencode.ai/auth",
    plans: [
      {
        id: "zen",
        name: "Zen",
        baseUrl: getBuiltInProviderDefaultBaseURL("opencode")!,
        chatProviderId: "opencode",
      },
      {
        id: "go",
        name: "Go",
        baseUrl: getBuiltInProviderDefaultBaseURL("opencode-go")!,
        chatProviderId: "opencode-go",
      },
    ],
  },
  {
    id: "commandcode",
    name: "CommandCode",
    authMode: "api-key",
    source: "builtin",
    legacyCredentialKind: "commandcode",
    protocol: "openai",
    baseUrl: getBuiltInProviderDefaultBaseURL("commandcode"),
    models: [getBuiltInProviderDefaultModel("commandcode")!, "claude-sonnet-5"],
    apiKeyUrl: "https://commandcode.ai/settings/keys",
    usageUrl: "https://commandcode.ai/studio",
    docsUrl: "https://commandcode.ai/docs/provider",
  },
]

const plugins = createOverlayRegistry<SubscriptionProviderDefinition>({
  name: "subscription-provider",
  conflictPolicy: "first-wins-cross-plugin",
})
const listeners = new Set<() => void>()
let providersVersion = 0
export function subscribeSubscriptionProviders(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
export function getSubscriptionProvidersVersion(): number {
  return providersVersion
}
function changed() {
  providersVersion += 1
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      /* Keep other registry consumers up to date. */
    }
  }
  notifySubscriptionChanged()
}

export { isValidSubscriptionProviderId } from "@cognia/plugin-contract/types/subscription/credential"

/** Preserve the existing ID-only host surface while retaining declared model information. */
export function subscriptionModelMetadata(
  definition: Pick<PluginSubscriptionProviderSingleDefinition, "models">
): SubscriptionModelDefinition[] {
  return definition.models.map((model) =>
    typeof model === "string" ? { id: model } : structuredClone(model)
  )
}

export function listSubscriptionProviders(
  customProviders: readonly CustomProviderSettings[] = []
): SubscriptionProviderDefinition[] {
  const pluginDefinitions = plugins.entries().map(({ entry }) => entry)
  const reservedIds = new Set([
    ...builtins.flatMap((provider) => [
      provider.id,
      ...(provider.plans?.map((plan) => plan.chatProviderId) ?? []),
    ]),
    ...pluginDefinitions.map((provider) => provider.id),
  ])
  const metadataFields = new Set(["apiKeyUrl", "usageUrl", "docsUrl", "description", "modelApi"])
  const custom = customProviders.flatMap((provider): SubscriptionProviderDefinition[] => {
    const metadata = provider.subscription
    if (
      !metadata ||
      typeof metadata !== "object" ||
      Array.isArray(metadata) ||
      Object.keys(metadata).some((field) => !metadataFields.has(field))
    )
      return []
    const definition: PluginSubscriptionProviderSingleDefinition = {
      id: provider.id,
      name: provider.customName,
      baseUrl: provider.baseURL!,
      protocol: provider.apiProtocol as "openai" | "anthropic",
      ...(provider.apiFlavor && provider.apiFlavor !== "auto"
        ? { apiFlavor: provider.apiFlavor }
        : {}),
      models: provider.customModels.map((id) => {
        const { capabilities, ...model } = provider.customModelMetadata?.[id] ?? { id }
        return {
          ...model,
          id,
          supportsTools: model.supportsTools ?? capabilities?.functionCalling,
          supportsVision: model.supportsVision ?? capabilities?.vision,
          supportsStreaming: model.supportsStreaming ?? capabilities?.streaming,
        }
      }),
      modelApi: metadata.modelApi,
      apiKeyUrl: metadata.apiKeyUrl,
      usageUrl: metadata.usageUrl,
      docsUrl: metadata.docsUrl,
      description: metadata.description,
    }
    try {
      validateSubscriptionProvider(definition)
      if (
        isBuiltInProviderId(definition.id) ||
        reservedIds.has(definition.id) ||
        definition.id.includes(":")
      )
        return []
      reservedIds.add(definition.id)
      return [
        {
          ...definition,
          models: provider.customModels,
          modelMetadata: subscriptionModelMetadata(definition),
          authMode: "api-key",
          source: "custom",
        },
      ]
    } catch {
      return []
    }
  })
  return [...builtins, ...custom, ...pluginDefinitions]
}

export function getSubscriptionProvider(
  id: string,
  customProviders: readonly CustomProviderSettings[] = []
): SubscriptionProviderDefinition | undefined {
  return listSubscriptionProviders(customProviders).find(
    (provider) => provider.id === id || provider.plans?.some((plan) => plan.chatProviderId === id)
  )
}

export interface RegisterPluginSubscriptionProviderOptions {
  installRoot?: string
  /** Plugin top-level `manifest.icon` inherited when the provider omits `icon`. */
  manifestIcon?: string
}

function resolveUsablePluginIcon(
  icon: string | undefined,
  pluginRoot: string | undefined,
  pluginId: string
) {
  if (!icon) return undefined
  const candidate = resolvePluginIcon({ icon, pluginRoot, pluginId })
  return candidate?.kind === "fallback" ? undefined : candidate
}

export function registerPluginSubscriptionProvider(
  definition: PluginSubscriptionProviderDefinition,
  pluginId: string,
  options?: RegisterPluginSubscriptionProviderOptions
): string {
  validateSubscriptionProvider(definition)
  const expanded = expandPluginSubscriptionProviders(definition)
  const isFamily = isSubscriptionProviderFamily(definition)
  const groupId = isFamily ? `${pluginId}:${definition.id}` : undefined
  if (groupId && !isValidSubscriptionProviderId(groupId)) {
    throw new Error("Invalid namespaced subscription provider id")
  }

  for (const entry of expanded) {
    const namespacedId = `${pluginId}:${entry.id}`
    if (!isValidSubscriptionProviderId(namespacedId)) {
      throw new Error("Invalid namespaced subscription provider id")
    }
  }

  if (groupId) {
    const groupIcon = resolveUsablePluginIcon(
      definition.icon ?? options?.manifestIcon,
      options?.installRoot,
      pluginId
    )
    const groupIconDark = resolveUsablePluginIcon(
      definition.iconDark,
      options?.installRoot,
      pluginId
    )
    if (groupIcon || groupIconDark || definition.brandColor) {
      registerRuntimeBrand({
        id: groupId,
        pluginId,
        ...(groupIcon ? { icon: groupIcon } : {}),
        ...(groupIconDark ? { iconDark: groupIconDark } : {}),
        ...(definition.brandColor ? { brandColor: definition.brandColor } : {}),
      })
    }
  }

  let firstRegisteredId = ""
  for (const entry of expanded) {
    const id = `${pluginId}:${entry.id}`
    if (!firstRegisteredId) firstRegisteredId = id

    const resolvedIcon = resolveUsablePluginIcon(
      entry.icon ?? options?.manifestIcon,
      options?.installRoot,
      pluginId
    )
    const resolvedIconDark = resolveUsablePluginIcon(entry.iconDark, options?.installRoot, pluginId)
    const {
      groupLocalId: _groupLocalId,
      groupName,
      groupNameKey,
      groupDescription,
      groupDescriptionKey,
      region,
      ...single
    } = entry

    const registered: SubscriptionProviderDefinition = {
      ...structuredClone(single),
      models: single.models.map((model) => (typeof model === "string" ? model : model.id)),
      modelMetadata: subscriptionModelMetadata(single),
      ...(single.protocol === "openai" ? { apiFlavor: single.apiFlavor ?? "chat" } : {}),
      ...(resolvedIcon ? { resolvedIcon } : {}),
      ...(resolvedIconDark ? { resolvedIconDark } : {}),
      ...(groupId ? { groupId } : {}),
      ...(groupName !== undefined ? { groupName } : {}),
      ...(groupNameKey !== undefined ? { groupNameKey } : {}),
      ...(groupDescription !== undefined ? { groupDescription } : {}),
      ...(groupDescriptionKey !== undefined ? { groupDescriptionKey } : {}),
      ...(region !== undefined ? { region } : {}),
      id,
      authMode: "api-key",
      source: "plugin",
      pluginId,
    }
    plugins.register(id, registered, { pluginId })
    if (resolvedIcon || resolvedIconDark || single.brandColor) {
      registerRuntimeBrand({
        id,
        pluginId,
        ...(resolvedIcon ? { icon: resolvedIcon } : {}),
        ...(resolvedIconDark ? { iconDark: resolvedIconDark } : {}),
        ...(single.brandColor ? { brandColor: single.brandColor } : {}),
      })
    }
    registerProviderDefinition(
      {
        id,
        name: single.name,
        type: "cloud",
        protocol: single.protocol,
        ...(single.protocol === "openai" ? { apiFlavor: single.apiFlavor ?? "chat" } : {}),
        defaultBaseURL: single.baseUrl,
        apiKeyRequired: true,
        baseURLRequired: false,
        defaultModel: registered.models![0],
        defaultEnabled: false,
        category: "specialized",
        description: single.description,
        models: registered.modelMetadata!.map((model) => ({
          name: model.name ?? model.id,
          contextLength: 0,
          supportsTools: true,
          supportsVision: false,
          supportsAudio: false,
          supportsVideo: false,
          supportsStreaming: true,
          ...model,
          knownFields: Object.keys(model).filter(
            (field) => model[field as keyof typeof model] !== undefined
          ),
        })),
      },
      "plugin"
    )
  }

  changed()
  return firstRegisteredId
}

export function unregisterSubscriptionProvidersByPlugin(pluginId: string): number {
  const owned = plugins.entries().filter((entry) => entry.pluginId === pluginId)
  for (const { id } of owned) unregisterProvider(id)
  unregisterRuntimeBrandsByPlugin(pluginId)
  unregisterSubscriptionUsageParsersByPlugin(pluginId)
  const removed = plugins.unregisterByPlugin(pluginId)
  if (removed) changed()
  return removed
}

export async function saveCustomSubscriptionProvider(
  input: Omit<PluginSubscriptionProviderSingleDefinition, "id">,
  /**
   * The account database a person-started save was captured in; a save whose
   * account switched away rejects instead of landing in the active one.
   */
  scope?: SettingsWriteScope
): Promise<SubscriptionProviderDefinition> {
  if (
    input.billingMode ||
    input.brandId ||
    input.icon ||
    input.iconDark ||
    input.brandColor ||
    input.nameKey ||
    input.descriptionKey ||
    input.relatedProviderIds ||
    input.usage ||
    input.credentials
  ) {
    throw new Error(
      "Billing, brand and usage declarations must be installed through a provider plugin"
    )
  }
  const { uuidv7 } = await import("./uuidv7")
  const definition = { ...input, id: `custom-${uuidv7()}` }
  validateSubscriptionProvider(definition)
  const modelMetadata = subscriptionModelMetadata(definition)
  const models = modelMetadata.map((model) => model.id)
  const { useSettingsStore } = await import("@/stores/settings/settings-store")
  await useSettingsStore.getState().upsertCustomProvider(
    {
      id: definition.id,
      providerId: definition.id,
      isCustom: true,
      name: definition.name,
      customName: definition.name,
      baseURL: definition.baseUrl,
      apiProtocol: definition.protocol,
      apiFlavor: definition.apiFlavor,
      customModels: models,
      models,
      customModelMetadata: Object.fromEntries(modelMetadata.map((model) => [model.id, model])),
      defaultModel: models[0],
      enabled: true,
      subscription: {
        apiKeyUrl: definition.apiKeyUrl,
        usageUrl: definition.usageUrl,
        docsUrl: definition.docsUrl,
        description: definition.description,
        modelApi: definition.modelApi,
      },
    },
    scope
  )
  changed()
  return { ...definition, models, modelMetadata, authMode: "api-key", source: "custom" }
}
