// Full-fidelity snapshot / restore of the per-provider subscription vaults.
//
// Lifted out of `components/settings/subscription/import-export-buttons.tsx`
// (2026-06-07) so the WebDAV cloud-sync pipeline and the manual export/import
// dialogs share one implementation — the snapshot shape feeding
// `buildSubscriptionPackage` must never drift between the two paths.

import { isBuiltInProviderId } from "@cognia/provider-types"
import type { CustomProviderSettings } from "@cognia/provider-types/provider"
import {
  getSubscriptionProvider,
  isSubscriptionProviderFamily,
  listSubscriptionProviders,
  validateSubscriptionProvider,
} from "./provider-registry"
import type {
  PluginSubscriptionProviderDefinition,
  PluginSubscriptionProviderSingleDefinition,
} from "@cognia/plugin-contract/types/subscription/provider-definition"
import { captureDatabaseScope } from "@/lib/db/schema"
import {
  assertSubscriptionOwner,
  getAccount,
  getActiveAccount,
  getProviderPreset,
  listAccounts,
  listSubscriptionProviderIds,
  listPresets,
  saveAccount,
  saveProviderPreset,
  setActiveAccount,
  setDefaultPreset,
  SubscriptionAccountChangedError,
  type SubscriptionWriteOptions,
} from "@/lib/subscription/core/transport"
import { useAccountStore } from "@/stores/account/account-store"
import type {
  Account,
  ProviderId,
  ProviderVault,
} from "@cognia/plugin-contract/types/subscription/index"

/**
 * The local account one backup or restore belongs to, from its first read to
 * its last write. Both take many vault calls, and following whichever account
 * is unlocked at each of them would mix two accounts in one file, or write one
 * file into two accounts.
 */
export interface VaultOwner extends SubscriptionWriteOptions {
  /** Throws `SubscriptionAccountChangedError` after any switch, including one switched back. */
  assertActive(): void
}

export function captureVaultOwner(): VaultOwner {
  const { unlockedAccountId: owner } = useAccountStore.getState()
  // Custom providers live in settings, which follow the selected database.
  const scope = captureDatabaseScope()
  return {
    owner,
    assertActive() {
      assertSubscriptionOwner({ owner })
      if (!scope.isActive()) throw new SubscriptionAccountChangedError()
    },
  }
}

/**
 * Snapshot every provider's vault (full credential bytes + presets + active
 * pointer). Providers with nothing to record are omitted.
 */
export async function snapshotVaults(
  owner: VaultOwner
): Promise<Partial<Record<ProviderId, ProviderVault>>> {
  const result: Partial<Record<ProviderId, ProviderVault>> = {}
  for (const provider of await listSubscriptionProviderIds(false, owner)) {
    const summaries = await listAccounts(provider, owner)
    // `getProviderPreset` returns the resolved default preset, so its id is the
    // vault's `defaultPresetId`.
    const [activeSnapshot, presets, defaultPreset] = await Promise.all([
      getActiveAccount(provider, owner),
      listPresets(provider, owner),
      getProviderPreset(provider, owner),
    ])
    if (summaries.length === 0) {
      // Still record the empty vault when there's an active pointer / presets.
      if (activeSnapshot.activeAccountId || presets.length > 0) {
        result[provider] = {
          schemaVersion: 4,
          accounts: [],
          activeAccountId: activeSnapshot.activeAccountId,
          presets,
          defaultPresetId: defaultPreset?.id,
        }
      }
      continue
    }
    const fullAccounts: Account[] = []
    for (const summary of summaries) {
      const account = await getAccount(provider, summary.id, owner)
      if (account) fullAccounts.push(account)
    }
    result[provider] = {
      schemaVersion: 4,
      accounts: fullAccounts,
      activeAccountId: activeSnapshot.activeAccountId,
      presets,
      defaultPresetId: defaultPreset?.id,
    }
  }
  owner.assertActive()
  return result
}

/**
 * Write snapshotted vaults back into the keyring, one account / preset at a
 * time (upserts — existing accounts with the same id are replaced, others are
 * left alone). Returns the number of accounts written. A switch part-way stops
 * it: what `owner` already received stays, and no other account is written.
 */
export async function applyVaults(
  vaults: Partial<Record<ProviderId, ProviderVault>>,
  customProviders: PluginSubscriptionProviderDefinition[] | undefined,
  owner: VaultOwner
): Promise<{ accountCount: number }> {
  owner.assertActive()
  if (customProviders !== undefined) {
    await restoreCustomSubscriptionProviders(customProviders, owner)
  }
  let accountCount = 0
  for (const provider of Object.keys(vaults) as ProviderId[]) {
    const vault = vaults[provider]
    if (!vault) continue
    for (const account of vault.accounts) {
      await saveAccount(provider, account, owner)
      accountCount += 1
    }
    // Preset library + default pointer.
    for (const preset of vault.presets ?? []) {
      await saveProviderPreset(provider, preset, owner)
    }
    if (vault.defaultPresetId !== undefined) {
      await setDefaultPreset(provider, vault.defaultPresetId ?? null, owner)
    }
    if (vault.activeAccountId !== undefined) {
      await setActiveAccount(provider, vault.activeAccountId ?? null, owner)
    }
  }
  return { accountCount }
}

