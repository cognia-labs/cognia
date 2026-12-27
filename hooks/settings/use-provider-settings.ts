"use client"

/**
 * Component-facing provider settings adapter.
 *
 * Provider configuration, persisted UI preferences, connection-test state,
 * and store mutations stay behind this single surface so consumers do not
 * maintain competing copies of provider state.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useSettingsStore } from "@/stores/settings"
import { getAllProviders, PROVIDERS } from "@cognia/provider-types/provider"
import type {
  CustomModelMetadata,
  CustomProviderSettings,
  ProviderModelDiscoveryEntry,
  ProviderName,
  ProviderUIPreferences,
  UserProviderSettings,
} from "@cognia/provider-types/provider"
import { isLocalProviderName } from "@cognia/provider-types/local-provider"
import {
  testCustomProviderConnectionByProtocol,
  testProviderConnection,
  type ApiTestResult,
} from "@cognia/provider-core/providers/api-test"
import { discoverLocalProviderModels } from "@cognia/provider-core/providers/model-discovery"
import {
  buildProviderVerificationFingerprint,
  getActiveCredential,
} from "@cognia/provider-core/providers/completeness"
import { testAndDiscoverBedrock } from "@/lib/ai/providers/bedrock-connection"
import { shouldUseHostLlmClient } from "@/lib/ai/host-llm-client"
import { testHostProviderConnection } from "@/lib/ai/providers/host-connection"
import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"

import { resolveSubscriptionProviderCredential } from "@/lib/ai/providers/provider-attempt-options"
import { subscribeSubscriptionChanged } from "@/lib/subscription/core/subscription-events"
import { recordCredentialVerdict, type UsedCredential } from "@/lib/ai/routing/provider-credential"
import { sha256Hex } from "@/lib/share/hash"
import { isCredentialRefused } from "@cognia/provider-routing/error-classifier"
import type { RowPatch } from "@/lib/settings/provider-mutations"
import type { AppSettings } from "@cognia/agent-config-types"

import {
  getSubscriptionProvider,
  listSubscriptionProviders,
  subscribeSubscriptionProviders,
} from "@/lib/subscription/core/provider-registry"
import type { SubscriptionProviderDefinition } from "@cognia/plugin-contract/types/subscription/provider-definition"

function isVerifyingResult(result: ApiTestResult): boolean {
  return result.success && result.authoritative !== false && result.outcome !== "limited"
}

function subscriptionOnlyConfig<T extends UserProviderSettings>(
  cfg: T,
  definition?: SubscriptionProviderDefinition
): T {
  return {
    ...cfg,
    apiKey: "",
    apiKeys: [],
    apiKeyRotationEnabled: false,
    apiKeyRotationStrategy: undefined,
    apiKeyUsageStats: undefined,
    currentKeyIndex: 0,
    customHeaders: undefined,
    baseURL: definition?.baseUrl,
    apiProtocol: definition?.protocol,
    apiFlavor: definition?.apiFlavor,
  }
}

function isUnavailablePluginProvider(
  id: string,
  settings: AppSettings | null | undefined
): boolean {
  return (
    id.includes(":") &&
    !getAllProviders()[id] &&
    !settings?.customProviders?.some((provider) => provider.id === id)
  )
}

/** What a row shows of a signed-in account: which credential it is, never the secret. */
type SubscriptionIdentity = Pick<UserProviderSettings, "apiKey" | "apiKeys" | "baseURL">

// Hash the complete transport so account rotation and relay/header changes
// invalidate verification.
async function subscriptionIdentity(
  credential: NonNullable<Awaited<ReturnType<typeof resolveSubscriptionProviderCredential>>>
): Promise<SubscriptionIdentity> {
  return {
    apiKey: `subscription:${await sha256Hex(JSON.stringify(credential))}`,
    apiKeys: [],
    baseURL: credential.baseURL,
  }
}

/** The part of a definition an account's credential was resolved for. */
function connectionOf(definition: SubscriptionProviderDefinition | undefined): string {
  return JSON.stringify([
    definition?.baseUrl,
    definition?.protocol,
    definition?.apiFlavor,
    definition?.billingMode,
  ])
}

