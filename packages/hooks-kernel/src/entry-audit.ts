/**
 * A configured hook entry's stable identity, and what one fire did with it
 * (ADR-0040, 2026-11-24 amendment, F09).
 *
 * An entry is one handler of one group of one event, as the merge produced it
 * (`mergeHookLayers`, which sets the group's `source` and `origin`). Its id is
 * a hash of everything that decides when and how it runs: the event, the
 * group's source, origin and selectors, and the handler itself, with header
 * values left out so the id never carries a secret. The same entry therefore
 * has the same id in every process, on every runner and across restarts; an
 * edited entry is a different entry. The Rust runner computes the same ids
 * (`crates/cognia-hooks/src/audit.rs`), both pinned by
 * `hooks/entry-id-conformance.json`.
 *
 * Each fire then reports one record per entry of the event: `unmatched` (and
 * by which selector), `skipped` (the handler cannot run here, or a fence kept
 * it from running), or `ran`, with what it decided and whether that decision
 * took effect where the event ran (`effect`: `applied`, `observed` where the
 * entry point cannot act on that decision, `none` when it decided nothing).
 */
import type { HookFailureKind, HookGroup, HookHandler, HookOutcome, HookSource } from "./types"

/** FNV-1a 64 over the UTF-8 bytes of `text`, as 16 lowercase hex digits. */
export function fnv1a64Hex(text: string): string {
  // The prime is 2^40 + 435. Two 32-bit words keep each product exact
  // (below 2^42) without allocating BigInts for every byte of every audit.
  let high = 0xcbf29ce4
  let low = 0x84222325
  for (const byte of new TextEncoder().encode(text)) {
    low = (low ^ byte) >>> 0
    const product = low * 435
    high = (high * 435 + (low << 8) + Math.floor(product / 2 ** 32)) >>> 0
    low = product >>> 0
  }
  return high.toString(16).padStart(8, "0") + low.toString(16).padStart(8, "0")
}

/**
 * JSON with object keys sorted at every level, `undefined` members dropped as
 * `JSON.stringify` drops them. Rust writes the same text for the same value.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item ?? null)).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, member]) => member !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(",")}}`
}

/** The handler as its identity sees it: header names kept, values left out. */
function handlerIdentity(handler: HookHandler | null | undefined): unknown {
  if (!handler || typeof handler !== "object") return null
  const headers = handler.headers
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return handler
  return {
    ...handler,
    headers: Object.fromEntries(
      Object.keys(headers as Record<string, unknown>).map((k) => [k, ""])
    ),
  }
}

/** The text an entry's id hashes (exposed for the conformance fixture). */
export function hookEntryIdentity(
  event: string,
  group: HookGroup,
  handler: HookHandler | null | undefined
): string {
  return canonicalJson({
    event,
    source: group.source ?? null,
    origin: group.origin ?? null,
    matcher: group.matcher ?? null,
    agents: group.agents ?? null,
    toolKinds: group.toolKinds ?? null,
    handler: handlerIdentity(handler),
  })
}

/**
 * The ids of every handler of one event's groups, aligned with each group's
 * `hooks`. A second identical entry gets `~2`, a third `~3`, in config order.
 */
export function hookEntryIds(
  event: string,
  groups: readonly (HookGroup | null | undefined)[]
): string[][] {
  const seen = new Map<string, number>()
  return groups.map((group) => {
    if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) return []
    return group.hooks.map((handler) => {
      const base = `hk_${fnv1a64Hex(hookEntryIdentity(event, group, handler))}`
      const count = (seen.get(base) ?? 0) + 1
      seen.set(base, count)
      return count === 1 ? base : `${base}~${count}`
    })
  })
}

/** Which selector kept a group from applying to a fire. */
export type HookUnmatchedBy = "matcher" | "toolKinds" | "agents" | "if"

/** Why a handler that applied did not run. */
export type HookSkippedBecause = Extract<HookFailureKind, "unavailable" | "fenced" | "invalid">

/** What an entry decided: what its handler returned, as its policy read it. */
export type HookEntryResult =
  | "blocked"
  | "asked"
  | "deferred"
  | "allowed"
  | "rewrote"
  | "context"
  | "failed"
  | "detached"
  | "none"

