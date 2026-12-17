// Resolves the stable identifier the pet's deterministic appearance derives from.
//
// Precedence:
//   1. The default account for `settings.defaultProvider` (legacy singular
//      default remains readable until the next settings write).
//   2. `settings.installUuid` — a locally-generated random UUID (no PII), written
//      once when no provider account is configured.
//
// `petAccountIdFrom` is pure (used by tests and the render path). `ensure...`
// is the small side-effecting edge that persists a fresh install UUID.

import type { AppSettings, SubscriptionAccountProvider } from "@cognia/agent-config-types"

function isSubscriptionAccountProvider(
  value: string | undefined
): value is SubscriptionAccountProvider {
  return value === "anthropic" || value === "codex" || value === "opencode"
}

function subscriptionProviderFor(
  value: string | undefined
): SubscriptionAccountProvider | undefined {
  if (value === "opencode-go") return "opencode"
  return isSubscriptionAccountProvider(value) ? value : undefined
}

/** Pure: the account id to seed bones from, or null if none is available yet. */
export function petAccountIdFrom(settings: AppSettings | null | undefined): string | null {
  if (!settings) return null
  const provider = subscriptionProviderFor(settings.defaultProvider)
  const providerDefault = provider ? settings.defaultAccountIds?.[provider] : undefined
  return providerDefault ?? settings.installUuid ?? null
}

// React can replay the mount effect before the store publishes its saved row.
// Scope in-flight writes to that snapshot so different accounts never share a seed.
const pendingSeeds = new WeakMap<AppSettings, Promise<string>>()

export async function ensurePetAccountId(
  settings: AppSettings | null | undefined,
  save: (patch: { installUuid: string }) => Promise<unknown> | unknown
): Promise<string> {
  const existing = petAccountIdFrom(settings)
  if (existing) return existing
  const pending = settings && pendingSeeds.get(settings)
  if (pending) return pending
  const installUuid = crypto.randomUUID()
  const write = Promise.resolve(save({ installUuid })).then(() => installUuid)
  if (settings) pendingSeeds.set(settings, write)
  try {
    return await write
  } finally {
    if (settings) pendingSeeds.delete(settings)
  }
}
