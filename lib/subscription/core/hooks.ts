"use client"

// Provider-agnostic React hooks for the ADR-0025 unified subscription module.
//
// Hooks:
//   * useAccounts(provider)         — live list of accounts + active pointer
//   * useEffectiveSubscriptionAccount(route) — the account a route's send uses
//   * useActiveAccount(provider)    — the active account's ActiveSnapshot
//   * useProviderPresets(provider)  — the preset library + default pointer
//
// All hooks degrade to no-ops outside Tauri (return empty arrays / null).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { getActiveCredential } from "@cognia/provider-core/providers/completeness"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { useAccountStore } from "@/stores/account/account-store"
import {
  listSubscriptionProviders,
  subscribeSubscriptionProviders,
  type SubscriptionProviderDefinition,
} from "./provider-registry"

import { isTauri } from "@/lib/tauri"
import { setSecretStoreReadiness } from "@/lib/credentials/secret-store-readiness"
import { subscribeSubscriptionChanged } from "./subscription-events"

import {
  deleteProviderPreset,
  getActiveAccount,
  getProviderPreset,
  listAccounts,
  listSubscriptionProviderIds,
  listPresets,
  renameAccount,
  saveProviderPreset,
  setDefaultPreset,
} from "./transport"
import { activateProviderAccount, deleteProviderAccount } from "./account-lifecycle"
import type {
  AccountSummary,
  ActiveSnapshot,
  ProviderId,
  ProviderPreset,
} from "@cognia/plugin-contract/types/subscription/index"

// ---------------------------------------------------------------------------
// useSubscriptionWriteOwner(open)
// ---------------------------------------------------------------------------

/**
 * The local account an add-account or re-login dialog writes for: the one
 * unlocked when the dialog opened, fixed until it closes. Pass it to the
 * vault writes as `{ owner }` (`SubscriptionWriteOptions`) so a credential
 * that arrives after an account switch is refused instead of saved into the
 * account unlocked by then.
 */
export function useSubscriptionWriteOwner(open: boolean): string | null {
  const unlocked = useAccountStore((state) => state.unlockedAccountId)
  const [owner, setOwner] = useState<string | null>(() => (open ? unlocked : null))
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    setOwner(open ? unlocked : null)
  }
  return owner
}

// ---------------------------------------------------------------------------
// useAccounts(provider)
// ---------------------------------------------------------------------------

export function useSubscriptionProviders(): SubscriptionProviderDefinition[] {
  const customs = useSettingsStore((state) => state.settings?.customProviders)
  const [revision, setRevision] = useState(0)
  useEffect(() => subscribeSubscriptionProviders(() => setRevision((value) => value + 1)), [])
  // The mutable registry changes independently of the settings snapshot.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => listSubscriptionProviders(customs), [customs, revision])
}

