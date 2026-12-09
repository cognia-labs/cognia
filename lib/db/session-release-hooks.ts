/**
 * Lightweight dependency-inversion hook registry for session teardown.
 *
 * Keeps `lib/db/sessions.ts` free of upward imports into runtime layers
 * (such as `lib/sandbox/session-runtime.ts`, which pulls in account/plugin
 * graphs into hundreds of dynamic `import("@/lib/db/sessions")` chunks).
 */

export type SessionReleaseHook = (sessionId: string) => Promise<void> | void

const releaseHooks = new Set<SessionReleaseHook>()

export function registerSessionReleaseHook(hook: SessionReleaseHook): () => void {
  releaseHooks.add(hook)
  return () => {
    releaseHooks.delete(hook)
  }
}

export async function runSessionReleaseHooks(sessionId: string): Promise<void> {
  for (const hook of releaseHooks) {
    await hook(sessionId)
  }
}

/** Test-only — clear all registered session release hooks. */
export function __resetSessionReleaseHooksForTesting(): void {
  releaseHooks.clear()
}
