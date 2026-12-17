/** Shared package-manager plans and foreground/background installation. */
import { spawn as nodeSpawn } from "node:child_process"
import { killTree } from "../../agent/run-shell"
import { resolveAgentSearchPath } from "../../runtime/external/agent-path"
import { sanitizeTerminalText } from "../render/terminal-block"

export type InstallMethodKind = "npm" | "pnpm" | "brew" | "curl" | "uv" | "managed" | "configure"

/**
 * Who owns the bytes an install method puts on disk.
 *
 * Each package-manager method is `user-managed`: a global `npm install -g`, a Homebrew
 * formula and a vendor `curl | sh` all install outside any root Cognia owns.
 * Cognia produces no receipt for them, cannot verify them afterwards, cannot
 * roll them back, and must never delete them. Saying so in the type is what
 * keeps the TUI from presenting them as equivalent to a managed install — they
 * are an explicit handoff to the user's own package manager.
 *
 * A `cognia-managed` method exists only where the runtime catalog carries a
 * fully pinned distribution (exact version plus an approved frozen lock, or an
 * https artifact with a checksum). Managed runtimes use a separate executor.
 */
export type InstallOwnership = "cognia-managed" | "user-managed"

export interface InstallMethod {
  kind: InstallMethodKind
  /** Who owns what this method installs. See {@link InstallOwnership}. */
  ownership: InstallOwnership
  /** Short label for the method, shown on the install choice (e.g. "npm"). */
  label: string
  /** The exact command line shown to the user before it runs. */
  display: string
  /** The executable actually spawned. */
  command: string
  args: string[]
  /** Bare commands that must ALL resolve before this method may be offered. */
  requires: string[]
}

export interface InstallPlan {
  /** The binary this plan installs (the command that was missing). */
  command: string
  /**
   * Catalog runtime this plan installs.
   *
   * Binds the TUI's offers to the same source the desktop governs, so a plan
   * cannot drift into installing something the catalog does not describe.
   * `undefined` only for prerequisites that are not agent runtimes at all.
   */
  runtimeId?: string
  /** Tool display name, used in the prompt ("Install Factory Droid?"). */
  name: string
  /** Install methods, most-preferred first. May be empty (docs-only agents). */
  methods: InstallMethod[]
  /** Where to read more when no method can run here. */
  docsUrl?: string
}

export const npm = (label: string, pkg: string): InstallMethod => ({
  kind: "npm",
  ownership: "user-managed",
  label: "npm",
  display: `npm install -g ${pkg}`,
  command: "npm",
  args: ["install", "-g", pkg],
  requires: ["npm"],
})

export const brew = (formula: string, opts?: { cask?: boolean }): InstallMethod => ({
  kind: "brew",
  ownership: "user-managed",
  label: "Homebrew",
  display: `brew install ${opts?.cask ? "--cask " : ""}${formula}`,
  command: "brew",
  args: ["install", ...(opts?.cask ? ["--cask"] : []), formula],
  requires: ["brew"],
})

/** A vendor curl installer. `shell` is the interpreter the official one-liner
 * pipes into; it is required alongside `curl` so the method is hidden when
 * either is absent. Enables `pipefail` for bash and downloads to a temp file
 * for POSIX sh so a failed curl never exits 0 through the pipe (P56). */
export const curl = (url: string, shell: "sh" | "bash", curlFlags = "-fsSL"): InstallMethod => {
  const pipeline = `curl ${curlFlags} ${url} | ${shell}`
  const args =
    shell === "bash"
      ? ["-o", "pipefail", "-c", pipeline]
      : [
          "-c",
          `set -e; tmp="$(mktemp)" && trap 'rm -f "$tmp"' EXIT && curl ${curlFlags} ${url} -o "$tmp" && sh "$tmp"`,
        ]
  return {
    kind: "curl",
    ownership: "user-managed",
    label: `${shell} installer`,
    display: pipeline,
    command: shell,
    args,
    requires: ["curl", shell],
  }
}

/**
 * The first method in `plan` whose prerequisite tools all resolve, or
 * `undefined` when nothing installable is available here (so the caller falls
 * back to the docs link). `commandExists` is the enriched resolver, injected.
 */
export async function pickInstallMethod(
  plan: InstallPlan,
  commandExists: (command: string) => Promise<boolean>
): Promise<InstallMethod | undefined> {
  for (const method of plan.methods) {
    const checks = await Promise.all(method.requires.map((tool) => commandExists(tool)))
    if (checks.every(Boolean)) return method
  }
  return undefined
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