/** One subscription listener regardless of the number of registered suppliers. */
export function useSubscriptionAccounts() {
  const registered = useSubscriptionProviders()
  const localAccountId = useAccountStore((state) => state.unlockedAccountId)
  const [storedProviders, setProviders] = useState(registered)
  const [loadedScope, setLoadedScope] = useState<string | null | undefined>(undefined)
  const scope = useRef(localAccountId)
  useLayoutEffect(() => {
    scope.current = localAccountId
  }, [localAccountId])
  const sameScope = loadedScope === localAccountId
  const providers = sameScope ? storedProviders : registered
  const [rows, setRows] = useState<
    Record<string, Pick<UseAccountsResult, "accounts" | "activeAccountId" | "error">>
  >({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<
    Record<string, { action: UseAccountsResult["pendingAction"]; accountId: string }>
  >({})
  const generation = useRef(0)
  const reload = useCallback(
    async ({ allowInteraction = false } = {}) => {
      const current = ++generation.current
      if (!isTauri() || !localAccountId) {
        setProviders(registered)
        setRows({})
        setLoadedScope(localAccountId)
        setLoading(false)
        setError(null)
        return
      }
      setLoading(true)
      setError(null)
      try {
        // Only an explicit retry may display a keychain authorization prompt.
        const inventory =
          allowInteraction === true
            ? await listSubscriptionProviderIds(true)
            : await listSubscriptionProviderIds()
        // The interactive path re-ran the native secret-store initialization
        // before listing; reaching here means the store is open. Publishing it
        // re-runs every consumer deferred while it was locked.
        if (allowInteraction === true) setSecretStoreReadiness("ready")
        const definitions = [...registered]
        for (const id of inventory) {
          if (!definitions.some((definition) => definition.id === id)) {
            definitions.push({
              id,
              name: id,
              authMode: "api-key",
              source: "unavailable",
              available: false,
            })
          }
        }
        const entries = await Promise.all(
          definitions.map(async (definition) => {
            try {
              const [accounts, active] = await Promise.all([
                listAccounts(definition.id),
                getActiveAccount(definition.id),
              ])
              return [
                definition.id,
                { accounts, activeAccountId: active.activeAccountId ?? null, error: null },
              ] as const
            } catch (cause) {
              return [
                definition.id,
                { accounts: [], activeAccountId: null, error: errorMessage(cause) },
              ] as const
            }
          })
        )
        if (current !== generation.current) return
        setProviders(definitions)
        setLoadedScope(localAccountId)
        setRows(Object.fromEntries(entries))
      } catch (cause) {
        if (current === generation.current) {
          setRows({})
          setProviders(registered)
          setLoadedScope(localAccountId)
          setError(errorMessage(cause))
        }
      } finally {
        if (current === generation.current) setLoading(false)
      }
    },
    [registered, localAccountId]
  )
  useEffect(() => {
    setPending({})
    void reload()
    const unsubscribe = subscribeSubscriptionChanged(() => {
      void reload()
    })
    return () => {
      generation.current += 1
      unsubscribe()
    }
  }, [reload])
  const byProvider = useMemo(
    () =>
      Object.fromEntries(
        providers.map((provider) => {
          const run = async (
            action: NonNullable<UseAccountsResult["pendingAction"]>,
            providerAccountId: string,
            operation: () => Promise<unknown>
          ) => {
            if (scope.current !== localAccountId || !localAccountId)
              throw new Error("Local account changed")
            setPending((value) => ({
              ...value,
              [provider.id]: { action, accountId: providerAccountId },
            }))
            try {
              await operation()
              // Mutating transport calls publish subscriptionChanged; that listener
              // owns the refresh so one action does not read every vault twice.
            } catch (cause) {
              if (scope.current !== localAccountId) throw cause
              setRows((value) => ({
                ...value,
                [provider.id]: {
                  accounts: value[provider.id]?.accounts ?? [],
                  activeAccountId: value[provider.id]?.activeAccountId ?? null,
                  error: errorMessage(cause),
                },
              }))
              throw cause
            } finally {
              if (scope.current === localAccountId)
                setPending((value) => {
                  const next = { ...value }
                  delete next[provider.id]
                  return next
                })
            }
          }
          const result: UseAccountsResult = {
            accounts: sameScope ? (rows[provider.id]?.accounts ?? []) : [],
            activeAccountId: sameScope ? (rows[provider.id]?.activeAccountId ?? null) : null,
            error: sameScope ? (rows[provider.id]?.error ?? null) : null,
            loading,
            pendingAction: pending[provider.id]?.action ?? null,
            pendingAccountId: pending[provider.id]?.accountId ?? null,
            reload,
            setActive: (id) =>
              run("activate", id ?? "", () => activateProviderAccount(provider.id, id)),
            rename: (id, label) => run("rename", id, () => renameAccount(provider.id, id, label)),
            remove: (id, replacementAccountId = null, signOutRemotely = false) =>
              run("delete", id, () =>
                deleteProviderAccount({
                  provider: provider.id,
                  accountId: id,
                  replacementAccountId,
                  signOutRemotely,
                })
              ),
          }
          return [provider.id, result]
        })
      ),
    [providers, rows, pending, loading, reload, sameScope, localAccountId]
  )
  return {
    providers,
    byProvider,
    loading: !sameScope || loading,
    error: sameScope ? error : null,
    reload,
  }
}

export interface UseAccountsResult {
  /** List of summaries (no secrets). Empty until the first load resolves. */
  accounts: AccountSummary[]
  /** Currently active account id, or `null` when nothing is active. */
  activeAccountId: string | null
  loading: boolean
  error: string | null
  pendingAction: "activate" | "rename" | "delete" | null
  pendingAccountId: string | null
  /** Re-read the vault from the keyring. */
  reload: () => Promise<void>
  /** Set or clear the active account; triggers sidecar restart for Anthropic. */
  setActive: (providerAccountId: string | null) => Promise<void>
  /** Rename an account; `null` clears the label. */
  rename: (providerAccountId: string, label: string | null) => Promise<void>
  /** Delete an account; if active, clears the active pointer. */
  remove: (
    providerAccountId: string,
    replacementAccountId?: string | null,
    signOutRemotely?: boolean
  ) => Promise<void>
}

export interface UseAccountsOptions {
  /** Skip keyring IPC and change subscriptions while false (defaults to true). */
  enabled?: boolean
}

interface AccountsLoadState {
  provider: ProviderId | null
  accounts: AccountSummary[]
  activeAccountId: string | null
  error: string | null
  loaded: boolean
}

const EMPTY_ACCOUNTS_STATE: AccountsLoadState = {
  provider: null,
  accounts: [],
  activeAccountId: null,
  error: null,
  loaded: false,
}

export function useAccounts(provider: ProviderId, options?: UseAccountsOptions): UseAccountsResult {
  const enabled = options?.enabled ?? true
  const [state, setState] = useState<AccountsLoadState>(EMPTY_ACCOUNTS_STATE)
  const [reloadingToken, setReloadingToken] = useState<{
    provider: ProviderId
    seq: number
  } | null>(null)
  const [pendingAction, setPendingAction] = useState<UseAccountsResult["pendingAction"]>(null)
  const [pendingAccountId, setPendingAccountId] = useState<string | null>(null)
  const activeScopeRef = useRef({ provider, enabled })
  const requestSeqRef = useRef(0)
  useLayoutEffect(() => {
    activeScopeRef.current = { provider, enabled }
  }, [provider, enabled])

  const matches = enabled && state.provider === provider
  const accounts = matches ? state.accounts : NO_ACCOUNTS
  const activeAccountId = matches ? state.activeAccountId : null
  const error = matches ? state.error : null
  const reloading = reloadingToken?.provider === provider
  const loading = enabled && (reloading || !matches || !state.loaded)

  const reload = useCallback(async () => {
    if (!enabled) return
    const seq = ++requestSeqRef.current
    if (!isTauri()) {
      setState({
        provider,
        accounts: NO_ACCOUNTS,
        activeAccountId: null,
        error: null,
        loaded: true,
      })
      return
    }
    setReloadingToken({ provider, seq })
    try {
      const [list, snapshot] = await Promise.all([
        listAccounts(provider),
        getActiveAccount(provider),
      ])
      if (
        requestSeqRef.current === seq &&
        activeScopeRef.current.provider === provider &&
        activeScopeRef.current.enabled
      ) {
        setState({
          provider,
          accounts: list,
          activeAccountId: snapshot.activeAccountId ?? null,
          error: null,
          loaded: true,
        })
      }
    } catch (loadError) {
      if (
        requestSeqRef.current === seq &&
        activeScopeRef.current.provider === provider &&
        activeScopeRef.current.enabled
      ) {
        setState((prev) => ({
          provider,
          accounts: prev.provider === provider ? prev.accounts : NO_ACCOUNTS,
          activeAccountId: prev.provider === provider ? prev.activeAccountId : null,
          error: errorMessage(loadError),
          loaded: true,
        }))
      }
      throw loadError
    } finally {
      setReloadingToken((prev) => (prev?.seq === seq ? null : prev))
    }
  }, [provider, enabled])

  useEffect(() => {
    const seq = ++requestSeqRef.current
    if (!enabled) return
    void (async () => {
      if (!isTauri()) {
        if (requestSeqRef.current === seq) {
          setState({
            provider,
            accounts: NO_ACCOUNTS,
            activeAccountId: null,
            error: null,
            loaded: true,
          })
        }
        return
      }
      try {
        const [list, snapshot] = await Promise.all([
          listAccounts(provider),
          getActiveAccount(provider),
        ])
        if (requestSeqRef.current === seq) {
          setState({
            provider,
            accounts: list,
            activeAccountId: snapshot.activeAccountId ?? null,
            error: null,
            loaded: true,
          })
        }
      } catch (loadError) {
        if (requestSeqRef.current === seq) {
          setState({
            provider,
            accounts: NO_ACCOUNTS,
            activeAccountId: null,
            error: errorMessage(loadError),
            loaded: true,
          })
        }
      }
    })()
    return () => {
      if (requestSeqRef.current === seq) requestSeqRef.current += 1
    }
  }, [provider, enabled])

  useEffect(() => {
    if (!enabled) return
    return subscribeSubscriptionChanged(() => {
      void reload().catch(() => undefined)
    })
  }, [enabled, reload])

  const runAction = useCallback(
    async <T>(
      action: NonNullable<UseAccountsResult["pendingAction"]>,
      providerAccountId: string,
      operation: () => Promise<T>
    ): Promise<T> => {
      setPendingAction(action)
      setPendingAccountId(providerAccountId)
      setState((prev) => (prev.provider === provider ? { ...prev, error: null } : prev))
      try {
        return await operation()
      } catch (actionError) {
        setState((prev) =>
          prev.provider === provider ? { ...prev, error: errorMessage(actionError) } : prev
        )
        throw actionError
      } finally {
        setPendingAction(null)
        setPendingAccountId(null)
      }
    },
    [provider]
  )

  const setActive = useCallback(
    async (providerAccountId: string | null) => {
      await runAction("activate", providerAccountId ?? "", async () => {
        await activateProviderAccount(provider, providerAccountId)
        setState((prev) =>
          prev.provider === provider ? { ...prev, activeAccountId: providerAccountId } : prev
        )
      })
    },
    [provider, runAction]
  )

  const rename = useCallback(
    async (providerAccountId: string, label: string | null) => {
      await runAction("rename", providerAccountId, async () => {
        await renameAccount(provider, providerAccountId, label)
        setState((prev) =>
          prev.provider === provider
            ? {
                ...prev,
                accounts: prev.accounts.map((a) =>
                  a.id === providerAccountId ? { ...a, label: label ?? undefined } : a
                ),
              }
            : prev
        )
      })
    },
    [provider, runAction]
  )

  const remove = useCallback(
    async (
      providerAccountId: string,
      replacementAccountId: string | null = null,
      signOutRemotely = false
    ) => {
      await runAction("delete", providerAccountId, async () => {
        await deleteProviderAccount({
          provider,
          accountId: providerAccountId,
          replacementAccountId,
          signOutRemotely,
        })
        setState((prev) =>
          prev.provider === provider
            ? {
                ...prev,
                accounts: prev.accounts.filter((a) => a.id !== providerAccountId),
                activeAccountId:
                  prev.activeAccountId === providerAccountId
                    ? replacementAccountId
                    : prev.activeAccountId,
              }
            : prev
        )
      })
    },
    [provider, runAction]
  )

  return {
    accounts,
    activeAccountId,
    loading,
    error,
    pendingAction,
    pendingAccountId,
    reload,
    setActive,
    rename,
    remove,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// useEffectiveSubscriptionAccount(route)
// ---------------------------------------------------------------------------

export interface EffectiveSubscriptionAccountInput {
  /** The route's provider: a chat provider id, or a subscription provider's. */
  providerId: string
  /** The conversation's own account pin. */
  sessionAccountId?: string | null
  /** The character's account pin. */
  characterAccountIdOverride?: string | null
  /** Skip keyring IPC and change subscriptions while false (defaults to true). */
  enabled?: boolean
}

export interface EffectiveSubscriptionAccount {
  /** The subscription provider entry that serves the route, if any. */
  definition: SubscriptionProviderDefinition | undefined
  /** Its id: whose accounts serve this route. `null` when no subscription does. */
  subscriptionProvider: ProviderId | null
  /** That provider's accounts (empty without one, or outside Tauri). */
  accounts: AccountSummary[]
  /** The account without the conversation's pin: character, app default, then active. */
  inheritedAccountId: string | undefined
  /**
   * With no account pinned, a key saved with the provider serves the route
   * instead of a subscription account. Never for an OAuth-only provider, and
   * not past a character's pin.
   */
  inheritsManualKey: boolean
  /** The route runs on the provider's key: nothing pins an account and a key is saved. */
  usesManualKey: boolean
  /**
   * The account a send on this route uses: the conversation's pin, else the
   * inherited account. Undefined on a key, or with no account at all.
   */
  effectiveAccountId: string | undefined
}

/** The subscription provider entry that serves a chat provider id, if any. */
export function findSubscriptionDefinition(
  providers: readonly SubscriptionProviderDefinition[],
  providerId: string
): SubscriptionProviderDefinition | undefined {
  return providers.find(
    (entry) =>
      entry.id === providerId || entry.plans?.some((plan) => plan.chatProviderId === providerId)
  )
}

export interface ResolveEffectiveSubscriptionAccountInput extends EffectiveSubscriptionAccountInput {
  definition: SubscriptionProviderDefinition | undefined
  /** The subscription provider's accounts and active pointer. */
  accounts: readonly AccountSummary[]
  activeAccountId: string | null
  defaultAccountIds: Partial<Record<string, string>> | undefined
  /** The route provider's saved settings, for its key. */
  providerSettings: Parameters<typeof getActiveCredential>[0]
}

/**
 * The subscription account a route's send uses (ADR-0028 precedence): the
 * conversation's pin, then the character's, then the app default for the
 * provider, then the provider's active account, unless a key saved with the
 * provider serves the route. Pure; `useEffectiveSubscriptionAccount` feeds it.
 */
export function resolveEffectiveSubscriptionAccount({
  sessionAccountId,
  characterAccountIdOverride,
  definition,
  accounts,
  activeAccountId,
  defaultAccountIds,
  providerSettings,
}: ResolveEffectiveSubscriptionAccountInput): EffectiveSubscriptionAccount {
  const subscriptionProvider = definition?.id ?? null
  const inheritedAccountId = subscriptionProvider
    ? (characterAccountIdOverride ??
      defaultAccountIds?.[subscriptionProvider] ??
      activeAccountId ??
      undefined)
    : undefined
  const inheritsManualKey =
    definition?.authMode !== "anthropic-oauth" &&
    !characterAccountIdOverride &&
    Boolean(getActiveCredential(providerSettings))
  const usesManualKey = !sessionAccountId && inheritsManualKey
  const effectiveAccountId =
    subscriptionProvider && !usesManualKey
      ? (sessionAccountId ?? inheritedAccountId ?? undefined)
      : undefined
  return {
    definition,
    subscriptionProvider,
    accounts: subscriptionProvider ? [...accounts] : NO_ACCOUNTS,
    inheritedAccountId,
    inheritsManualKey,
    usesManualKey,
    effectiveAccountId,
  }
}

/**
 * The account a route's send uses, live: the account switcher shows it and the
 * welcome's quota notice reads its quota (ADR-0270 amendment A1), so both name
 * the same account. See `resolveEffectiveSubscriptionAccount`.
 */
export function useEffectiveSubscriptionAccount({
  providerId,
  sessionAccountId,
  characterAccountIdOverride,
  enabled = true,
}: EffectiveSubscriptionAccountInput): EffectiveSubscriptionAccount {
  const defaultAccountIds = useSettingsStore((state) => state.settings?.defaultAccountIds)
  const providerSettings = useSettingsStore(
    (state) => state.settings?.providerSettings?.[providerId]
  )
  const definition = findSubscriptionDefinition(useSubscriptionProviders(), providerId)
  // A hook cannot be skipped; when disabled or without a subscription
  // provider, `enabled: false` suppresses keyring IPC and event subscriptions.
  const live = useAccounts(definition?.id ?? "anthropic", {
    enabled: enabled && definition !== undefined,
  })
  return useMemo(
    () =>
      resolveEffectiveSubscriptionAccount({
        providerId,
        sessionAccountId,
        characterAccountIdOverride,
        definition,
        accounts: live.accounts,
        activeAccountId: live.activeAccountId,
        defaultAccountIds,
        providerSettings,
      }),
    [
      providerId,
      sessionAccountId,
      characterAccountIdOverride,
      definition,
      live.accounts,
      live.activeAccountId,
      defaultAccountIds,
      providerSettings,
    ]
  )
}

const NO_ACCOUNTS: AccountSummary[] = []

// ---------------------------------------------------------------------------
// useActiveAccount(provider)
// ---------------------------------------------------------------------------

export interface UseActiveAccountResult {
  snapshot: ActiveSnapshot
  loading: boolean
  reload: () => Promise<void>
}

export function useActiveAccount(provider: ProviderId): UseActiveAccountResult {
  const [snapshot, setSnapshot] = useState<ActiveSnapshot>({ env: [] })
  const [loading, setLoading] = useState(true)

  const reload = useCallback(async () => {
    if (!isTauri()) {
      setSnapshot({ env: [] })
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      setSnapshot(await getActiveAccount(provider))
    } finally {
      setLoading(false)
    }
  }, [provider])

  useEffect(() => {
    let alive = true
    void (async () => {
      if (!isTauri()) {
        if (alive) {
          setSnapshot({ env: [] })
          setLoading(false)
        }
        return
      }
      try {
        const got = await getActiveAccount(provider)
        if (alive) setSnapshot(got)
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [provider])

  return { snapshot, loading, reload }
}

// ---------------------------------------------------------------------------
// useProviderPresets(provider) — the v3 preset library
// ---------------------------------------------------------------------------

export interface UseProviderPresetsResult {
  /** Every preset in the provider's vault. Empty until the first load resolves. */
  presets: ProviderPreset[]
  /** Provider-level default preset id, or `null` when none is marked default. */
  defaultPresetId: string | null
  loading: boolean
  /** Re-read the library from the keyring. */
  reload: () => Promise<void>
  /** Upsert a preset by id, then refresh the list. */
  save: (preset: ProviderPreset) => Promise<void>
  /** Remove a preset by id (also clears default + bindings server-side). */
  remove: (presetId: string) => Promise<void>
  /** Set or clear the provider-level default preset id. */
  setDefault: (presetId: string | null) => Promise<void>
}

export function useProviderPresets(provider: ProviderId): UseProviderPresetsResult {
  const [presets, setPresets] = useState<ProviderPreset[]>([])
  const [defaultPresetId, setDefaultPresetId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const reload = useCallback(async () => {
    if (!isTauri()) {
      setPresets([])
      setDefaultPresetId(null)
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const [list, resolved] = await Promise.all([
        listPresets(provider),
        getProviderPreset(provider),
      ])
      setPresets(list)
      setDefaultPresetId(resolved?.id ?? null)
    } finally {
      setLoading(false)
    }
  }, [provider])

  useEffect(() => {
    let alive = true
    void (async () => {
      if (!isTauri()) {
        if (alive) {
          setPresets([])
          setDefaultPresetId(null)
          setLoading(false)
        }
        return
      }
      try {
        const [list, resolved] = await Promise.all([
          listPresets(provider),
          getProviderPreset(provider),
        ])
        if (alive) {
          setPresets(list)
          setDefaultPresetId(resolved?.id ?? null)
        }
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [provider])

  const save = useCallback(
    async (preset: ProviderPreset) => {
      await saveProviderPreset(provider, preset)
      setPresets((prev) => {
        const idx = prev.findIndex((p) => p.id === preset.id)
        if (idx < 0) return [...prev, preset]
        const next = prev.slice()
        next[idx] = preset
        return next
      })
    },
    [provider]
  )

  const remove = useCallback(
    async (presetId: string) => {
      await deleteProviderPreset(provider, presetId)
      setPresets((prev) => prev.filter((p) => p.id !== presetId))
      setDefaultPresetId((prev) => (prev === presetId ? null : prev))
    },
    [provider]
  )

  const setDefault = useCallback(
    async (presetId: string | null) => {
      await setDefaultPreset(provider, presetId)
      setDefaultPresetId(presetId)
    },
    [provider]
  )

  return { presets, defaultPresetId, loading, reload, save, remove, setDefault }
}
