import { assertAccountId } from "./account-database-name"

export interface RuntimeTargetScope {
  accountId: string
  targetId: string
  routingGeneration: number
}

const TARGET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/

/**
 * The target id of the runtime that executes on this machine: a desktop (or
 * any non-mobile client) unlocking an account with no remote target selected
 * routes to its own local Host under this id. A phone routes to
 * {@link UNNAMED_PHONE_TARGET_ID}, and a client pointed at another Host to that
 * Host's id.
 */
export const LOCAL_HOST_TARGET_ID = "local-host"

/** The target id of a phone while no Host is selected. Its own database is open then. */
export const UNNAMED_PHONE_TARGET_ID = "mobile-companion"

let activeScope: RuntimeTargetScope | null = null
let nextRoutingGeneration = 1
/**
 * Count of applied context changes. Unlike the scope key it never repeats:
 * callers may pass an explicit routing generation (the outbound runner installs
 * every route at generation 0), so a switch A → B → A can land on a scope key
 * identical to the first A. A guard that must refuse to act across any switch
 * in between compares this revision instead.
 */
let contextRevision = 0
const listeners = new Set<() => void>()

/** Observe direct routing changes as well as transitions through the lifecycle coordinator. */
export function subscribeRuntimeTargetContext(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setActiveRuntimeTargetContext(
  accountId: string,
  targetId: string,
  routingGeneration?: number
): void {
  const checkedAccountId = assertAccountId(accountId)
  const checkedTargetId = assertTargetId(targetId)
  // Bound to a local so TypeScript can narrow it — `sameRoute` proves the
  // scope is non-null, but a boolean const carries no narrowing back to the
  // field accesses below, which left this module failing `tsc`.
  const previous = activeScope
  const sameRoute =
    previous?.accountId === checkedAccountId && previous.targetId === checkedTargetId
  const generation =
    routingGeneration ?? (sameRoute ? previous.routingGeneration : nextRoutingGeneration++)
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new Error("Invalid runtime routing generation.")
  }
  if (sameRoute && previous.routingGeneration === generation) return
  activeScope = {
    accountId: checkedAccountId,
    targetId: checkedTargetId,
    routingGeneration: generation,
  }
  contextRevision += 1
  for (const listener of [...listeners]) listener()
}

/** Stable primitive snapshot for React consumers and asynchronous scope guards. */
export function getRuntimeTargetScopeKey(): string {
  return JSON.stringify(activeScope)
}

/**
 * Monotonic revision of the routing context: it advances on every applied set
 * or clear and never returns to an earlier value, so equal revisions prove no
 * switch happened in between. No-op sets (same route, same generation) and
 * clears of an already empty context leave it unchanged.
 */
export function getRuntimeTargetContextRevision(): number {
  return contextRevision
}

export function getActiveRuntimeTargetContext(): RuntimeTargetScope | null {
  return activeScope ? { ...activeScope } : null
}

export function clearActiveRuntimeTargetContext(): void {
  if (!activeScope) return
  activeScope = null
  contextRevision += 1
  for (const listener of [...listeners]) listener()
}

function assertTargetId(targetId: string): string {
  if (!TARGET_ID_PATTERN.test(targetId)) {
    throw new Error("Invalid runtime target id.")
  }
  return targetId
}
