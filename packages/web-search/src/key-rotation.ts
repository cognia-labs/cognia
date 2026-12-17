/**
 * Multi-API-key rotation for a search provider.
 *
 * A provider's `apiKey` plus its optional `apiKeys[]` form a rotation pool. On
 * each request one key is chosen by the configured strategy; the retry loop in
 * `search-service` then walks the rest of the pool so a rate-limited or rejected
 * key is skipped without a fresh network round-trip.
 *
 * Rotation cursor + per-key usage counters are kept in-memory (session-scoped),
 * NOT persisted: search runs on a hot path where a settings-store write per
 * request would be wasteful, and round-robin / least-used only need
 * within-session state to behave correctly. The store still owns the durable
 * inputs (`apiKeys`, `apiKeyRotationEnabled`, `apiKeyRotationStrategy`).
 */

import type {
  SearchApiKeyRotationStrategy,
  SearchProviderSettings,
  SearchProviderType,
} from "./types"
import { opaqueDigest } from "./search-cache"

export type RotationInput = Pick<
  SearchProviderSettings,
  "apiKey" | "apiKeys" | "apiKeyRotationEnabled" | "apiKeyRotationStrategy"
>

/**
 * Clean, de-duplicated key pool: the primary `apiKey` first, then any extra
 * `apiKeys[]`. Blank / whitespace-only / duplicate entries are dropped.
 */
export function buildKeyPool(
  settings: Pick<SearchProviderSettings, "apiKey" | "apiKeys">
): string[] {
  const seen = new Set<string>()
  const pool: string[] = []
  for (const raw of [settings.apiKey, ...(settings.apiKeys ?? [])]) {
    const key = typeof raw === "string" ? raw.trim() : ""
    if (!key || seen.has(key)) continue
    seen.add(key)
    pool.push(key)
  }
  return pool
}

interface ProviderRotationState {
  /** Index of the most recently *attempted* key (round-robin resumes after it). */
  lastIndex: number
  /** Per-key attempt counters keyed by opaque digest (never stores plaintext secrets). */
  usage: Map<string, number>
  /** Temporary cooldown timestamp (epoch ms) for recently rejected / rate-limited keys. */
  quarantineUntil: Map<string, number>
}

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 30_000
const DEFAULT_AUTH_COOLDOWN_MS = 5 * 60_000

const rotationState = new Map<SearchProviderType, ProviderRotationState>()

function stateFor(providerId: SearchProviderType): ProviderRotationState {
  let s = rotationState.get(providerId)
  if (!s) {
    s = { lastIndex: -1, usage: new Map(), quarantineUntil: new Map() }
    rotationState.set(providerId, s)
  }
  return s
}

function isQuarantined(state: ProviderRotationState, key: string, now: number): boolean {
  const until = state.quarantineUntil.get(opaqueDigest(key))
  if (until === undefined) return false
  if (now >= until) {
    state.quarantineUntil.delete(opaqueDigest(key))
    return false
  }
  return true
}

function leastUsedIndex(pool: string[], candidates: number[], usage: Map<string, number>): number {
  let best = candidates[0] ?? 0
  let bestCount = Number.POSITIVE_INFINITY
  for (const i of candidates) {
    const count = usage.get(opaqueDigest(pool[i])) ?? 0
    if (count < bestCount) {
      bestCount = count
      best = i
    }
  }
  return best
}

/**
 * Choose the pool index to try FIRST for this request. The retry loop then
 * advances `(startIndex + attempt) % pool.length`. Prefers non-quarantined
 * keys whenever another key in the pool is healthy; returns 0 for an
 * empty/single-key pool or when rotation is disabled and primary is healthy.
 */
export function pickStartIndex(
  providerId: SearchProviderType,
  pool: string[],
  settings: RotationInput,
  opts?: { random?: () => number; now?: () => number }
): number {
  if (pool.length <= 1) return 0
  const state = stateFor(providerId)
  const now = opts?.now ? opts.now() : Date.now()
  const healthy: number[] = []
  for (let i = 0; i < pool.length; i++) {
    if (!isQuarantined(state, pool[i], now)) healthy.push(i)
  }
  const candidates = healthy.length > 0 ? healthy : pool.map((_, i) => i)

  if (!settings.apiKeyRotationEnabled) {
    return candidates[0]
  }

  const strategy: SearchApiKeyRotationStrategy = settings.apiKeyRotationStrategy ?? "round-robin"
  switch (strategy) {
    case "random": {
      const r = opts?.random ? opts.random() : Math.random()
      const slot = Math.min(candidates.length - 1, Math.max(0, Math.floor(r * candidates.length)))
      return candidates[slot]
    }
    case "least-used":
      return leastUsedIndex(pool, candidates, state.usage)
    case "round-robin":
    default: {
      const next = (state.lastIndex + 1) % pool.length
      if (candidates.length === pool.length) return next
      for (let offset = 0; offset < pool.length; offset++) {
        const idx = (next + offset) % pool.length
        if (candidates.includes(idx)) return idx
      }
      return candidates[0]
    }
  }
}

/**
 * Return pool indices ordered for one request's retry walk: start at
 * `pickStartIndex`, walk every other non-quarantined key first, and place
 * quarantined keys last so retries do not hit a known-bad backup key before a
 * healthy one.
 */
export function orderKeyPoolIndices(
  providerId: SearchProviderType,
  pool: string[],
  settings: RotationInput,
  opts?: { random?: () => number; now?: () => number }
): number[] {
  if (pool.length <= 1) return pool.length === 1 ? [0] : []
  const state = stateFor(providerId)
  const now = opts?.now ? opts.now() : Date.now()
  const start = pickStartIndex(providerId, pool, settings, { ...opts, now: () => now })
  const healthy: number[] = []
  const quarantined: number[] = []
  for (let offset = 0; offset < pool.length; offset++) {
    const idx = (start + offset) % pool.length
    if (isQuarantined(state, pool[idx], now)) quarantined.push(idx)
    else healthy.push(idx)
  }
  return [...healthy, ...quarantined]
}

/**
 * Record that `key` (at pool `index`) was attempted: advance the round-robin
 * cursor past it and bump its usage counter (keyed by opaque digest).
 */
export function recordKeyAttempt(providerId: SearchProviderType, key: string, index: number): void {
  const state = stateFor(providerId)
  const id = opaqueDigest(key)
  state.lastIndex = index
  state.usage.set(id, (state.usage.get(id) ?? 0) + 1)
}

/** Clear any cooldown on a key that succeeded. */
export function recordKeySuccess(providerId: SearchProviderType, key: string): void {
  const state = rotationState.get(providerId)
  if (!state) return
  state.quarantineUntil.delete(opaqueDigest(key))
}

/**
 * Temporarily park a key that returned 401/403 (auth rejection) or 429 (rate
 * limit) so subsequent searches prefer healthy backup keys instead of hitting
 * the same rejected key first on every query.
 */
export function recordKeyFailure(
  providerId: SearchProviderType,
  key: string,
  kind: "auth" | "rate-limit",
  opts?: { cooldownMs?: number; now?: () => number }
): void {
  const state = stateFor(providerId)
  const now = opts?.now ? opts.now() : Date.now()
  const cooldownMs =
    opts?.cooldownMs ??
    (kind === "auth" ? DEFAULT_AUTH_COOLDOWN_MS : DEFAULT_RATE_LIMIT_COOLDOWN_MS)
  state.quarantineUntil.set(opaqueDigest(key), now + Math.max(0, cooldownMs))
}

/** Reset all in-memory rotation state. Test-only seam. */
export function resetRotationState(): void {
  rotationState.clear()
}
