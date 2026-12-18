/**
 * The plugin contract's share of `lib/plugin/api/subscription-api.ts`, which re-exports these.
 */
import type {
  AccountSummary,
  ProviderId,
  ProviderLimits,
  UsageSnapshot,
} from "../../../types/subscription/index"

/** Usage snapshot with sensitive raw headers + internal key stripped. */
export type PluginUsageSnapshot = Omit<UsageSnapshot, "rawHeaders">

/** Sanitized limits snapshot for plugins (no internal Dexie key, no credentials). */
export type PluginProviderLimits = ProviderLimits

export interface PluginSubscriptionAPI {
  /** Provider ids the host supports. */
  providers(): readonly ProviderId[]
  /** Credential-free account summaries for a provider. */
  listAccounts(provider: ProviderId): Promise<AccountSummary[]>
  /** Active account id for a provider, or `null`. Never returns env/tokens. */
  getActiveAccountId(provider: ProviderId): Promise<string | null>
  /** Summary of the active account for a provider (plan/email), or `null`. */
  getActiveAccountSummary(provider: ProviderId): Promise<AccountSummary | null>
  /** Latest persisted unified limits snapshot for a provider (and optional account), or `null`. */
  getLimits(provider: ProviderId, providerAccountId?: string): Promise<PluginProviderLimits | null>
  /** Subscribe to new unified limits snapshots for the active local account. Returns a disposer. */
  onLimitsUpdate(handler: (snapshot: PluginProviderLimits) => void): () => void
  /** Recent Anthropic usage snapshots (newest first), headers stripped. */
  getUsage(limit?: number): Promise<PluginUsageSnapshot[]>
  /** The most recent usage snapshot, or `null`. */
  getLatestUsage(): Promise<PluginUsageSnapshot | null>
  /** Subscribe to new usage samples. Returns a disposer. */
  onUsageUpdate(handler: (snapshot: PluginUsageSnapshot) => void): () => void
}
