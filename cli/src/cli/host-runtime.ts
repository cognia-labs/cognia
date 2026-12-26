/**
 * What a command needs before it loads the shared app code: the IndexedDB
 * globals, React's build mode, the vector adapters and the local external-agent
 * host.
 *
 * It costs most of a second. `run` and `worker` call it once they know there is
 * something to do, so a missing prompt or a status query answers without it.
 * Every other command that needs it gets it from the entry (see
 * `commandNeeds`).
 */
import { loadCliReactRuntime, withCliProductionEnvironment } from "./entry-runtime"

export interface HostRuntimeOptions {
  /** Let shared code start external agents in this process. Default true. */
  externalAgents?: boolean
}

let started: Promise<void> | undefined

/** Prepare the process once. Later calls join the first one. */
export function startHostRuntime(options: HostRuntimeOptions = {}): Promise<void> {
  return (started ??= withCliProductionEnvironment(async () => {
    // React's build mode is decided by whichever module evaluates it first;
    // decide it here, under the production default, for every lazy command.
    // `serve` renders no UI but still loads React (every zustand store imports
    // `zustand/react`), so it needs the production build pinned as much as any.
    await loadCliReactRuntime()

    // Before anything from `@/lib`: this process owns a process table and
    // nothing in the shared graph can tell by looking. Without the marker the
    // external-agent process plane refuses every stdio agent with "the desktop
    // app, or a paired Host". See ../runtime/cli-host-marker.
    const { markCliHostProcess } = await import("../runtime/cli-host-marker")
    markCliHostProcess()

    // Installs a synchronous IndexedDB on the global before any `@/lib` module
    // (and the eager Dexie databases they construct at import) is evaluated.
    // See ../db/install-indexeddb.
    await import("../db/install-indexeddb")
    const { installVectorRuntimeAdapters } = await import("@/lib/vector/runtime-adapters")
    installVectorRuntimeAdapters()
    // The shared external-agent code reaches this process's own process table,
    // PTY terminals and hook policy through the host installed here (ADR-0217).
    if (options.externalAgents !== false) {
      const { installCliExternalAgentHost } = await import("../runtime/external/host-branch")
      installCliExternalAgentHost()
    }
  }))
}

/** Close what a command opened in the runtime. Nothing to do when none started. */
export async function stopHostRuntime(): Promise<void> {
  if (!started) return
  const { closeCliCodeSearch } = await import("../runtime/code-search-backend")
  closeCliCodeSearch()
}