/** Export only user-owned setup fields, never plugin registrations or provider API keys. */
export async function snapshotCustomSubscriptionProviders(
  owner: VaultOwner
): Promise<PluginSubscriptionProviderDefinition[]> {
  const { useSettingsStore } = await import("@/stores/settings/settings-store")
  owner.assertActive()
  return listSubscriptionProviders(useSettingsStore.getState().settings?.customProviders)
    .filter((definition) => definition.source === "custom")
    .map((definition) => ({
      id: definition.id,
      name: definition.name,
      baseUrl: definition.baseUrl!,
      protocol: definition.protocol!,
      models:
        definition.modelMetadata?.map((model) =>
          Object.entries(model).every(([key, value]) => key === "id" || value === undefined)
            ? model.id
            : model
        ) ?? definition.models!,
      ...(definition.apiFlavor ? { apiFlavor: definition.apiFlavor } : {}),
      ...(definition.modelApi ? { modelApi: definition.modelApi } : {}),
      ...(definition.apiKeyUrl ? { apiKeyUrl: definition.apiKeyUrl } : {}),
      ...(definition.usageUrl ? { usageUrl: definition.usageUrl } : {}),
      ...(definition.docsUrl ? { docsUrl: definition.docsUrl } : {}),
      ...(definition.description ? { description: definition.description } : {}),
    }))
}

async function restoreCustomSubscriptionProviders(
  definitions: PluginSubscriptionProviderDefinition[],
  owner: VaultOwner
): Promise<void> {
  if (!Array.isArray(definitions)) throw new Error("Invalid custom subscription provider metadata")
  const { useSettingsStore } = await import("@/stores/settings/settings-store")
  owner.assertActive()
  const existing = useSettingsStore.getState().settings?.customProviders ?? []
  const seen = new Set<string>()
  const singles: PluginSubscriptionProviderSingleDefinition[] = []
  // Validate every definition and collision before mutating settings or vaults.
  for (const definition of definitions) {
    validateSubscriptionProvider(definition)
    if (isSubscriptionProviderFamily(definition)) {
      throw new Error("Custom subscription providers do not support multi-variant families")
    }
    if (
      definition.id.includes(":") ||
      isBuiltInProviderId(definition.id) ||
      getSubscriptionProvider(definition.id) !== undefined ||
      seen.has(definition.id)
    ) {
      throw new Error("Subscription backup contains a reserved or duplicate custom provider id")
    }
    seen.add(definition.id)
    const current = existing.find((provider) => provider.id === definition.id)
    if (current) assertSameConnection(current, definition)
    singles.push(definition)
  }
  const { upsertCustomProvider, updateCustomProvider } = useSettingsStore.getState()
  for (const definition of singles) {
    owner.assertActive()
    const models = definition.models.map((model) => (typeof model === "string" ? model : model.id))
    const restored = {
      name: definition.name,
      customName: definition.name,
      baseURL: definition.baseUrl,
      apiProtocol: definition.protocol,
      apiFlavor: definition.apiFlavor,
      customModels: models,
      models,
      customModelMetadata: Object.fromEntries(
        definition.models.map((model) =>
          typeof model === "string" ? [model, { id: model }] : [model.id, model]
        )
      ),
      subscription: {
        apiKeyUrl: definition.apiKeyUrl,
        usageUrl: definition.usageUrl,
        docsUrl: definition.docsUrl,
        description: definition.description,
        modelApi: definition.modelApi,
      },
    }
    if (existing.some((provider) => provider.id === definition.id)) {
      // Merged into the row the save finds, which keeps its key and its own choices.
      await updateCustomProvider(definition.id, (row) => {
        if (!row) return null
        assertSameConnection(row, definition)
        return { ...restored, defaultModel: row.defaultModel || models[0] }
      })
    } else {
      await upsertCustomProvider({
        ...restored,
        id: definition.id,
        providerId: definition.id,
        isCustom: true,
        defaultModel: models[0],
        enabled: true,
      })
    }
  }
}

/** The stored key stays with the endpoint it was entered for. */
function assertSameConnection(
  row: CustomProviderSettings,
  definition: PluginSubscriptionProviderSingleDefinition
): void {
  if (
    !row.subscription ||
    row.baseURL !== definition.baseUrl ||
    row.apiProtocol !== definition.protocol ||
    (row.apiFlavor ?? "chat") !== (definition.apiFlavor ?? "chat")
  ) {
    throw new Error(
      `Custom subscription provider ${definition.id} conflicts with the current connection`
    )
  }
}
