// static-export-exempt: CLI and sidecar hook runner. Renderer adapters import the leaf modules directly.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process"

import { firstNonEmptyLine, parseZeroExitOutput } from "./decision"
import type { HookTimings } from "./entry-audit"
import { hookFailure } from "./failure"
import { errorMessage, type HookOutcome } from "./types"

/** The part of `child_process.spawn` the runner uses; injected in tests. */
export type HookSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess

export const DEFAULT_HOOK_TIMEOUT_SECS = 5
export const HOOK_TIMEOUT_CAP_SECS = 30
/** Env flag stamped on hook command subprocesses to prevent Fleet forwarder re-entry. */
export const HOOK_RUNNER_ENV = "COGNIA_HOOK_RUNNER"
/**
 * An `async: true` command's deadline, its default and its cap: Claude Code's
 * command default. Claude Code never times a background hook out; this runner
 * ends one here rather than letting it run forever.
 */
export const ASYNC_HOOK_TIMEOUT_SECS = 600

function configuredSecs(configured: unknown): number | undefined {
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? configured
    : undefined
}

/** A handler's effective timeout: its own `timeout` (seconds), capped. */
export function hookTimeoutMs(configured: unknown): number {
  return (
    Math.min(configuredSecs(configured) ?? DEFAULT_HOOK_TIMEOUT_SECS, HOOK_TIMEOUT_CAP_SECS) * 1000
  )
}

/** An `async: true` command's deadline: its own `timeout` (seconds), capped at 600 s. */
export function asyncHookTimeoutMs(configured: unknown): number {
  return (
    Math.min(configuredSecs(configured) ?? ASYNC_HOOK_TIMEOUT_SECS, ASYNC_HOOK_TIMEOUT_SECS) * 1000
  )
}

/**
 * How one command runs: through the platform shell, or — when a sandbox
 * launcher is given — as `/bin/sh -c` inside it.
 */
export function hookCommandLaunch(
  command: string,
  launcher?: readonly string[]
): { command: string; args: string[]; shell: boolean } {
  return launcher?.length
    ? {
        command: launcher[0]!,
        args: [...launcher.slice(1), "/bin/sh", "-c", command],
        shell: false,
      }
    : { command, args: [], shell: true }
}

/** How a finished command process ended. */
export interface CommandExit {
  code: number | null
  signal?: string | null
  stdout: string
  stderr: string
}

/**
 * Map a finished command to its outcome (Claude Code's exit-code contract):
 *   0 → parse stdout (JSON decision, or plain text as context)
 *   2 → block, the first line of stderr (then stdout) as the reason
 *   other → a failure naming the code and the first line of stderr
 *   killed by a signal → a crash naming the signal
 */
export function outcomeFromExit(exit: CommandExit): HookOutcome {
  if (exit.code === 2) {
    return {
      block:
        firstNonEmptyLine(exit.stderr) ??
        firstNonEmptyLine(exit.stdout) ??
        "hook denied (no message)",
    }
  }
  if (exit.code === 0) return parseZeroExitOutput(exit.stdout)
  if (exit.code === null) {
    return hookFailure.crash(`killed by ${exit.signal ?? "a signal"}`)
  }
  return hookFailure.exit(exit.code, firstNonEmptyLine(exit.stderr))
}

export interface RunCommandOptions {
  timings?: HookTimings
  /** The handler's configured `timeout`, in seconds. */
  timeout?: unknown
  payloadJson: string
  signal?: AbortSignal
  /** The session's working directory, not the runner's own. */
  cwd?: string
  /** Run inside this sandbox launcher (argv prefix) instead of the shell. */
  launcher?: readonly string[]
  spawn?: HookSpawn
  platform?: NodeJS.Platform
}

/**
 * End a command and everything it started. Killing only the child ends
 * the shell `shell: true` spawns, and the hook's own processes would go on to
 * finish their side effects after the deadline. On POSIX the command leads its
 * own process group (it is spawned `detached`), so the whole group is
 * stopped and then gets SIGKILL; on Windows `taskkill /T` ends the tree. A
 * child from an injected spawn (a test double) is only asked to stop: its pid
 * is not a real group.
 *
 * Stopped first because a group signal reaches its members one at a time: a
 * subshell whose `sleep` the SIGKILL reached first wakes from its wait and
 * can write a file before the signal reaches it (reproduced on macOS with
 * piped output, 4 runs in 12). A stopped process does not wake when its
 * child dies, and SIGKILL ends it stopped.
 */