async function prepareConnectionConfigs<T extends UserProviderSettings>(
  id: string,
  cfg: T,
  settings: AppSettings | null | undefined,
  allowSubscription: boolean
): Promise<{ effectiveCfg: T; verificationCfg: T; credential: UsedCredential } | null> {
  if (isUnavailablePluginProvider(id, settings)) return null
  const definition = getSubscriptionProvider(id, settings?.customProviders)
  const subscriptionOnly = definition?.billingMode === "subscription"
  if (subscriptionOnly) cfg = subscriptionOnlyConfig(cfg, definition)
  const ownKey = getActiveCredential(cfg)
  const own = {
    effectiveCfg: cfg,
    verificationCfg: cfg,
    credential: ownKey ? { key: ownKey } : {},
  }
  if (!settings) return subscriptionOnly ? null : own
  if ((!allowSubscription && !subscriptionOnly) || (!subscriptionOnly && ownKey)) return own
  const credential = await resolveSubscriptionProviderCredential(id, settings)
  if (!credential) return subscriptionOnly ? null : own
  if (subscriptionOnly && getSubscriptionProvider(id, settings.customProviders) !== definition)
    return null
  return {
    effectiveCfg: {
      ...cfg,
      apiKey: credential.apiKey,
      baseURL: credential.baseURL,
      customHeaders: credential.headers,
    },
    verificationCfg: { ...cfg, ...(await subscriptionIdentity(credential)) },
    credential: {},
  }
}

/** Routing passes over a refused key, so it hears what a test found out about one. */
async function keepVerdict(
  id: string,
  credential: UsedCredential | undefined,
  { success, authoritative, message }: ApiTestResult
): Promise<void> {
  if (!credential || authoritative === false) return
  const refused = !success && isCredentialRefused(message)
  if (success || refused) {
    await recordCredentialVerdict(id, credential, { refused, ...(refused && { error: message }) })
  }
}

/** What a finished test says about the row it was made for. */
function verificationOf(
  result: ApiTestResult,
  testedCfg: UserProviderSettings
): Partial<UserProviderSettings> {
  return {
    lastVerifiedAt: Date.now(),
    verificationMessage: result.message,
    // Only an authoritative pass verifies: a "limited" result (format check
    // only, CORS-blocked browser) must not vouch for the row. The fingerprint
    // pins the verification to the credentials and endpoint it was made with,
    // so changing either turns it stale.
    ...(isVerifyingResult(result)
      ? {
          verificationStatus: "verified" as const,
          verificationFingerprint: buildProviderVerificationFingerprint(testedCfg),
          healthStatus: "healthy" as const,
        }
      : {
          verificationStatus: "unverified" as const,
          // A limited pass reached nothing wrong; it just proved nothing.
          healthStatus: result.success ? ("unknown" as const) : ("error" as const),
        }),
  }
}

function failedTest(error: unknown): ApiTestResult {
  return {
    success: false,
    message: error instanceof Error ? error.message : String(error),
    outcome: "failed",
  }
}

/** `results` without the ones `isCurrent` rejects; the same object when all stay. */
function keepCurrent<T>(
  results: Record<string, T>,
  isCurrent: (id: string) => boolean
): Record<string, T> {
  const entries = Object.entries(results)
  const kept = entries.filter(([id]) => isCurrent(id))
  return kept.length === entries.length ? results : Object.fromEntries(kept)
}

export interface UseProviderSettingsResult {
  // ---------------------------------------------------------------------------
  // Data sources
  // ---------------------------------------------------------------------------
  providerSettings: Record<string, UserProviderSettings>
  /** Sanitized, ephemeral projection for guards and status; never edit or persist it. */
  readinessProviderSettings?: Record<string, UserProviderSettings>
  customProviders: Record<string, CustomProviderSettings>
  /** Readiness-only copy; credentials are represented by a non-secret identity digest. */
  readinessCustomProviders?: Record<string, CustomProviderSettings>
  defaultProvider: string
  uiPreferences: ProviderUIPreferences
  testResults: Record<string, ApiTestResult | null>
  customTestResults: Record<string, "success" | "error" | "limited" | null>
  customTestMessages: Record<string, string | null>
  testingProviders: Record<string, boolean>
  testingCustomProviders: Record<string, boolean>
  selectedProviderId: string | null

  // ---------------------------------------------------------------------------
  // Mutations (delegate to the settings store)
  // ---------------------------------------------------------------------------
  setSelectedProviderId: (id: string | null) => Promise<void>
  updateProviderSettings: (id: string, patch: RowPatch<UserProviderSettings>) => Promise<void>
  updateCustomProvider: (id: string, patch: RowPatch<CustomProviderSettings>) => Promise<void>
  removeCustomProvider: (id: string) => Promise<void>
  setDefaultProvider: (id: string) => Promise<void>

