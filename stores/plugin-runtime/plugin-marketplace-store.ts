/**
 * Plugin marketplace state: what the person marked in Discover (favorites and
 * recommendations they are not interested in), the comparison pair, and which
 * mode the registry is being served in.
 *
 * Only the person's marks are persisted, one bucket per account, like the
 * other account stores: a switch swaps them, a sign-out clears them from
 * memory, and deleting the account deletes its bucket.
 */

import { create } from "zustand"
import { persist } from "zustand/middleware"
import { redactText } from "@cognia/redact"
import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"
import { registerAccountStorageLifecycle } from "@/lib/accounts/account-storage-registry"
import { pluginEntrySource, pluginIdentityKey } from "@/lib/plugin/package/entry-identity"
import {
  createAccountScopedPersistLifecycle,
  keepSavedState,
  persistCoalescedLocalStorage,
  readPersistedStorageState,
} from "@/stores/persist-storage"

// =============================================================================
// Types
// =============================================================================

export type MarketplaceSourceMode = "remote" | "degraded" | "demo"

export type MarketplaceErrorCategory =
  | "network"
  | "auth"
  | "rate_limit"
  | "validation"
  | "unsupported_env"
  | "install_conflict"
  | "unknown"

interface MarketplaceSourceState {
  mode: MarketplaceSourceMode
  lastFailureCategory?: MarketplaceErrorCategory
  lastErrorMessage?: string
  updatedAt?: string
}

interface MarketplaceDiagnostic {
  operation: "search" | "detail" | "install" | "update" | "retry"
  category: MarketplaceErrorCategory
  retryable: boolean
  message: string
  pluginId?: string
  operationKey?: string
  sourceMode: MarketplaceSourceMode
  occurredAt: string
}

/**
 * A favorite, with enough of its card to show it once its source no longer
 * lists it.
 */
export interface PluginFavorite {
  /** `pluginEntrySource`. Two sources can publish the same `id`. */
  source: string
  id: string
  name: string
  description?: string
  author?: string
  addedAt: number
}

/** What the person marked, by `pluginIdentityKey(source, id)`. Persisted. */
interface PersonalMarks {
  favorites: Record<string, PluginFavorite>
  /** Recommendations marked "Not interested". */
  dismissedRecommendations: Record<string, true>
}

interface PluginMarketplaceState extends PersonalMarks {
  toggleFavorite: (entry: PluginMarketplaceEntry) => void
  removeFavorite: (key: string) => void
  dismissRecommendation: (key: string) => void
  restoreRecommendations: (keys: readonly string[]) => void

  // Marketplace source mode and diagnostics
  sourceState: MarketplaceSourceState
  setRemoteMode: () => void
  setFallbackMode: (category: MarketplaceErrorCategory, message?: string) => void
  setDemoMode: (message?: string) => void
  diagnostics: MarketplaceDiagnostic[]
  latestDiagnostic?: MarketplaceDiagnostic
  recordDiagnostic: (diagnostic: Omit<MarketplaceDiagnostic, "occurredAt" | "sourceMode">) => void
  clearDiagnostics: () => void

  // Comparison state
  comparisonIds: string[]
  comparisonOpen: boolean
  addToComparison: (id: string) => void
  removeFromComparison: (id: string) => void
  clearComparison: () => void
  setComparisonOpen: (open: boolean) => void

  // Reset
  reset: () => void
}

// =============================================================================
// Constants
// =============================================================================

const STORAGE_KEY = "cognia-plugin-marketplace"
const MAX_DIAGNOSTICS = 100

const DEFAULT_SOURCE_STATE: MarketplaceSourceState = {
  mode: "remote",
}

/** What belongs to one account and must not outlive a switch. */
function noAccountState() {
  return {
    favorites: {},
    dismissedRecommendations: {},
    comparisonIds: [],
    comparisonOpen: false,
  } satisfies Partial<PluginMarketplaceState>
}

// =============================================================================
// Helpers
// =============================================================================

