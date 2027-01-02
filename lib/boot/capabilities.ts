export const BOOT_CAPABILITIES = [
  "core-chat",
  "plugin-runtime",
  "workflow-automation",
  "integrations",
  "knowledge-agents",
  "desktop-tools",
  "selection-toolbar-host",
] as const

export type BootCapability = (typeof BOOT_CAPABILITIES)[number]
export type BootProfile = "eager" | "main"

export interface BootDiagnosticsSnapshot {
  profile: BootProfile
  requested: BootCapability[]
  ready: BootCapability[]
  pending: BootCapability[]
}

interface PendingCapability {
  promise: Promise<void>
  resolveMounted: () => void
  reject: (error: Error) => void
}

const CAPABILITY_DEPENDENCIES: Partial<Record<BootCapability, readonly BootCapability[]>> = {
  "workflow-automation": ["plugin-runtime"],
  integrations: ["plugin-runtime"],
  "knowledge-agents": ["plugin-runtime"],
  "desktop-tools": ["plugin-runtime"],
  "selection-toolbar-host": ["desktop-tools"],
}

export function resolveBootProfile(
  nodeEnv: string | undefined,
  configured: string | undefined
): BootProfile {
  if (nodeEnv !== "development") return "eager"
  if (configured === undefined || configured === "main") return "main"
  return "eager"
}

let bootProfile = resolveBootProfile(
  process.env.NODE_ENV,
  process.env.NEXT_PUBLIC_COGNIA_BOOT_PROFILE
)
/**
 * Every start asks for the chat alone. `eager` asks for the rest by itself once
 * the first screen shows what it was opened for ({@link requestEveryBootCapability});
 * `main` leaves them to the routes and features that need them.
 */
let requested = initialRequests()
const ready = new Set<BootCapability>()
const pending = new Map<BootCapability, PendingCapability>()
const listeners = new Set<() => void>()
let snapshotVersion = 0

export function getBootProfile(): BootProfile {
  return bootProfile
}

export function isBootCapabilityRequested(capability: BootCapability): boolean {
  return requested.has(capability)
}

export function isBootCapabilityReady(capability: BootCapability): boolean {
  return ready.has(capability)
}

/** Bring up everything that is not up yet. Nobody waits for it, so nothing turns pending. */
export function requestEveryBootCapability(): void {
  const before = requested.size
  for (const capability of BOOT_CAPABILITIES) requested.add(capability)
  if (requested.size !== before) emitChange()
}

/**
 * Request a runtime capability and wait until it is ready: its initializer has
 * mounted AND every capability it depends on is ready. Requests are idempotent
 * and concurrent callers share one promise.
 *
 * Ready is one definition for the waiters, {@link isBootCapabilityReady} and
 * the diagnostics: a capability whose initializer mounted while a dependency
 * is still loading stays pending, and a second caller waits with the first.
 */
export function ensureBootCapability(capability: BootCapability): Promise<void> {
  const existing = pending.get(capability)
  if (existing) return existing.promise
  if (ready.has(capability)) return Promise.resolve()

  let resolveMounted!: () => void
  let reject!: (error: Error) => void
  const mounted = new Promise<void>((resolvePromise, rejectPromise) => {
    resolveMounted = resolvePromise
    reject = rejectPromise
  })
  // Install a temporary entry before recursing so dependency cycles cannot
  // create duplicate requests. The dependency map is intentionally acyclic.
  const entry: PendingCapability = { promise: mounted, resolveMounted, reject }
  pending.set(capability, entry)
  const dependencies = (CAPABILITY_DEPENDENCIES[capability] ?? []).map(ensureBootCapability)
  entry.promise = Promise.all([...dependencies, mounted]).then(() => {
    // A failure or a reset that replaced this request owns the state now.
    if (pending.get(capability) !== entry) return
    pending.delete(capability)
    ready.add(capability)
    emitChange()
  })
  void entry.promise.catch(() => {
    if (pending.get(capability) !== entry) return
    pending.delete(capability)
    requested.delete(capability)
    emitChange()
  })
  if (!requested.has(capability)) {
    requested.add(capability)
    emitChange()
  }
  return entry.promise
}

/**
 * The capability's initializer has mounted. It becomes ready now when its
 * dependencies already are, otherwise once they are: the eager profile mounts
 * every group together, so a group can report before `plugin-runtime` does.
 */
export function markBootCapabilityReady(capability: BootCapability): void {
  const entry = pending.get(capability)
  if (entry) {
    entry.resolveMounted()
    return
  }
  if (ready.has(capability)) return
  const dependencies = CAPABILITY_DEPENDENCIES[capability] ?? []
  if (dependencies.every((dependency) => ready.has(dependency))) {
    ready.add(capability)
    if (!requested.has(capability)) requested.add(capability)
    emitChange()
    return
  }
  void ensureBootCapability(capability).catch(() => undefined)
  pending.get(capability)?.resolveMounted()
}

export function invalidateBootCapability(capability: BootCapability): void {
  const previous = pending.get(capability)
  if (!ready.delete(capability) && !previous) return
  pending.delete(capability)
  previous?.reject(new DOMException(`${capability} owner changed`, "AbortError"))
  emitChange()
}

export function markBootCapabilityFailed(capability: BootCapability, error: unknown): void {
  ready.delete(capability)
  requested.delete(capability)
  const normalized = error instanceof Error ? error : new Error(String(error))
  pending.get(capability)?.reject(normalized)
  pending.delete(capability)
  emitChange()
}

export function subscribeBootCapabilities(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Stable scalar snapshot for useSyncExternalStore. */
export function getBootCapabilitySnapshot(): number {
  return snapshotVersion
}

export function getBootDiagnosticsSnapshot(): BootDiagnosticsSnapshot {
  return {
    profile: bootProfile,
    requested: BOOT_CAPABILITIES.filter((capability) => requested.has(capability)),
    ready: BOOT_CAPABILITIES.filter((capability) => ready.has(capability)),
    pending: BOOT_CAPABILITIES.filter((capability) => pending.has(capability)),
  }
}

function initialRequests(): Set<BootCapability> {
  return new Set(["core-chat"])
}

function emitChange(): void {
  snapshotVersion += 1
  publishBootDiagnostics()
  for (const listener of listeners) listener()
}

function publishBootDiagnostics(): void {
  if (process.env.NODE_ENV !== "development" || typeof window === "undefined") return
  ;(
    globalThis as typeof globalThis & {
      __COGNIA_BOOT_DIAGNOSTICS__?: BootDiagnosticsSnapshot
    }
  ).__COGNIA_BOOT_DIAGNOSTICS__ = getBootDiagnosticsSnapshot()
}

export function __resetBootCapabilitiesForTesting(profile: BootProfile): void {
  for (const entry of pending.values()) {
    entry.reject(new Error("Boot capability state reset for testing."))
  }
  pending.clear()
  ready.clear()
  bootProfile = profile
  requested = initialRequests()
  emitChange()
}

publishBootDiagnostics()
