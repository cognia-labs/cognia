/**
 * Sibling-bot sender detection (W5 multi-bot same-group collaboration).
 *
 * Multiple bot instances of the SAME platform can sit in one remote group
 * chat — each owns a distinct conversation (`platform:adapterId:chatId`), so
 * a message posted by bot B arrives at bot A as a perfectly normal inbound
 * event. Without a guard, two bots configured to respond in the same group
 * can @-mention each other into an infinite loop.
 *
 * `classifySiblingSender` answers "was this event authored by ANOTHER of our
 * own bot instances?" by comparing the event's sender identity against every
 * other enabled adapter row of the same platform, using the self identity
 * each adapter caches:
 *
 *   - `selfIdentity` — the confirmed probe result (`startup_probe` /
 *     `gateway_ready` / `whoami`). The authority.
 *   - `lastWhoamiResult.openId` — the older Lark-shaped whoami cache.
 *   - `settings.selfBotOpenId`  — operator-populated fallback.
 *
 * The third answer matters as much as the first two. "No match" is only
 * trustworthy when every other same-platform instance can be RULED OUT; if one
 * cannot, a sibling's message is indistinguishable from a human's, and
 * answering it is what lets two bots @-mention each other forever. The
 * classifier reports `identity_unknown` there (and on a Dexie read failure) and
 * the caller fails closed — the message stays in history, but no AI turn runs.
 *
 * An instance is ruled out either by having a confirmed identity that does not
 * match, or by belonging to a platform with a startup identity probe while
 * having no identity at all — that combination means it has never started
 * successfully, and a bot that never started cannot have sent this message.
 * See `hasIdentityProbe` in `self-identity.ts`.
 *
 * Consumed by the bus AFTER the durable inbound job exists and the route has
 * been decided, so a suppressed message is still recorded and a suppressed
 * response still costs nothing. A small TTL cache avoids a Dexie scan per
 * message.
 */

import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { listAdapterInstancesByType } from "@/lib/db/adapter-instances"
import { hasIdentityProbe } from "@/lib/connectors/self-identity"

/** How long a (platform, adapter, sender) lookup result stays cached. */
export const SIBLING_LOOKUP_TTL_MS = 30_000

/**
 * What the sender turned out to be.
 *
 *   - `not_sibling`      — every other same-platform instance has a confirmed
 *                          identity and none of them matches. Safe to treat as
 *                          a human.
 *   - `sibling`          — matched another of our own instances.
 *   - `identity_unknown` — at least one same-platform instance cannot be ruled
 *                          out. Callers MUST fail closed.
 */
export type SiblingClassification =
  | { kind: "not_sibling" }
  | { kind: "sibling"; row: AdapterInstanceRow }
  | { kind: "identity_unknown"; unverifiedAdapterIds: string[] }

interface CacheEntry {
  at: number
  result: SiblingClassification
}

// Keyed `${platform}\0${receivingAdapterId}\0${remoteUserId}\0${senderId}`
// — the receiving adapter MUST be part of the key because the same sender is a
// sibling for adapter A but "self" (no match) for adapter B.
const cache = new Map<string, CacheEntry>()

/** Soft cap so a busy multi-tenant inbox can't grow the map unboundedly. */
const CACHE_CAP = 256

/** Test-only: drop every cached lookup. */
export function __resetSiblingBotCacheForTesting(): void {
  cache.clear()
}

/**
 * Self ids the row has cached for its own bot identity, most authoritative
 * first. An empty result means the instance cannot be ruled in OR out.
 */
export function selfIdsOf(row: AdapterInstanceRow): string[] {
  const ids: string[] = []
  const identity = row.selfIdentity
  if (identity) {
    if (identity.platformAccountId) ids.push(identity.platformAccountId)
    if (identity.platformBotId) ids.push(identity.platformBotId)
  }
  const openId = row.lastWhoamiResult?.openId
  if (typeof openId === "string" && openId.length > 0) ids.push(openId)
  const settingsSelfId = (row.settings as { selfBotOpenId?: string } | undefined)?.selfBotOpenId
  if (typeof settingsSelfId === "string" && settingsSelfId.length > 0) ids.push(settingsSelfId)
  return ids
}

/**
 * Classify the author of `event` against our other instances on the same
 * platform.
 *
 * Note the deliberate asymmetry with the old `findSiblingBotSender`, which
 * returned `null` both for "definitely a human" and for "we have no idea" —
 * including on a Dexie read failure. Those are different facts, and collapsing
 * them meant an instance that had never completed its identity probe silently
 * disabled the anti-loop guard for every one of its peers.
 */
export async function classifySiblingSender(
  event: Pick<NormalizedInboundEvent, "platform" | "adapterId" | "sender">
): Promise<SiblingClassification> {
  const key = [
    event.platform,
    event.adapterId,
    event.sender.remoteUserId ?? "",
    event.sender.id ?? "",
    // NUL separator, not a space: sender ids are platform-supplied and may
    // contain spaces, which would let two different tuples collide onto one
    // cache entry and hand back the wrong classification.
  ].join("\u0000")
  const now = Date.now()
  const hit = cache.get(key)
  if (hit && now - hit.at < SIBLING_LOOKUP_TTL_MS) return hit.result

  let rows: AdapterInstanceRow[]
  try {
    rows = await listAdapterInstancesByType(event.platform)
  } catch {
    // We cannot enumerate our own bots, so we cannot claim the sender is not
    // one of them. Not cached — the next message should retry the read.
    return { kind: "identity_unknown", unverifiedAdapterIds: [] }
  }

  const unverifiedAdapterIds: string[] = []
  let result: SiblingClassification | null = null
  for (const row of rows) {
    if (row.id === event.adapterId || !row.enabled) continue
    const selfIds = selfIdsOf(row)
    if (selfIds.length === 0) {
      // A missing identity means opposite things depending on the platform.
      // Where a startup probe exists, every successful start writes one — so
      // an instance without one has never started, and something that never
      // started cannot have authored this message. Treating that as
      // "unknowable" would mute a normal multi-bot setup for no gain.
      // Where no probe exists, the instance may well be running and posting
      // unrecognisably, and that is the case worth failing closed on.
      if (!hasIdentityProbe(row.type)) unverifiedAdapterIds.push(row.id)
      continue
    }
    if (selfIds.includes(event.sender.remoteUserId) || selfIds.includes(event.sender.id)) {
      result = { kind: "sibling", row }
      break
    }
  }
  // A positive match is conclusive even if some other instance is unverified.
  const classification: SiblingClassification =
    result ??
    (unverifiedAdapterIds.length > 0
      ? { kind: "identity_unknown", unverifiedAdapterIds }
      : { kind: "not_sibling" })

  if (cache.size >= CACHE_CAP) {
    // Cheap eviction: drop the oldest insertion (Map preserves order).
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, { at: now, result: classification })
  return classification
}

/**
 * Back-compat shim: the sibling row, or `null` for both "human" and "unknown".
 * Callers that must distinguish those use {@link classifySiblingSender}.
 */
export async function findSiblingBotSender(
  event: Pick<NormalizedInboundEvent, "platform" | "adapterId" | "sender">
): Promise<AdapterInstanceRow | null> {
  const result = await classifySiblingSender(event)
  return result.kind === "sibling" ? result.row : null
}
