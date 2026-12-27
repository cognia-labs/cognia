/**
 * Multi-API-key rotation for a provider.
 *
 * `UserProviderSettings` has long carried `apiKeys[]` + a rotation strategy +
 * per-key usage stats, but the send path only ever read the single `apiKey`.
 * This module turns that configuration into an actual per-request key choice
 * (round-robin / random / least-used) plus the persisted state update to record
 * afterwards. Pure + framework-agnostic (rng / clock injectable) so it unit
 * tests cleanly and can be reused by the chat send path and the plugin AI
 * surface.
 */

import type {
  ApiKeyRotationStrategy,
  ApiKeyUsageStats,
  UserProviderSettings,
} from "@cognia/provider-types/provider"

export type RotationSettings = Partial<
  Pick<
    UserProviderSettings,
    | "apiKey"
    | "apiKeys"
    | "apiKeyRotationEnabled"
    | "apiKeyRotationStrategy"
    | "apiKeyUsageStats"
    | "currentKeyIndex"
  >
>

export interface ApiKeySelection {
  /** The key to use for this request, or undefined if none configured. */
  apiKey: string | undefined
  /** Index into the cleaned key pool; undefined when a single key (no rotation). */
  index: number | undefined
  strategy: ApiKeyRotationStrategy | "single"
  poolSize: number
}

export interface RotationPersist {
  currentKeyIndex: number
  apiKeyUsageStats: Record<string, ApiKeyUsageStats>
}

function cleanPool(keys?: string[]): string[] {
  return (keys ?? [])
    .map((k) => (typeof k === "string" ? k.trim() : ""))
    .filter((k) => k.length > 0)
}

function leastUsedIndex(
  pool: string[],
  indexes: readonly number[],
  stats?: Record<string, ApiKeyUsageStats>
): number {
  let best = indexes[0]
  let bestCount = Number.POSITIVE_INFINITY
  for (const i of indexes) {
    const count = stats?.[pool[i]]?.usageCount ?? 0
    if (count < bestCount) {
      bestCount = count
      best = i
    }
  }
  return best
}

/**
 * Choose the key for the next request. When rotation is disabled or the pool is
 * empty, returns the single `apiKey` with `index: undefined`. A key the provider
 * refused is not chosen while another one is left.
 */
export function selectApiKey(
  settings: RotationSettings | undefined,
  opts?: { random?: () => number }
): ApiKeySelection {
  const pool = cleanPool(settings?.apiKeys)
  const single = settings?.apiKey?.trim() || undefined

  if (!settings?.apiKeyRotationEnabled || pool.length === 0) {
    return {
      apiKey: single ?? pool[0],
      index: undefined,
      strategy: "single",
      poolSize: pool.length,
    }
  }

  const strategy = settings.apiKeyRotationStrategy ?? "round-robin"
  const all = pool.map((_, position) => position)
  const accepted = all.filter((position) => !isKeyRefused(settings, pool[position]))
  const open = accepted.length > 0 ? accepted : all
  let index: number
  switch (strategy) {
    case "random": {
      const r = opts?.random ? opts.random() : Math.random()
      index = open[Math.min(open.length - 1, Math.max(0, Math.floor(r * open.length)))]
      break
    }
    case "least-used":
      index = leastUsedIndex(pool, open, settings.apiKeyUsageStats)
      break
    case "round-robin":
    default: {
      const last = typeof settings.currentKeyIndex === "number" ? settings.currentKeyIndex : -1
      index = open.find((position) => position > last) ?? open[0]
      break
    }
  }
  return { apiKey: pool[index], index, strategy, poolSize: pool.length }
}

/**
 * Produce the persisted rotation state after a key was used: pin
 * `currentKeyIndex` to the key's place in the pool as it is now (so round-robin
 * advances next time) and bump the per-key usage counters. Returns null when no
 * pooled key was used, or the key was taken out of the pool since.
 */
export function recordKeyUse(
  settings: RotationSettings | undefined,
  selection: ApiKeySelection,
  opts?: { now?: number; error?: string }
): RotationPersist | null {
  if (selection.index === undefined || !selection.apiKey) return null
  const index = cleanPool(settings?.apiKeys).indexOf(selection.apiKey)
  if (index < 0) return null
  const now = opts?.now ?? Date.now()
  const stats: Record<string, ApiKeyUsageStats> = { ...(settings?.apiKeyUsageStats ?? {}) }
  const prev = stats[selection.apiKey] ?? { usageCount: 0, lastUsed: 0, errorCount: 0 }
  const next: ApiKeyUsageStats = {
    ...prev,
    usageCount: prev.usageCount + 1,
    lastUsed: now,
    errorCount: prev.errorCount + (opts?.error ? 1 : 0),
  }
  const lastError = opts?.error ?? prev.lastError
  if (lastError) next.lastError = lastError
  stats[selection.apiKey] = next
  return { currentKeyIndex: index, apiKeyUsageStats: stats }
}

