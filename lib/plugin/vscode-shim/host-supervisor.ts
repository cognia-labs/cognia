/**
 * Supervised restart for VS Code extension hosts.
 *
 * Each extension runs in its own Node host. When one exits unexpectedly the
 * Rust side drops it from its table and reports `host:exited`; this decides
 * whether and when to bring it back, through the plugin manager's normal
 * lifecycle (a fresh generation, a fresh activation). An attempt succeeds only
 * when a host reported its start and is still up when the attempt ends; it
 * stops counting once the plugin is no longer meant to run.
 *
 * Policy, as the LSP service uses for language servers: wait 1 s·2ⁿ (capped
 * at 30 s) before restart n, give up after {@link MAX_RESTARTS}, and forget
 * earlier crashes once a host has stayed up for {@link STABLE_UPTIME_MS}. A
 * host that gives up is `crashed`: the plugin is marked errored with the
 * reason, which is what the plugin list shows, and it stays down until the
 * user enables it again.
 */

export const RESTART_BASE_MS = 1_000
export const RESTART_CAP_MS = 30_000
export const MAX_RESTARTS = 5
export const STABLE_UPTIME_MS = 5 * 60_000

export type VscodeHostStatus = "running" | "restarting" | "crashed"

export interface VscodeHostExit {
  code: number | null
  signal: number | null
  intentional: boolean
}

export interface VscodeHostState {
  status: VscodeHostStatus
  /** Restarts since the host last stayed up for `STABLE_UPTIME_MS`. */
  restarts: number
  lastExit?: VscodeHostExit
  /** When the pending restart runs (`restarting` only). */
  nextAttemptAt?: number
}

/**
 * How a restart attempt left the plugin. `stopped`: it is no longer meant to
 * run now (disabled, uninstalled, suspended or waiting for a dependency), so
 * whatever starts it next starts a new history.
 */
export type RestartOutcome = "enabled" | "failed" | "stopped"

export interface HostSupervisorDependencies {
  restart(pluginId: string): Promise<RestartOutcome>
  /** Mark the plugin errored (`null` clears it). */
  setError(pluginId: string, message: string | null): void
  /** Clean up stale extension registrations after restart exhaustion. */
  onCrashed?(pluginId: string): void
  now(): number
  setTimer(callback: () => void, delayMs: number): unknown
  clearTimer(handle: unknown): void
}

export function restartDelay(attempt: number): number {
  return Math.min(RESTART_BASE_MS * 2 ** attempt, RESTART_CAP_MS)
}

export function describeExit(exit: VscodeHostExit): string {
  if (exit.signal !== null) return `signal ${exit.signal}`
  return exit.code === null ? "an unknown status" : `code ${exit.code}`
}

const UNKNOWN_EXIT: VscodeHostExit = { code: null, signal: null, intentional: false }

