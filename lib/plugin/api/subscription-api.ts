/**
 * Plugin Subscription API — **read-only** access to the unified
 * subscription state (plan summaries + Anthropic usage metrics) for
 * usage-dashboard / cost-guard / quota plugins.
 *
 * SAFETY: this surface never exposes credentials. Specifically:
 *  - `getActiveAccountId` / `getActiveAccountSummary` return only the
 *    credential-free `AccountSummary` (id/label/plan/email/timestamps);
 *    the active snapshot's `env` array (which carries the resolved OAuth
 *    bearer for spawn) is dropped at the boundary.
 *  - usage snapshots have their `rawHeaders` (which can contain sensitive
 *    rate-limit / auth headers) and the internal Dexie `localId` stripped.
 *
 * There is no write surface — accounts/credentials are managed only through
 * the Settings UI. Gated by `subscription:read`.
 */

import { listSubscriptionProviders } from "@/lib/subscription/core/provider-registry"
import { useAccountStore } from "@/stores/account/account-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { listAccounts, getActiveAccount } from "@/lib/subscription/core/transport"
import { getDb } from "@/lib/db/schema"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import type {
  ProviderLimitsRow,
  SubscriptionUsageRow,
  UsageSnapshot,
} from "@cognia/plugin-contract/types/subscription/index"
import type {
  PluginProviderLimits,
  PluginSubscriptionAPI,
  PluginUsageSnapshot,
} from "@cognia/plugin-contract/lib/plugin/api/subscription-api"
export type {
  PluginProviderLimits,
  PluginSubscriptionAPI,
  PluginUsageSnapshot,
} from "@cognia/plugin-contract/lib/plugin/api/subscription-api"

/** Drop the sensitive `rawHeaders` + internal `localId` and deep-clone so plugins cannot mutate Dexie rows. */
function sanitizeUsage(row: SubscriptionUsageRow | UsageSnapshot): PluginUsageSnapshot {
  const { rawHeaders: _rawHeaders, ...rest } = row as SubscriptionUsageRow
  delete (rest as { localId?: number }).localId
  return structuredClone(rest)
}

/** Drop the internal Dexie `localId` and deep-clone so plugins cannot mutate Dexie rows in place. */
function sanitizeLimits(row: ProviderLimitsRow): PluginProviderLimits {
  const { localId: _localId, ...rest } = row
  return structuredClone(rest)
}

function subscribeScopedTable<TRow>(
  selectTable: (db: ReturnType<typeof getDb>) => {
    hook: (event: "creating", fn?: (pk: unknown, row: TRow) => void) => unknown
  },
  onRow: (row: TRow) => void
): () => void {
  let disposed = false
  let boundAccountId: string | null = useAccountStore.getState().unlockedAccountId
  let attachedDb: ReturnType<typeof getDb> | null = null
  let unsubAccountStore: (() => void) | null = null

  const onCreate = (_pk: unknown, row: TRow) => {
    if (
      disposed ||
      useAccountStore.getState().unlockedAccountId !== boundAccountId ||
      getDb() !== attachedDb
    ) {
      return
    }
    try {
      onRow(row)
    } catch {
      // A throwing plugin handler must not break the Dexie write.
    }
  }

  const attach = (localAccountId: string | null) => {
    if (disposed || attachedDb) return
    boundAccountId = localAccountId
    attachedDb = getDb()
    selectTable(attachedDb).hook("creating", onCreate)
  }

  if (boundAccountId !== null || typeof useAccountStore.subscribe !== "function") {
    attach(boundAccountId)
  } else {
    // Registered at startup before an account unlocked: defer hook attachment
    // until the first local account unlocks, then pin strictly to that account.
    unsubAccountStore = useAccountStore.subscribe((state) => {
      if (state.unlockedAccountId !== null) {
        unsubAccountStore?.()
        unsubAccountStore = null
        attach(state.unlockedAccountId)
      }
    })
  }

  return () => {
    disposed = true
    unsubAccountStore?.()
    unsubAccountStore = null
    if (attachedDb) {
      const hook = selectTable(attachedDb).hook("creating") as {
        unsubscribe?: (fn: (pk: unknown, row: TRow) => void) => void
      }
      hook?.unsubscribe?.(onCreate)
      attachedDb = null
    }
  }
}

/**
 * Create the read-only Subscription API for a plugin. Every method is
 * gated by `subscription:read`.
 */
export function createSubscriptionAPI(pluginId: string): PluginSubscriptionAPI {
  const api: PluginSubscriptionAPI = {
    providers: () =>
      listSubscriptionProviders(useSettingsStore.getState().settings?.customProviders).map(
        (provider) => provider.id
      ),
    listAccounts: (provider) => listAccounts(provider),
    getActiveAccountId: async (provider) => {
      // Strip the snapshot's `env` (OAuth bearer) — only the id leaves.
      const snapshot = await getActiveAccount(provider)
      return snapshot.activeAccountId ?? null
    },
    getActiveAccountSummary: async (provider) => {
      const snapshot = await getActiveAccount(provider)
      if (!snapshot.activeAccountId) return null
      const accounts = await listAccounts(provider)
      return accounts.find((a) => a.id === snapshot.activeAccountId) ?? null
    },
    getLimits: async (provider, providerAccountId) => {
      const scopeAccountId = useAccountStore.getState().unlockedAccountId
      const db = getDb()
      const rows = await db.providerLimits.orderBy("fetchedAt").reverse().toArray()
      if (useAccountStore.getState().unlockedAccountId !== scopeAccountId || getDb() !== db) {
        return null
      }
      const match = rows.find(
        (row) =>
          row.provider === provider &&
          (providerAccountId === undefined || row.accountId === providerAccountId)
      )
      return match ? sanitizeLimits(match) : null
    },
    onLimitsUpdate: (handler) =>
      subscribeScopedTable<ProviderLimitsRow>(
        (db) => db.providerLimits,
        (row) => handler(sanitizeLimits(row))
      ),
    getUsage: async (limit = 200) => {
      const scopeAccountId = useAccountStore.getState().unlockedAccountId
      const db = getDb()
      const rows = await db.subscriptionUsage.orderBy("fetchedAt").reverse().limit(limit).toArray()
      if (useAccountStore.getState().unlockedAccountId !== scopeAccountId || getDb() !== db) {
        return []
      }
      return rows.map(sanitizeUsage)
    },
    getLatestUsage: async () => {
      const scopeAccountId = useAccountStore.getState().unlockedAccountId
      const db = getDb()
      const rows = await db.subscriptionUsage.orderBy("fetchedAt").reverse().limit(1).toArray()
      if (useAccountStore.getState().unlockedAccountId !== scopeAccountId || getDb() !== db) {
        return null
      }
      return rows.length > 0 ? sanitizeUsage(rows[0]) : null
    },
    onUsageUpdate: (handler) =>
      subscribeScopedTable<SubscriptionUsageRow>(
        (db) => db.subscriptionUsage,
        (row) => handler(sanitizeUsage(row))
      ),
  }

  return createGuardedAPI(pluginId, api, {
    providers: "subscription:read",
    listAccounts: "subscription:read",
    getActiveAccountId: "subscription:read",
    getActiveAccountSummary: "subscription:read",
    getLimits: "subscription:read",
    onLimitsUpdate: "subscription:read",
    getUsage: "subscription:read",
    getLatestUsage: "subscription:read",
    onUsageUpdate: "subscription:read",
  })
}