/** Whether an entry's decision took effect where the event ran. */
export type HookEntryEffect = "applied" | "observed" | "none"

/** Monotonic durations measured by the runner, never supplied by a handler. */
export interface HookTimings {
  /** Synchronous spawn call only, excluding child execution. */
  spawnMs?: number
  budgetWaitMs?: number
  pluginRoundTripMs?: number
  /** Shared by the fire. The sidecar checks before dispatch, the CLI on first use. */
  trustCheckMs?: number
}

export function hookTimingsOf(record: HookTimings): HookTimings {
  const timings: HookTimings = {}
  for (const key of ["spawnMs", "budgetWaitMs", "pluginRoundTripMs", "trustCheckMs"] as const) {
    const value = record[key]
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) timings[key] = value
  }
  return timings
}

/** One entry, one fire. */
export interface HookEntryAudit extends HookTimings {
  /** The fully projected fire blocked, superseding this entry's own decision. */
  finalResult?: "blocked"
  /** Before policy, when it differs from the effective result. */
  handlerResult?: HookEntryResult
  entryId: string
  event: string
  stage: "unmatched" | "skipped" | "ran"
  source?: HookSource
  origin?: string
  handlerType?: string
  unmatchedBy?: HookUnmatchedBy
  skippedBecause?: HookSkippedBecause
  /** Set once the entry applied, skipped too: a guard that could not run may still block. */
  result?: HookEntryResult
  failure?: HookFailureKind
  effect?: HookEntryEffect
  startedAt?: number
  latencyMs?: number
}

const SKIPPED: ReadonlySet<string> = new Set(["unavailable", "fenced", "invalid"])

/** Whether the handler never ran: it cannot run here, or a fence stopped it. */
export function skippedBecause(outcome: HookOutcome): HookSkippedBecause | undefined {
  return outcome.failure && SKIPPED.has(outcome.failure)
    ? (outcome.failure as HookSkippedBecause)
    : undefined
}

/** What an entry decided, strongest first. */
export function entryResult(outcome: HookOutcome, detached: boolean): HookEntryResult {
  if (outcome.block !== undefined) return "blocked"
  if (outcome.failure) return "failed"
  if (detached) return "detached"
  if (outcome.permissionDecision === "ask") return "asked"
  if (outcome.permissionDecision === "defer") return "deferred"
  if (outcome.permissionDecision === "allow") return "allowed"
  if (outcome.updatedInput !== undefined || outcome.updatedToolOutput !== undefined)
    return "rewrote"
  if (outcome.additionalContext !== undefined) return "context"
  return outcome.warning ? "failed" : "none"
}

/**
 * The capability a result needs from the entry point, in the capability
 * table's terms (`HookEffect` in `@cognia/agent-contracts/hook-effects`): a
 * permission answer short of deny is `ask`.
 */
const RESULT_NEEDS: Partial<Record<HookEntryResult, string>> = {
  blocked: "deny",
  asked: "ask",
  deferred: "ask",
  allowed: "ask",
  rewrote: "rewrite",
  context: "inject",
}

/**
 * Whether a result took effect. `effects` is what the entry point lets a hook
 * change on this event (its capability cell); a decision outside it was only
 * observed. Without `effects` the runner hands its decision to a caller that
 * acts on it, so every decision counts as applied.
 */
export function entryEffect(result: HookEntryResult, effects?: readonly string[]): HookEntryEffect {
  const needs = RESULT_NEEDS[result]
  if (!needs) return "none"
  return !effects || effects.includes(needs) ? "applied" : "observed"
}

/**
 * A record as an entry point that knows its capability cell reads it: for a
 * runner that recorded every decision as applied (the sidecar, the Host's
 * Rust runner) and a reader that knows where the event ran.
 */
export function refineEntryEffect(
  record: HookEntryAudit,
  effects: readonly string[]
): HookEntryAudit {
  if (record.effect !== "applied" || !record.result) return record
  return { ...record, effect: entryEffect(record.result, effects) }
}