  // ---------------------------------------------------------------------------
  // Connection tests
  // ---------------------------------------------------------------------------
  testProvider: (id: string) => Promise<ApiTestResult | null>
  testCustomProvider: (id: string) => Promise<ApiTestResult | null>

  // ---------------------------------------------------------------------------
  // Lists (sorted / filtered for the sidebar)
  // ---------------------------------------------------------------------------
  filteredProviders: Array<[string, (typeof PROVIDERS)[string]]>
  visibleCustomProviderIds: string[]
}

export function useProviderSettings(): UseProviderSettingsResult {
  const settings = useSettingsStore((s) => s.settings)
  const setProviderConfig = useSettingsStore((s) => s.setProviderConfig)
  const setStoreDefaultProvider = useSettingsStore((s) => s.setDefaultProvider)
  const updateCustomProvider = useSettingsStore((s) => s.updateCustomProvider)
  const removeCustomProviderStore = useSettingsStore((s) => s.removeCustomProvider)
  const setProviderUIPreferences = useSettingsStore((s) => s.setProviderUIPreferences)

  const [registryRevision, setRegistryRevision] = useState(0)
  useEffect(
    () => subscribeSubscriptionProviders(() => setRegistryRevision((revision) => revision + 1)),
    []
  )
  const catalog = useMemo(() => {
    void registryRevision
    return getAllProviders()
  }, [registryRevision])
  const subscriptionDefinitions = useMemo(() => {
    void registryRevision
    return listSubscriptionProviders(settings?.customProviders)
  }, [settings?.customProviders, registryRevision])
  const subscriptionApiIds = useMemo(
    () =>
      subscriptionDefinitions
        .filter((definition) => definition.authMode !== "anthropic-oauth")
        .flatMap((definition) => [
          definition.id,
          ...(definition.plans?.map((plan) => plan.chatProviderId) ?? []),
        ]),
    [subscriptionDefinitions]
  )

  const providerSettings = useMemo(
    () => settings?.providerSettings ?? {},
    [settings?.providerSettings]
  )
  const [customTestResults, setCustomTestResults] = useState<
    Record<string, "success" | "error" | "limited" | null>
  >({})
  const [customTestMessages, setCustomTestMessages] = useState<Record<string, string | null>>({})
  const [testResults, setTestResults] = useState<Record<string, ApiTestResult | null>>({})
  const subscriptionRevision = useRef(0)
  const testedSettings = useRef(settings)
  useLayoutEffect(() => {
    const previous = testedSettings.current
    testedSettings.current = settings
    const customRow = (from: AppSettings | null, id: string) =>
      from?.customProviders?.find((provider) => provider.id === id)
    const sameProvider = (id: string) =>
      buildProviderVerificationFingerprint(previous?.providerSettings?.[id]) ===
      buildProviderVerificationFingerprint(settings?.providerSettings?.[id])
    const sameCustom = (id: string) =>
      buildProviderVerificationFingerprint(customRow(previous, id)) ===
      buildProviderVerificationFingerprint(customRow(settings, id))
    setTestResults((results) => keepCurrent(results, sameProvider))
    setCustomTestResults((results) => keepCurrent(results, sameCustom))
    setCustomTestMessages((messages) => keepCurrent(messages, sameCustom))
  }, [settings])
  // Keep vault work scoped to the settings consumed by credential resolution.
  const hasSettings = Boolean(settings)
  const readinessSettings = useMemo(
    () =>
      hasSettings
        ? {
            providerSettings: settings?.providerSettings,
            customProviders: settings?.customProviders,
            defaultAccountIds: settings?.defaultAccountIds,
            defaultProvider: settings?.defaultProvider,
          }
        : null,
    [
      hasSettings,
      settings?.providerSettings,
      settings?.customProviders,
      settings?.defaultAccountIds,
      settings?.defaultProvider,
    ]
  )
  const defaultAccountIds = settings?.defaultAccountIds
  const definitionOf = useCallback(
    (id: string) =>
      subscriptionDefinitions.find(
        (entry) => entry.id === id || entry.plans?.some((plan) => plan.chatProviderId === id)
      ),
    [subscriptionDefinitions]
  )
  // The last answer of the vault, kept on screen while a new one is on its way.
  // It is dropped when the accounts change, and per provider when the
  // connection its credential was resolved for does.
  const [signedIn, setSignedIn] = useState<{
    accounts: AppSettings["defaultAccountIds"]
    identities: Record<string, { connection: string; identity: SubscriptionIdentity }>
  } | null>(null)
  useEffect(() => {
    let generation = 0
    let disposed = false
    const refresh = async () => {
      const current = ++generation
      const entries = readinessSettings
        ? await Promise.all(
            subscriptionApiIds.map(async (id) => {
              const cfg =
                readinessSettings.customProviders?.find((provider) => provider.id === id) ??
                readinessSettings.providerSettings?.[id]
              const definition = definitionOf(id)
              if (definition?.billingMode !== "subscription" && getActiveCredential(cfg))
                return null
              try {
                const credential = await resolveSubscriptionProviderCredential(
                  id,
                  readinessSettings as AppSettings
                )
                if (!credential) return null
                return [
                  id,
                  {
                    connection: connectionOf(definition),
                    identity: await subscriptionIdentity(credential),
                  },
                ] as const
              } catch {
                return null
              }
            })
          )
        : []
      if (!disposed && generation === current) {
        setSignedIn({
          accounts: readinessSettings?.defaultAccountIds,
          identities: Object.fromEntries(entries.filter((entry) => entry !== null)),
        })
      }
    }
    void refresh()
    const unsubscribe = subscribeSubscriptionChanged(() => {
      subscriptionRevision.current += 1
      setSignedIn(null)
      setTestResults({})
      setCustomTestResults({})
      setCustomTestMessages({})
      void refresh()
    })
    return () => {
      disposed = true
      unsubscribe()
    }
  }, [readinessSettings, subscriptionApiIds, definitionOf])
  const identities = signedIn?.accounts === defaultAccountIds ? signedIn?.identities : undefined
  /** A row as the readiness rules should see it: with the account it runs on, if any. */
  const readinessRow = useCallback(
    <T extends UserProviderSettings>(id: string, row: T): T => {
      const definition = definitionOf(id)
      const effective =
        definition?.billingMode === "subscription" || isUnavailablePluginProvider(id, settings)
          ? subscriptionOnlyConfig(row, definition)
          : row
      const answer = identities?.[id]
      return answer?.connection === connectionOf(definition) && !getActiveCredential(effective)
        ? { ...effective, ...answer.identity }
        : effective
    },
    [definitionOf, identities, settings]
  )
  const readinessProviderSettings = useMemo(() => {
    const customIds = new Set(settings?.customProviders?.map(({ id }) => id))
    const rows: Record<string, UserProviderSettings> = {}
    for (const id of new Set([
      ...Object.keys(providerSettings),
      ...Object.keys(identities ?? {}),
    ])) {
      if (customIds.has(id)) continue
      rows[id] = readinessRow(
        id,
        providerSettings[id] ?? {
          providerId: id,
          enabled: false,
          defaultModel: catalog[id]?.defaultModel,
        }
      )
    }
    return rows
  }, [catalog, identities, providerSettings, readinessRow, settings?.customProviders])
  const customProvidersList = useMemo(
    () => settings?.customProviders ?? [],
    [settings?.customProviders]
  )
  const defaultProvider = settings?.defaultProvider ?? ""
  const uiPreferences = useSettingsStore((s) => s.providerUIPreferences)

  const customProviders = useMemo<Record<string, CustomProviderSettings>>(() => {
    const out: Record<string, CustomProviderSettings> = {}
    for (const cp of customProvidersList) {
      out[cp.id] = cp
    }
    return out
  }, [customProvidersList])

  const readinessCustomProviders = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(customProviders).map(([id, custom]) => [id, readinessRow(id, custom)])
      ),
    [customProviders, readinessRow]
  )

  const selectedProviderId = uiPreferences.selectedProviderId ?? null
  const [testingProviders, setTestingProviders] = useState<Record<string, boolean>>({})
  const [testingCustomProviders, setTestingCustomProviders] = useState<Record<string, boolean>>({})

  // ---------------------------------------------------------------------------
  // Filtered lists for the sidebar — basic name/category sort, no
  // deferred-infra-driven filters (capability tags etc.).
  // ---------------------------------------------------------------------------
  const filteredProviders = useMemo(() => {
    const entries = Object.entries(catalog) as Array<[string, (typeof PROVIDERS)[string]]>
    return entries.sort((a, b) => a[1].name.localeCompare(b[1].name))
  }, [catalog])

  const visibleCustomProviderIds = useMemo(
    () => customProvidersList.map((cp) => cp.id),
    [customProvidersList]
  )

  // ---------------------------------------------------------------------------
  // Mutations
  // ---------------------------------------------------------------------------
  const updateProviderSettings = useCallback(
    async (id: string, patch: RowPatch<UserProviderSettings>) => {
      await setProviderConfig(id, patch)
    },
    [setProviderConfig]
  )

  const setSelectedProviderId = useCallback(
    async (id: string | null) => {
      await setProviderUIPreferences({ selectedProviderId: id ?? undefined })
    },
    [setProviderUIPreferences]
  )

  const removeCustomProvider = useCallback(
    async (id: string) => {
      await removeCustomProviderStore(id)
    },
    [removeCustomProviderStore]
  )

  const setDefaultProvider = useCallback(
    async (id: string) => {
      await setStoreDefaultProvider(id)
    },
    [setStoreDefaultProvider]
  )

  // ---------------------------------------------------------------------------
  // Connection tests — delegate to the api-test helpers and persist the
  // verification lifecycle to the provider's row so the sidebar status survives
  // reloads and isn't stuck on a vague "warning" badge every time.
  //
  // A test reads the row from the store when it starts, not from the render that
  // started it: a batch runs one provider after another, and a field is saved by
  // the click that starts the test. What it learned is written in one patch, and
  // only while the row still has the configuration that was tested.
  // ---------------------------------------------------------------------------
  const startTest = useCallback(
    async <T extends UserProviderSettings>(
      readRow: (settings: AppSettings | null) => T | undefined,
      standIn?: T
    ) => {
      const store = useSettingsStore.getState
      await store().providerEditsSettled()
      const settings = store().settings
      const stored = readRow(settings)
      const cfg = stored ?? standIn
      if (!cfg) return null
      const revision = subscriptionRevision.current
      const scope = getRuntimeTargetScopeKey()
      const tested = buildProviderVerificationFingerprint(cfg)
      const describes = (row: T | undefined) =>
        getRuntimeTargetScopeKey() === scope &&
        subscriptionRevision.current === revision &&
        buildProviderVerificationFingerprint(row ?? (stored ? undefined : cfg)) === tested
      return {
        settings,
        cfg,
        isCurrent: () => describes(readRow(store().settings)),
        /** `patch` for the row that was tested, nothing for any other. */
        forTestedRow: (patch: Partial<T>) => (row: T | undefined) =>
          describes(row) ? patch : null,
      }
    },
    []
  )

  const testProvider = useCallback(
    async (id: string) => {
      setTestingProviders((s) => ({ ...s, [id]: true }))
      try {
        const test = await startTest<UserProviderSettings>(
          (settings) => settings?.providerSettings?.[id],
          subscriptionApiIds.includes(id)
            ? { providerId: id, enabled: false, defaultModel: catalog[id]?.defaultModel }
            : undefined
        )
        if (!test) return null
        const { cfg, isCurrent } = test
        let result: ApiTestResult
        let patch: Partial<UserProviderSettings>
        let credential: UsedCredential | undefined
        try {
          const connectionConfigs = await prepareConnectionConfigs(
            id,
            cfg,
            test.settings,
            subscriptionApiIds.includes(id)
          )
          if (!connectionConfigs || !isCurrent()) return null
          const { effectiveCfg, verificationCfg } = connectionConfigs
          credential = connectionConfigs.credential
          const apiKey = getActiveCredential(effectiveCfg)
          const definition = subscriptionDefinitions.find((entry) => entry.id === id)
          let discoveredModels: ProviderModelDiscoveryEntry[] | undefined
          if (id !== "bedrock" && shouldUseHostLlmClient()) {
            result = await testHostProviderConnection(id, {
              ...effectiveCfg,
              apiKey,
              protocol: definition?.protocol,
              defaultModel: effectiveCfg.defaultModel ?? definition?.models?.[0],
            })
          } else if (id === "bedrock") {
            const bedrockResult = await testAndDiscoverBedrock(cfg)
            discoveredModels = bedrockResult.models
            result = bedrockResult.test
          } else {
            result =
              definition?.source === "plugin"
                ? await testCustomProviderConnectionByProtocol(
                    effectiveCfg.baseURL ?? definition.baseUrl ?? "",
                    apiKey,
                    definition.protocol ?? "openai",
                    effectiveCfg.defaultModel ?? definition.models?.[0],
                    effectiveCfg.customHeaders,
                    id
                  )
                : await testProviderConnection(
                    id,
                    apiKey,
                    effectiveCfg.baseURL,
                    effectiveCfg.customHeaders,
                    { protocol: effectiveCfg.apiProtocol, model: effectiveCfg.defaultModel }
                  )
            const providerName = id as ProviderName
            if (result.success && isLocalProviderName(providerName)) {
              // Same credentials and headers the probe just authenticated with.
              discoveredModels = await discoverLocalProviderModels(
                providerName,
                effectiveCfg.baseURL,
                { apiKey: apiKey || undefined, customHeaders: effectiveCfg.customHeaders }
              )
            }
          }
          patch = {
            ...(discoveredModels
              ? { discoveredModels, discoveredModelsLastFetched: Date.now() }
              : {}),
            ...verificationOf(result, verificationCfg),
          }
        } catch (error) {
          result = failedTest(error)
          patch = verificationOf(result, cfg)
        }
        await setProviderConfig(id, test.forTestedRow(patch))
        if (!isCurrent()) return null
        await keepVerdict(id, credential, result)
        setTestResults((s) => ({ ...s, [id]: result }))
        return result
      } finally {
        setTestingProviders((s) => ({ ...s, [id]: false }))
      }
    },
    [startTest, setProviderConfig, subscriptionApiIds, subscriptionDefinitions, catalog]
  )

  const testCustomProvider = useCallback(
    async (id: string) => {
      setTestingCustomProviders((s) => ({ ...s, [id]: true }))
      try {
        const test = await startTest<CustomProviderSettings>((settings) =>
          settings?.customProviders?.find((provider) => provider.id === id)
        )
        if (!test) return null
        const { cfg, isCurrent } = test
        let result: ApiTestResult
        let patch: Partial<CustomProviderSettings>
        let credential: UsedCredential | undefined
        try {
          const connectionConfigs = await prepareConnectionConfigs(
            id,
            cfg,
            test.settings,
            Boolean(cfg.subscription)
          )
          if (!connectionConfigs || !isCurrent()) return null
          const { effectiveCfg, verificationCfg } = connectionConfigs
          credential = connectionConfigs.credential
          const apiKey = getActiveCredential(effectiveCfg)
          const protocol = effectiveCfg.apiProtocol ?? "openai"
          result = shouldUseHostLlmClient()
            ? await testHostProviderConnection(id, { ...effectiveCfg, apiKey, protocol })
            : await testCustomProviderConnectionByProtocol(
                effectiveCfg.baseURL,
                apiKey,
                protocol,
                effectiveCfg.defaultModel,
                effectiveCfg.customHeaders,
                id
              )
          patch = verificationOf(result, verificationCfg)
        } catch (error) {
          result = failedTest(error)
          patch = verificationOf(result, cfg)
        }
        await updateCustomProvider(id, test.forTestedRow(patch))
        if (!isCurrent()) return null
        await keepVerdict(id, credential, result)
        setCustomTestResults((s) => ({ ...s, [id]: result.success ? "success" : "error" }))
        setCustomTestMessages((s) => ({ ...s, [id]: result.message ?? null }))
        return result
      } finally {
        setTestingCustomProviders((s) => ({ ...s, [id]: false }))
      }
    },
    [startTest, updateCustomProvider]
  )

  // Referentially stable while nothing changed. Consumers memoise callbacks on
  // the whole result (`useCallback(..., [s])`), and a fresh literal on every
  // render made every one of them a new function each time.
  return useMemo<UseProviderSettingsResult>(
    () => ({
      providerSettings,
      readinessProviderSettings,
      readinessCustomProviders,
      customProviders,
      defaultProvider,
      uiPreferences,
      testResults,
      customTestResults,
      customTestMessages,
      testingProviders,
      testingCustomProviders,
      selectedProviderId,
      setSelectedProviderId,
      updateProviderSettings,
      updateCustomProvider,
      removeCustomProvider,
      setDefaultProvider,
      testProvider,
      testCustomProvider,
      filteredProviders,
      visibleCustomProviderIds,
    }),
    [
      providerSettings,
      readinessProviderSettings,
      readinessCustomProviders,
      customProviders,
      defaultProvider,
      uiPreferences,
      testResults,
      customTestResults,
      customTestMessages,
      testingProviders,
      testingCustomProviders,
      selectedProviderId,
      setSelectedProviderId,
      updateProviderSettings,
      updateCustomProvider,
      removeCustomProvider,
      setDefaultProvider,
      testProvider,
      testCustomProvider,
      filteredProviders,
      visibleCustomProviderIds,
    ]
  )
}

/** Re-export the model-metadata type for components that import it from here. */
export type { CustomModelMetadata }