// ---- Refused keys ------------------------------------------------------------
//
// A refusal is a fact about one key, so it is kept with that key's usage: another
// key takes its place without it, and the same key keeps it over a restart.

/** Whether the provider refused this key and has not accepted it since. */
export function isKeyRefused(settings: RotationSettings | undefined, key: string): boolean {
  return settings?.apiKeyUsageStats?.[key.trim()]?.refusedAt !== undefined
}

/** Whether every key the next request could use was refused. */
export function hasOnlyRefusedKeys(settings: RotationSettings | undefined): boolean {
  const { apiKey } = selectApiKey(settings)
  return apiKey !== undefined && isKeyRefused(settings, apiKey)
}

/**
 * What the provider made of a saved key, as the row's new usage. Null when the
 * key is not on the row any more or nothing changes.
 */
export function recordKeyVerdict(
  settings: RotationSettings | undefined,
  key: string,
  verdict: { refused: boolean; error?: string; now?: number }
): Pick<RotationPersist, "apiKeyUsageStats"> | null {
  const name = key.trim()
  const saved = [settings?.apiKey?.trim(), ...cleanPool(settings?.apiKeys)]
  if (!name || !saved.includes(name) || verdict.refused === isKeyRefused(settings, name)) {
    return null
  }
  const stats = settings?.apiKeyUsageStats ?? {}
  const { refusedAt: _refusedAt, ...prev } = stats[name] ?? {
    usageCount: 0,
    lastUsed: 0,
    errorCount: 0,
  }
  const next: ApiKeyUsageStats = verdict.refused
    ? {
        ...prev,
        ...(verdict.error ? { lastError: verdict.error } : {}),
        refusedAt: verdict.now ?? Date.now(),
      }
    : prev
  return { apiKeyUsageStats: { ...stats, [name]: next } }
}

// ---- Editing the pool ------------------------------------------------------
//
// Each edit names the key, not its position, and is applied to the row as it
// is when the write runs: a position read from a render may already belong to
// another key. `currentKeyIndex` keeps pointing at the key that was used last,
// so an edit neither skips a key nor repeats one.

type PoolEdit = Pick<UserProviderSettings, "apiKeys" | "currentKeyIndex" | "apiKeyUsageStats">

/** Put a key at the end of the pool. A key already in it stays where it is. */
export function addPooledKey(settings: RotationSettings | undefined, key: string): PoolEdit {
  const pool = cleanPool(settings?.apiKeys)
  const added = key.trim()
  return { apiKeys: !added || pool.includes(added) ? pool : [...pool, added] }
}

/** Take a key out of the pool, with the usage recorded under it. */
export function removePooledKey(settings: RotationSettings | undefined, key: string): PoolEdit {
  const pool = cleanPool(settings?.apiKeys)
  const at = pool.indexOf(key.trim())
  if (at < 0) return { apiKeys: pool }
  const { [pool[at]]: _removed, ...stats } = settings?.apiKeyUsageStats ?? {}
  const last = settings?.currentKeyIndex
  return {
    apiKeys: pool.filter((_, index) => index !== at),
    apiKeyUsageStats: stats,
    // One back when the last used key was this one or came after it: the next
    // turn takes the key that follows, now in this place.
    ...(last !== undefined && last >= at ? { currentKeyIndex: last - 1 } : {}),
  }
}

/** Move a key by `offset` places, stopping at either end. */
export function movePooledKey(
  settings: RotationSettings | undefined,
  key: string,
  offset: number
): PoolEdit {
  const pool = cleanPool(settings?.apiKeys)
  const from = pool.indexOf(key.trim())
  if (from < 0) return { apiKeys: pool }
  const lastUsed = pool[settings?.currentKeyIndex ?? -1]
  const moved = pool.filter((_, index) => index !== from)
  moved.splice(Math.max(0, Math.min(moved.length, from + offset)), 0, pool[from])
  return {
    apiKeys: moved,
    ...(lastUsed !== undefined ? { currentKeyIndex: moved.indexOf(lastUsed) } : {}),
  }
}
