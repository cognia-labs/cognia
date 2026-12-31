/**
 * What happens when the host of the language servers is gone.
 *
 * The local host is no plugin, so the supervisor of the extension hosts finds
 * nothing to restart for it when it crashes. Everything it ran is gone with it:
 * the language servers of the editor and the processes of the managed IDE. This
 * brings the host back with the same waits and the same limit as an extension
 * host, and tells whoever keeps a process in it.
 *
 * A paired Host does not report the end of the host it runs for this device. It
 * shows when the next request finds none, and that request starts a new one.
 */

import { loggers } from "@cognia/logging"
import { getRemoteLspTransport } from "@/lib/lsp/host-transport"
import {
  createHostSupervisor,
  getVscodeHostSupervisor,
  type HostSupervisorDependencies,
  type VscodeHostExit,
} from "@/lib/plugin/vscode-shim/host-supervisor"
import {
  invokeActiveLspHost,
  LSP_TAURI_CHANNEL_ID,
  onRemoteLspHostMissing,
} from "./lsp-client-adapter-tauri"

const log = loggers.plugin.child("lsp-host-recovery")

/** Every keystroke is a request, so a host that keeps ending is not started for each. */
const REMOTE_RESTART_INTERVAL_MS = 30_000

/** Calls `listener` for every crash of the local language-server host. */
export function onLspHostCrash(listener: (exit: VscodeHostExit) => void): () => void {
  const hosts = getVscodeHostSupervisor()
  let seen = hosts.state(LSP_TAURI_CHANNEL_ID)?.lastExit
  return hosts.subscribe(() => {
    const exit = hosts.state(LSP_TAURI_CHANNEL_ID)?.lastExit
    if (!exit || exit === seen) return
    seen = exit
    listener(exit)
  })
}

/** Starts the host again and its editor servers with it; false when it does not answer. */
async function restartLspHost(): Promise<boolean> {
  const { ensureEditorLspRuntime } = await import("@/lib/lsp/ensure-editor-lsp-runtime")
  await ensureEditorLspRuntime({}, true)
  return invokeActiveLspHost(LSP_TAURI_CHANNEL_ID, "lsp:status", {}).then(
    () => true,
    () => false
  )
}

/** Keeps the language-server host running until the returned function is called. */
export function superviseLspHost(
  restart: () => Promise<boolean> = restartLspHost,
  timers: Pick<HostSupervisorDependencies, "now" | "setTimer" | "clearTimer"> = {
    now: () => Date.now(),
    setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  }
): () => void {
  const supervisor = createHostSupervisor({
    ...timers,
    restart: async (id) => {
      // A paired Host runs the language servers now. Coming back to this one
      // starts it again.
      if (getRemoteLspTransport()) return "stopped"
      if (!(await restart())) return "failed"
      supervisor.onStarted(id)
      return "enabled"
    },
    setError: (_id, message) => {
      if (message) log.error("the language-server host stays stopped", { reason: message })
    },
  })
  const unsubscribe = onLspHostCrash((exit) => supervisor.onExited(LSP_TAURI_CHANNEL_ID, exit))
  let remoteRestart: { host: ReturnType<typeof getRemoteLspTransport>; at: number } | null = null
  const unsubscribeRemote = onRemoteLspHostMissing(() => {
    const host = getRemoteLspTransport()
    const now = timers.now()
    const recent = remoteRestart && now - remoteRestart.at < REMOTE_RESTART_INTERVAL_MS
    if (recent && remoteRestart?.host === host) return
    remoteRestart = { host, at: now }
    void restart().catch((error: unknown) => {
      log.warn("the paired Host did not start its language-server host again", { error })
    })
  })
  return () => {
    unsubscribe()
    unsubscribeRemote()
    supervisor.dispose()
  }
}
