/**
 * "Is whoever owns this still alive?", answered by a Web Lock.
 *
 * An owner holds a lock named after itself. Every same-origin webview shares the
 * lock manager, and the browser releases a lock when its document or process
 * goes away, however it went: a reload, a quit, a crash. A claim nobody holds
 * therefore proves the owner is gone, which a timestamp can only guess at.
 */

export interface OwnershipClaims {
  /** Claim `id`; resolves once held, with its release. */
  hold(id: string): Promise<() => void>
  /** The ids some live document claims, or `null` when this host cannot tell. */
  held(): Promise<ReadonlySet<string> | null>
}

export interface LockManagerLike {
  request(name: string, callback: () => Promise<void>): Promise<void>
  query(): Promise<{ held?: { name?: string }[] }>
}

/** The lock manager of this host. Node has one too, seen by its own process only. */
export function hostLockManager(): LockManagerLike | undefined {
  const nav = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator
  return nav?.locks && typeof nav.locks.request === "function" ? nav.locks : undefined
}

/** A real browser window, not the headless Node backend's bare `window` shim. */
export function hasBrowserWindow(): boolean {
  const win = (globalThis as { window?: { addEventListener?: unknown } }).window
  return (
    typeof win !== "undefined" &&
    typeof win.addEventListener === "function" &&
    typeof (globalThis as { document?: unknown }).document !== "undefined"
  )
}

/** Claims under `prefix`, shared by every webview of `locks`. */
export function webLockClaims(locks: LockManagerLike, prefix: string): OwnershipClaims {
  return {
    hold: (id) =>
      new Promise((resolveHeld, rejectHeld) => {
        let release!: () => void
        const released = new Promise<void>((resolve) => (release = resolve))
        locks
          .request(`${prefix}${id}`, async () => {
            resolveHeld(release)
            await released
          })
          .catch(rejectHeld)
      }),
    held: async () => {
      const snapshot = await locks.query()
      const ids = new Set<string>()
      for (const lock of snapshot.held ?? []) {
        if (lock.name?.startsWith(prefix)) ids.add(lock.name.slice(prefix.length))
      }
      return ids
    },
  }
}