function redactSensitiveError(input: string): string {
  if (!input) return ""
  // Delegate to the shared `@cognia/redact` engine (JWTs, provider keys, Bearer
  // tokens, env secrets, etc.) and normalize placeholders to `[redacted]`.
  const scrubbed = redactText(input).redacted
  return scrubbed
    .replace(/Bearer\s+(?:<[A-Z0-9_]+>|[A-Za-z0-9\-._~+/]+=*)/gi, "Bearer [redacted]")
    .replace(/\b(api[_-]?key)([=:]\s*|\s+)(?:<[A-Z0-9_]+>|[A-Za-z0-9_-]{6,})/gi, "$1$2[redacted]")
    .replace(/\bsk_[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(
      /<(?:API_KEY|SECRET|BEARER_TOKEN|JWT|PRIVATE_KEY|PASSWORD|ENV_SECRET)_\d+>/g,
      "[redacted]"
    )
    .slice(0, 500)
}

function nowIso(): string {
  return new Date().toISOString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The well-formed marks of a stored bucket; anything else is dropped. */
function readMarks(persisted: unknown): PersonalMarks {
  const stored = isRecord(persisted) ? persisted : {}
  const favorites: Record<string, PluginFavorite> = {}
  for (const [key, value] of Object.entries(isRecord(stored.favorites) ? stored.favorites : {})) {
    if (!isRecord(value)) continue
    const { source, id, name, description, author, addedAt } = value
    if (typeof source !== "string" || typeof id !== "string" || typeof name !== "string") continue
    if (key !== pluginIdentityKey(source, id)) continue
    favorites[key] = {
      source,
      id,
      name,
      ...(typeof description === "string" ? { description } : {}),
      ...(typeof author === "string" ? { author } : {}),
      addedAt: typeof addedAt === "number" ? addedAt : 0,
    }
  }
  const dismissed = isRecord(stored.dismissedRecommendations)
    ? Object.keys(stored.dismissedRecommendations)
    : []
  return {
    favorites,
    dismissedRecommendations: Object.fromEntries(dismissed.map((key) => [key, true as const])),
  }
}

function without<T>(record: Record<string, T>, keys: readonly string[]): Record<string, T> {
  const next = { ...record }
  for (const key of keys) delete next[key]
  return next
}

// =============================================================================
// Store
// =============================================================================

const marketplacePersistStorage = persistCoalescedLocalStorage<PersonalMarks>({
  skipShallowEqual: true,
})

export const usePluginMarketplaceStore = create<PluginMarketplaceState>()(
  persist(
    (set, get) => ({
      ...noAccountState(),

      toggleFavorite: (entry) =>
        set((state) => {
          const source = pluginEntrySource(entry)
          const key = pluginIdentityKey(source, entry.id)
          if (state.favorites[key]) return { favorites: without(state.favorites, [key]) }
          const favorite: PluginFavorite = {
            source,
            id: entry.id,
            name: entry.name,
            ...(entry.description ? { description: entry.description } : {}),
            ...(entry.author ? { author: entry.author } : {}),
            addedAt: Date.now(),
          }
          return { favorites: { ...state.favorites, [key]: favorite } }
        }),

      removeFavorite: (key) => set((state) => ({ favorites: without(state.favorites, [key]) })),

      dismissRecommendation: (key) =>
        set((state) => ({
          dismissedRecommendations: { ...state.dismissedRecommendations, [key]: true },
        })),

      restoreRecommendations: (keys) =>
        set((state) => ({
          dismissedRecommendations: without(state.dismissedRecommendations, keys),
        })),

      // Source mode and diagnostics
      sourceState: { ...DEFAULT_SOURCE_STATE },
      diagnostics: [],
      latestDiagnostic: undefined,

      setRemoteMode: () =>
        set({
          sourceState: {
            mode: "remote",
            updatedAt: nowIso(),
          },
        }),

      setFallbackMode: (category, message) =>
        set({
          sourceState: {
            mode: "degraded",
            lastFailureCategory: category,
            lastErrorMessage: redactSensitiveError(message || ""),
            updatedAt: nowIso(),
          },
        }),

      setDemoMode: (message) =>
        set({
          sourceState: {
            mode: "demo",
            lastFailureCategory: undefined,
            lastErrorMessage: redactSensitiveError(message || ""),
            updatedAt: nowIso(),
          },
        }),

      recordDiagnostic: (diagnostic) => {
        const sourceMode = get().sourceState.mode
        const entry: MarketplaceDiagnostic = {
          ...diagnostic,
          message: redactSensitiveError(diagnostic.message),
          occurredAt: nowIso(),
          sourceMode,
        }
        set((state) => ({
          diagnostics: [entry, ...state.diagnostics].slice(0, MAX_DIAGNOSTICS),
          latestDiagnostic: entry,
        }))
      },

      clearDiagnostics: () => set({ diagnostics: [], latestDiagnostic: undefined }),

      // Comparison
      addToComparison: (id) =>
        set((state) => {
          if (state.comparisonIds.includes(id) || state.comparisonIds.length >= 2) return state
          return { comparisonIds: [...state.comparisonIds, id] }
        }),
      removeFromComparison: (id) =>
        set((state) => ({
          comparisonIds: state.comparisonIds.filter((cid) => cid !== id),
        })),
      clearComparison: () => set({ comparisonIds: [], comparisonOpen: false }),
      setComparisonOpen: (open) => set({ comparisonOpen: open }),

      // Reset
      reset: () =>
        set({
          ...noAccountState(),
          sourceState: { ...DEFAULT_SOURCE_STATE },
          diagnostics: [],
          latestDiagnostic: undefined,
        }),
    }),
    {
      name: STORAGE_KEY,
      version: 3,
      migrate: keepSavedState(),
      storage: marketplacePersistStorage,
      partialize: ({ favorites, dismissedRecommendations }) => ({
        favorites,
        dismissedRecommendations,
      }),
      merge: (persisted, current) => ({ ...current, ...readMarks(persisted) }),
    }
  )
)

// =============================================================================
// Account lifecycle
// =============================================================================

const marketplaceAccountLifecycle = createAccountScopedPersistLifecycle<PluginMarketplaceState>({
  baseKey: STORAGE_KEY,
  // Under the prefix that deleting an account sweeps, loaded store or not.
  keyForAccount: (accountId) => `cognia-account-${accountId}:plugin-marketplace`,
  store: usePluginMarketplaceStore,
  storage: marketplacePersistStorage,
  readState: (storageKey) => ({
    ...noAccountState(),
    ...readMarks(readPersistedStorageState(storageKey)),
  }),
  resetState: noAccountState,
})

registerAccountStorageLifecycle({ id: "plugin-marketplace-store", ...marketplaceAccountLifecycle })
