/** Running an approved install command from the TUI, in the foreground or the background. */
import { spawn as nodeSpawn } from "node:child_process"

import type { InstallMethod as CatalogInstallMethod } from "@/lib/ai/agent/external/config/install-methods"

import { killTree } from "../../agent/run-shell"
import { resolveAgentSearchPath } from "../../runtime/external/agent-path"
import { sanitizeTerminalText } from "../render/terminal-block"

/**
 * What the TUI can run for a tool. The kinds of the runtime catalog install
 * with the user's own tools, and what they install is the user's: Cognia keeps
 * no record of it and never removes it. `managed` is the installer Cognia
 * brings for one engine, and `configure` sets up a program already there.
 */
export type InstallMethod = CatalogInstallMethod<
  CatalogInstallMethod["kind"] | "managed" | "configure"
>

export interface InstallPlan {
  /** The binary this plan installs (the command that was missing). */
  command: string
  /** Catalog runtime this plan installs; absent for a tool that is not an engine. */
  runtimeId?: string
  /** Tool display name, used in the prompt ("Install Factory Droid?"). */
  name: string
  /** Install methods, most-preferred first. May be empty (docs-only agents). */
  methods: InstallMethod[]
  /** Where to read more when no method can run here. */
  docsUrl?: string
}

export interface ToolInstallDeps {
  /** Interactive setup must own the terminal and stay in the foreground. */
  interactive?: boolean
  method: InstallMethod
  /** Streamed a line at a time as the installer writes to stdout/stderr. */
  onLine?: (line: string) => void
  /** Injectable for tests; defaults to `child_process.spawn`. */
  spawnFn?: typeof nodeSpawn
  /** Injectable env; defaults to the ambient env with an enriched PATH so
   * `npm` / `brew` / `curl` resolve from a minimal launching environment. */
  env?: NodeJS.ProcessEnv
  cwd?: string
  /** Cancels the installer and its subprocess tree. */
  signal?: AbortSignal
  /** Process-tree termination seam for tests. */
  killProcessTree?: (child: ReturnType<typeof nodeSpawn>) => void
}

export interface RunInstallResult {
  ok: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
}

function hasProcessGroup(pid: number): boolean {
  try {
    return process.kill(-pid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export async function runToolInstall(deps: ToolInstallDeps): Promise<RunInstallResult> {
  if (deps.signal?.aborted) return { ok: false, exitCode: null, signal: "SIGTERM" }
  const spawn = deps.spawnFn ?? nodeSpawn
  const env = deps.env ?? { ...process.env, PATH: resolveAgentSearchPath() }
  const detached = !deps.interactive && process.platform !== "win32"
  return await new Promise<RunInstallResult>((resolve) => {
    let settled = false
    let escalation: ReturnType<typeof setTimeout> | undefined
    let leaderExit: RunInstallResult | undefined
    const pending: Array<() => void> = []
    const emit = (line: string) => deps.onLine?.(sanitizeTerminalText(line.slice(-4096)))
    const done = (result: RunInstallResult): void => {
      if (settled) return
      settled = true
      if (escalation) clearTimeout(escalation)
      for (const flush of pending) flush()
      resolve(result)
    }
    let child
    try {
      child = spawn(deps.method.command, deps.method.args, {
        env,
        ...(deps.cwd ? { cwd: deps.cwd } : {}),
        stdio: deps.interactive ? "inherit" : ["ignore", "pipe", "pipe"],
        detached,
      })
    } catch (error) {
      emit(error instanceof Error ? error.message : String(error))
      done({ ok: false, exitCode: null, signal: null })
      return
    }
    const terminate = (): void => {
      try {
        if (deps.killProcessTree) deps.killProcessTree(child)
        else {
          const kill = (signal: NodeJS.Signals) => {
            if (deps.interactive) child.kill(signal)
            else killTree(child, signal)
          }
          escalation = setTimeout(() => {
            escalation = undefined
            kill("SIGKILL")
            if (leaderExit) done(leaderExit)
          }, 2000)
          escalation.unref?.()
          kill("SIGTERM")
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          emit(error instanceof Error ? error.message : String(error))
        }
      }
    }
    if (deps.signal?.aborted) terminate()
    else deps.signal?.addEventListener("abort", terminate, { once: true })
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue
      // Some package managers use carriage returns or never end a line.
      // Bound the unfinished tail as well as the visible progress history.
      let tail = ""
      const flush = () => {
        if (tail) emit(tail)
        tail = ""
      }
      pending.push(flush)
      stream
        .setEncoding("utf8")
        .on("data", (chunk: string) => {
          if (settled) return
          const lines = (tail + chunk).split(/[\r\n]+/)
          tail = lines.pop()!.slice(-4096)
          for (const line of lines) if (line) emit(line)
        })
        .once("end", flush)
    }
    child.once("error", (error) => {
      deps.signal?.removeEventListener("abort", terminate)
      emit(error instanceof Error ? error.message : String(error))
      done({ ok: false, exitCode: null, signal: null })
    })
    child.once("exit", (code, signal) => {
      deps.signal?.removeEventListener("abort", terminate)
      const result = { ok: !deps.signal?.aborted && code === 0, exitCode: code, signal }
      // A shell can exit on SIGTERM while its workers are still installing.
      // Hold the install lock and the event loop through group escalation.
      if (escalation && detached && child.pid && hasProcessGroup(child.pid)) {
        leaderExit = result
        escalation.ref?.()
        return
      }
      done(result)
    })
  })
}