export function createHostSupervisor(deps: HostSupervisorDependencies) {
  type Tracked = VscodeHostState & { startedAt?: number; timer?: unknown }
  const states = new Map<string, Tracked>()
  /** Restarts in flight; `reset` and `dispose` abandon them. */
  const attempts = new Map<string, symbol>()
  const listeners = new Set<() => void>()
  const changed = () => {
    for (const listener of listeners) listener()
  }

  /** Count one failed run and either schedule the next restart or give up. */
  function fail(pluginId: string, exit: VscodeHostExit, restarts: number): void {
    if (restarts >= MAX_RESTARTS) {
      states.set(pluginId, { status: "crashed", restarts, lastExit: exit })
      deps.onCrashed?.(pluginId)
      deps.setError(
        pluginId,
        `The VS Code extension host stopped with ${describeExit(exit)} and was restarted ${MAX_RESTARTS} times; it stays stopped until the plugin is enabled again.`
      )
      changed()
      return
    }
    const delay = restartDelay(restarts)
    const timer = deps.setTimer(() => {
      void restart(pluginId, restarts + 1)
    }, delay)
    states.set(pluginId, {
      status: "restarting",
      restarts: restarts + 1,
      lastExit: exit,
      nextAttemptAt: deps.now() + delay,
      timer,
    })
    changed()
  }

  /** Run restart number `restarts` and judge it by the host it leaves behind. */
  async function restart(pluginId: string, restarts: number): Promise<void> {
    const attempt = Symbol(pluginId)
    attempts.set(pluginId, attempt)
    const outcome = await deps.restart(pluginId).catch((): RestartOutcome => "failed")
    if (attempts.get(pluginId) !== attempt) return
    attempts.delete(pluginId)
    if (outcome === "stopped") {
      states.delete(pluginId)
      changed()
      return
    }
    const state = states.get(pluginId)
    if (outcome === "enabled" && state?.status === "running") return
    fail(pluginId, state?.lastExit ?? UNKNOWN_EXIT, restarts)
  }

  return {
    /** A host is up: record when, so a long-lived one earns a clean slate. */
    onStarted(pluginId: string): void {
      const previous = states.get(pluginId)
      if (previous?.timer !== undefined) deps.clearTimer(previous.timer)
      // Only a supervised restart carries the crash count on. Any other start
      // is the user's or the manager's, and begins a new history.
      const supervised = attempts.has(pluginId)
      states.set(pluginId, {
        status: "running",
        restarts: supervised ? (previous?.restarts ?? 0) : 0,
        lastExit: supervised ? previous?.lastExit : undefined,
        startedAt: deps.now(),
      })
      deps.setError(pluginId, null)
      changed()
    },

    onExited(pluginId: string, exit: VscodeHostExit): void {
      const previous = states.get(pluginId)
      if (attempts.has(pluginId)) {
        // The attempt decides once it ends: a failed activation stops its own
        // host, and a crash meanwhile is this attempt's failure, not another.
        states.set(pluginId, {
          status: "restarting",
          restarts: previous?.restarts ?? 0,
          lastExit: exit.intentional ? previous?.lastExit : exit,
        })
        changed()
        return
      }
      if (exit.intentional) {
        // Unload, disable or replacement: not a crash, nothing to restart.
        if (previous?.timer !== undefined) deps.clearTimer(previous.timer)
        states.delete(pluginId)
        changed()
        return
      }
      // Already handling this host's crash, or given up on it.
      if (previous?.status === "restarting" || previous?.status === "crashed") return
      const stable =
        previous?.startedAt !== undefined && deps.now() - previous.startedAt >= STABLE_UPTIME_MS
      fail(pluginId, exit, stable ? 0 : (previous?.restarts ?? 0))
    },

    state(pluginId: string): VscodeHostState | undefined {
      const state = states.get(pluginId)
      if (!state) return undefined
      const { startedAt: _startedAt, timer: _timer, ...visible } = state
      return visible
    },

    /** The plugin is gone: forget its crash history and any pending restart. */
    reset(pluginId: string): void {
      const state = states.get(pluginId)
      if (state?.timer !== undefined) deps.clearTimer(state.timer)
      attempts.delete(pluginId)
      states.delete(pluginId)
      changed()
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    dispose(): void {
      for (const state of states.values()) {
        if (state.timer !== undefined) deps.clearTimer(state.timer)
      }
      attempts.clear()
      states.clear()
      listeners.clear()
    },
  }
}

export type HostSupervisor = ReturnType<typeof createHostSupervisor>

let defaultSupervisor: HostSupervisor | null = null

/**
 * Bring a crashed host's plugin back through the manager. The durable intent
 * decides whether it should run, not the status: a failed attempt leaves the
 * status at `error`, which a plain reload would only unload.
 */
async function restartVscodePlugin(pluginId: string): Promise<RestartOutcome> {
  const { getPluginManager } = await import("@/lib/plugin/core/manager")
  const { usePluginStore } = await import("@/stores/plugin-runtime/plugin-store")
  const manager = getPluginManager()
  const status = () => usePluginStore.getState().plugins[pluginId]?.status
  const wanted = async () => {
    const current = status()
    if (!current || current === "suspended" || current === "disabled") return false
    const { intent, actual } = await manager.getPluginLifecycleState(pluginId)
    return intent !== "disabled" && actual !== "waiting"
  }
  if (!(await wanted())) return "stopped"
  try {
    if (status() === "enabled") await manager.reloadPlugin(pluginId, "vscode-host-crash")
    else await manager.enablePlugin(pluginId, "vscode-host-crash")
  } catch {
    // The manager has recorded and reported the failure; only its outcome matters here.
  }
  if (!(await wanted())) return "stopped"
  return status() === "enabled" ? "enabled" : "failed"
}

/**
 * The app's supervisor: restarts go through the plugin manager, and giving up
 * marks the plugin errored in the plugin store. Both are imported lazily so
 * this module stays free of the manager's import graph.
 */
export function getVscodeHostSupervisor(): HostSupervisor {
  defaultSupervisor ??= createHostSupervisor({
    restart: restartVscodePlugin,
    setError: (pluginId, message) => {
      void import("@/stores/plugin-runtime/plugin-store").then(({ usePluginStore }) => {
        if (usePluginStore.getState().plugins[pluginId]) {
          usePluginStore.getState().setPluginError(pluginId, message)
        }
      })
    },
    onCrashed: (pluginId) => {
      void import("./monaco-bridge")
        .then(({ unregisterByExtension }) => unregisterByExtension(pluginId))
        .catch(() => undefined)
      void import("./webview-handlers")
        .then(({ clearVscodeWebviewsForPlugin }) => clearVscodeWebviewsForPlugin(pluginId))
        .catch(() => undefined)
    },
    now: () => Date.now(),
    setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  })
  return defaultSupervisor
}