function killTree(
  child: ChildProcess,
  injected: HookSpawn | undefined,
  platform: NodeJS.Platform
): void {
  try {
    if (platform === "win32" && child.pid) {
      const args = ["/pid", String(child.pid), "/T", "/F"]
      const options: SpawnOptions = { windowsHide: true, stdio: "ignore" }
      const killer = injected
        ? injected("taskkill", args, options)
        : nodeSpawn("taskkill", args, options)
      killer.on("error", () => {})
    } else if ((!injected || injected === nodeSpawn) && child.pid) {
      try {
        process.kill(-child.pid, "SIGSTOP")
        process.kill(-child.pid, "SIGKILL")
      } catch {
        // The group is already gone; the child, if not, still gets killed.
        child.kill("SIGKILL")
      }
    } else {
      child.kill()
    }
  } catch {
    // best-effort
  }
}

/**
 * Run one `command` handler with the payload on stdin and map how it ended
 * (see {@link outcomeFromExit}). Never rejects: every way of not finishing —
 * a spawn error, a timeout, a cancellation — is a named failure outcome.
 */
export function runCommandHandler(command: string, opts: RunCommandOptions): Promise<HookOutcome> {
  const platform = opts.platform ?? process.platform
  const timeoutMs = hookTimeoutMs(opts.timeout)
  // A run cancelled before it started starts nothing.
  if (opts.signal?.aborted) return Promise.resolve(hookFailure.aborted())

  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      // `shell: true` runs the string through the platform shell (`cmd /d /s
      // /c` on Windows, `/bin/sh -c` on POSIX) so pipes, quoting and `$VAR`
      // behave as the user wrote them, without Node's per-argument quoting.
      const launch = hookCommandLaunch(command, opts.launcher)
      const options: SpawnOptions = {
        shell: launch.shell,
        windowsHide: true,
        // Its own process group on POSIX, so a deadline ends what it started.
        detached: platform !== "win32",
        env: { ...process.env, [HOOK_RUNNER_ENV]: "1" },
        ...(typeof opts.cwd === "string" && opts.cwd ? { cwd: opts.cwd } : {}),
      }
      const start = opts.timings && performance.now()
      child = opts.spawn
        ? opts.spawn(launch.command, launch.args, options)
        : nodeSpawn(launch.command, launch.args, options)
      if (opts.timings && start !== undefined) opts.timings.spawnMs = performance.now() - start
    } catch (e) {
      resolve(hookFailure.notStarted(errorMessage(e)))
      return
    }

    // Pipe chunks can split a multibyte character. Each stream has its own byte boundary.
    const out = new TextDecoder()
    const err = new TextDecoder()
    let stdout = ""
    let stderr = ""
    let settled = false
    const signal = opts.signal

    const finish = (outcome: HookOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
      resolve(outcome)
    }
    const onAbort = () => {
      finish(hookFailure.aborted())
      killTree(child, opts.spawn, platform)
    }
    const timer = setTimeout(() => {
      finish(hookFailure.timeout(timeoutMs))
      killTree(child, opts.spawn, platform)
    }, timeoutMs)

    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener?.("abort", onAbort, { once: true })
    }

    child.stdout?.on("data", (d) => {
      stdout += typeof d === "string" ? d : out.decode(d, { stream: true })
    })
    child.stderr?.on("data", (d) => {
      stderr += typeof d === "string" ? d : err.decode(d, { stream: true })
    })
    child.on("error", (e) => {
      // `error` before any output means the process never started.
      finish(
        child.pid === undefined
          ? hookFailure.notStarted(errorMessage(e))
          : hookFailure.crash(errorMessage(e))
      )
    })
    child.on("close", (code, closeSignal) => {
      stdout += out.decode()
      stderr += err.decode()
      finish(outcomeFromExit({ code, signal: closeSignal, stdout, stderr }))
    })

    // A hook that exits without reading stdin (very common) fails the write
    // ASYNCHRONOUSLY with EPIPE on the stdin stream — not on the child, and
    // not in the try below. Unhandled, it would crash the runner.
    child.stdin?.on("error", () => {})
    try {
      child.stdin?.write(opts.payloadJson)
      child.stdin?.end()
    } catch {
      // the child may have exited early; close/error resolves us.
    }
  })
}

