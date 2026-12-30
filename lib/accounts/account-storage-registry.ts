/**
 * Process-local lifecycle registry for per-account browser storage stores.
 *
 * Breaks the static fan-out hub where `stores/account/account-store.ts`
 * eagerly imported every domain store (plugin, artifact, agent-team,
 * project-editor, notifications), pulling their full dependency graphs into
 * `app-frame` and every module that reads account state.
 *
 * Domain stores register themselves when loaded. If an account is already
 * unlocked at registration time, `activate` runs immediately so lazy-loaded
 * stores hydrate the active account without missing earlier transitions.
 * `purgeAccountStorageLifecycles` also sweeps known per-account localStorage
 * key prefixes directly so deleting an account cleans up even unloaded stores.
 */

export interface AccountStorageLifecycle {
  id: string
  activate?: (localAccountId: string) => void
  clear?: () => void
  purge?: (localAccountId: string) => void
}

const lifecycles = new Map<string, AccountStorageLifecycle>()
let activeAccountId: string | null = null
let lifecycleState: "uninitialized" | "active" | "cleared" = "uninitialized"

export function activeAccountStorageKey(baseKey: string): string | undefined {
  if (lifecycleState === "cleared") return undefined
  return activeAccountId === null ? baseKey : `${baseKey}:${activeAccountId}`
}

export function registerAccountStorageLifecycle(lifecycle: AccountStorageLifecycle): () => void {
  lifecycles.set(lifecycle.id, lifecycle)
  if (lifecycleState === "active" && activeAccountId !== null) {
    lifecycle.activate?.(activeAccountId)
  } else if (lifecycleState === "cleared") {
    // A store lazy-loaded after sign-out/lock must fail closed immediately
    // rather than falling back to unscoped legacy keys (audit A07).
    lifecycle.clear?.()
  }
  return () => {
    if (lifecycles.get(lifecycle.id) === lifecycle) {
      lifecycles.delete(lifecycle.id)
    }
  }
}

export function activateAccountStorageLifecycles(localAccountId: string): void {
  activeAccountId = localAccountId
  lifecycleState = "active"
  for (const lifecycle of lifecycles.values()) {
    lifecycle.activate?.(localAccountId)
  }
}

export function activateAccountStorageLifecycle(id: string, localAccountId: string): void {
  activeAccountId = localAccountId
  lifecycleState = "active"
  lifecycles.get(id)?.activate?.(localAccountId)
}

export function clearAccountStorageLifecycles(): void {
  activeAccountId = null
  lifecycleState = "cleared"
  for (const lifecycle of lifecycles.values()) {
    lifecycle.clear?.()
  }
}

export function purgeAccountStorageLifecycles(localAccountId: string): void {
  for (const lifecycle of lifecycles.values()) {
    lifecycle.purge?.(localAccountId)
  }
  if (typeof window === "undefined") return
  const exactAccountKeys = new Set([
    `cognia-artifacts:${localAccountId}`,
    `cognia-agent-teams:${localAccountId}`,
    `cognia-project-editor-sessions:${localAccountId}`,
  ])
  const prefixes = [
    `cognia-account-${localAccountId}:`,
    `cognia-artifacts:${localAccountId}:`,
    `cognia-agent-teams:${localAccountId}:`,
    `cognia-project-editor-sessions:${localAccountId}:`,
    `cognia:plugin:account-storage:${encodeURIComponent(localAccountId)}:`,
    `cognia-reset-pending:${localAccountId}:`,
  ]
  const legacyExactKeys = new Set([
    "cognia.globalSearch.recentQueries",
    "cognia.globalSearch.recentItems",
  ])
  try {
    const storage = window.localStorage
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index)
      if (
        key &&
        (exactAccountKeys.has(key) ||
          prefixes.some((prefix) => key.startsWith(prefix)) ||
          legacyExactKeys.has(key))
      ) {
        storage.removeItem(key)
      }
    }
  } catch {
    // Storage may be denied when cookies are blocked.
  }
}

/** Test-only — reset active account tracking (preserves or clears registrations). */
export function __resetAccountStorageRegistryForTesting(clearRegistrations = false): void {
  activeAccountId = null
  lifecycleState = "uninitialized"
  if (clearRegistrations) lifecycles.clear()
}