export interface RunDetachedOptions {
  timings?: HookTimings
  payloadJson: string
  signal?: AbortSignal
  /** The handler's configured `timeout`, in seconds ({@link asyncHookTimeoutMs}). */
  timeout?: unknown
  cwd?: string
  spawn?: HookSpawn
  platform?: NodeJS.Platform
  /** A post-spawn failure, for diagnostics only — never a decision. */
  onFailure?: (message: string) => void
  /** The command group ended or the command never started. */
  onSettled?: () => void
}

/**
 * Run one `async: true` command handler — fire-and-forget. The payload is
 * still piped on stdin, but the child is spawned detached, never awaited, and
 * its output is discarded, so it can neither block nor inject context, and it
 * may outlive the turn it fired on. It may not outlive its own deadline: past
 * it, the command and everything it started end, and the end is reported as a
 * timeout. The deadline holds while this runner lives; it does not keep the
 * runner alive.
 *
 * Returns at once: `{}` on a successful spawn, a spawn failure otherwise.
 */
export function runCommandDetached(command: string, opts: RunDetachedOptions): HookOutcome {
  if (opts.signal?.aborted) {
    opts.onSettled?.()
    return hookFailure.aborted()
  }
  const platform = opts.platform ?? process.platform
  const deadlineMs = asyncHookTimeoutMs(opts.timeout)
  let child: ChildProcess
  try {
    const options: SpawnOptions = {
      shell: true,
      windowsHide: true,
      detached: platform !== "win32",
      env: { ...process.env, [HOOK_RUNNER_ENV]: "1" },
      stdio: ["pipe", "ignore", "ignore"],
      ...(typeof opts.cwd === "string" && opts.cwd ? { cwd: opts.cwd } : {}),
    }
    const start = opts.timings && performance.now()
    child = opts.spawn ? opts.spawn(command, [], options) : nodeSpawn(command, [], options)
    if (opts.timings && start !== undefined) opts.timings.spawnMs = performance.now() - start
  } catch (e) {
    opts.onSettled?.()
    return hookFailure.notStarted(errorMessage(e))
  }
  // On POSIX the shell may exit before its background jobs. The CLI passes
  // nodeSpawn explicitly; only test doubles lack a real process group.
  const group =
    platform !== "win32" && (!opts.spawn || opts.spawn === nodeSpawn) ? child.pid : undefined
  let settled = false
  let exitFailure: HookOutcome | undefined
  let probe: ReturnType<typeof setTimeout> | undefined
  const settle = (failure?: HookOutcome) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    clearTimeout(probe)
    opts.signal?.removeEventListener("abort", onAbort)
    opts.onSettled?.()
    if (failure) opts.onFailure?.(`async ${failure.warning}`)
  }
  // Check again at the deadline: a background job may have finished since
  // the previous probe, in which case the shell's actual exit still wins.
  const checkGroup = (stop?: HookOutcome) => {
    if (settled) return
    if (group) {
      try {
        process.kill(-group, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return settle(exitFailure)
      }
    }
    if (stop) {
      killTree(child, opts.spawn, platform)
      settle(stop)
    } else if (group) {
      probe = setTimeout(checkGroup, 50)
      probe.unref?.()
    } else {
      settle(exitFailure)
    }
  }
  const onAbort = () => checkGroup(hookFailure.aborted())
  const timer = setTimeout(() => checkGroup(hookFailure.timeout(deadlineMs)), deadlineMs)
  timer.unref?.()
  opts.signal?.addEventListener("abort", onAbort, { once: true })
  child.on("error", (e) => settle(hookFailure.crash(errorMessage(e))))
  child.on("close", (code) => {
    if (code !== null && code !== 0) exitFailure = hookFailure.exit(code)
    checkGroup()
  })
  child.stdin?.on("error", () => {})
  try {
    child.stdin?.write(opts.payloadJson)
    child.stdin?.end()
  } catch {
    // the child may have exited early; the handlers above report if needed.
  }
  child.unref()
  return {}
}
