// Core `bash` tool — free-form shell execution for the ai-sdk path.
//
// Deliberately DIFFERENT from `shell_execute_advanced` (allowlist-gated,
// single-program): this tool accepts an arbitrary shell command line, and the
// safety story is the permission round-trip (requiresApproval: true → the
// user approves each call unless a ruleset rule allows it), the restricted-
// mode denylist, and the doom-loop guard. The structural scan from
// src/policy/shell/ast-scan.ts still hard-rejects obvious destructive chaining
// as defence-in-depth.

import { spawn } from "node:child_process"
import { z } from "zod"

import { tool, type ToolArgs, type ToolHandlerExtra } from "../../kernel/define.ts"
import { toolError, toolText } from "../../kernel/result.ts"
import { DANGEROUS_PATTERNS } from "../../../policy/shell/rules.ts"
import { findDangerousShellFragment } from "../../../policy/shell/ast-scan.ts"
import { tailTruncate } from "../../../shared/text/truncate.ts"
import { formatRecoverableRef } from "../../../shared/text/recoverable-ref.ts"
import { pickStreamDecoder } from "../../../platform/process/console-decode.ts"
import {
  sandboxedProcessTarget,
  sandboxedProcessEnv,
  resolveProcessPortEnv,
} from "../../../platform/process/exec.ts"
import { activeShellDescriptor, applyNonInteractiveEnv } from "../../../platform/process/shell.ts"
import type { ShellDescriptor } from "../../../platform/process/shell.ts"
import { detectInteractiveCommand } from "../../../policy/shell/interactive.ts"
import { resolveToolPath } from "../../../platform/fs/paths.ts"
import type { CoreFileToolContext } from "./context.ts"
import {
  getOrCreateSessionBashSpillStore,
  type BashSpillWriter,
  type SpillStreamFactory,
} from "../../state/bash-spill.ts"
import {
  GROUP_KILL,
  KILL_GRACE_MS,
  PIPE_RELEASE_MS,
  foregroundGroupIsLive,
  signalForegroundGroup,
  signalProcessTree,
  trackForegroundGroup,
} from "../../state/foreground-groups.ts"

// Re-exported for back-compat: the canonical implementation now lives in
// src/shared/text/truncate.ts (shared with future tail-keeping tools). bash.test.ts
// imports it from here.
export { tailTruncate }

export const DEFAULT_TIMEOUT_MS = 120_000
export const MAX_TIMEOUT_MS = 600_000
export const MAX_OUTPUT_CHARS = 30_000
/** Chars of the head kept for the truncated preview (rest comes from the tail). */
export const PREVIEW_HEAD_CHARS = 12_000
// Foreground commands run as the leaders of their own process groups and are
// tracked per session in `../../state/foreground-groups.ts`, so Stop's
// teardown and its stop proof reach everything a command started.

export const bashShape = {
  command: z.string().min(1).describe("The shell command line to execute."),
  description: z
    .string()
    .optional()
    .describe(
      "One-line description of what the command does (shown to the user in the approval prompt)."
    ),
  timeout: z
    .number()
    .int()
    .min(1)
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe(`Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).`),
  workdir: z
    .string()
    .optional()
    .describe("Working directory for the command. Defaults to the session working directory."),
  run_in_background: z
    .boolean()
    .optional()
    .describe(
      "Run the command in the background and return a shellId immediately instead of waiting. When it exits, its exit code and the tail of its output are delivered into this conversation (see notify), so you can carry on with other work. Read it sooner with bash_output and stop it with kill_shell. Use for dev servers, watchers, and long builds."
    ),
  notify: z
    .enum(["on_exit", "none"])
    .optional()
    .describe(
      'For run_in_background: "on_exit" (default) delivers the command\'s end into this conversation, waking it if it is idle; "none" delivers nothing, for a server or watcher you will read with bash_output yourself. A shell you stop with kill_shell is never delivered.'
    ),
  detach: z
    .boolean()
    .optional()
    .describe(
      "Keep the background command running after this chat session ends (it still stops when the app exits). Requires run_in_background. Use only when the work genuinely must outlive the conversation, such as a long build you will check back on later."
    ),
}

export const bashOutputShape = {
  shellId: z
    .string()
    .min(1)
    .describe("The shellId returned by bash when run_in_background was true."),
  filter: z
    .string()
    .optional()
    .describe(
      "Optional regular expression; only output lines matching it are returned. Combined with wait_ms this waits UNTIL a line matches (or the shell exits), which is the way to block on a readiness line such as 'server listening'."
    ),
  from_offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Absolute byte offset to read from, for looking back at earlier output. Omit to continue from where the last read left off. Reads never consume, so an earlier range can always be re-read."
    ),
  wait_ms: z
    .number()
    .int()
    .min(0)
    .max(30_000)
    .optional()
    .describe(
      "Long-poll for new output or process exit for up to this many milliseconds (max 30000). Defaults to 0 (return immediately)."
    ),
  max_chars: z
    .number()
    .int()
    .min(1)
    .max(30_000)
    .optional()
    .describe(
      "Maximum new characters to return in this call. Remaining output stays unread for the next call."
    ),
}

export const killShellShape = {
  shellId: z.string().min(1).describe("The shellId of the background shell to terminate."),
}

/**
 * Build the `bash` tool description for a given shell descriptor. The syntax hint
 * is what tells the model to write PowerShell vs POSIX — it is the prompt half of
 * the single-shell-abstraction design, read by the model every turn.
 */
export function bashToolDescription(
  descriptor: Pick<ShellDescriptor, "syntaxHint" | "label"> = activeShellDescriptor()
): string {
  const base =
    "Execute a shell command in the session working directory and return its combined output."
  const hint = descriptor.syntaxHint ? ` ${descriptor.syntaxHint}` : ` Runs ${descriptor.label}.`
  const tail =
    "Long output keeps the tail. Set run_in_background to start a long-running command; its end is " +
    "delivered into the conversation (notify), and bash_output reads it sooner. Each call is " +
    "approval-gated unless a permission rule allows it. " +
    "Interactive programs (REPLs, editors, ssh, login flows) do NOT work here — use terminal_repl_* for those."
  return `${base}${hint} ${tail}`
}

/**
 * Resolve the platform shell + argv + scrubbed env for a command line (shared
 * sync/bg). The shell is the host's preferred interactive shell — PowerShell on
 * Windows when present, else cmd.exe, else `/bin/sh` — resolved once and cached
 * in src/platform/process/shell.ts. `env` drops PowerShell injection vectors (PSModulePath, …) for
 * PowerShell shells and is the live `process.env` otherwise.
 */
export function resolveShellInvocation(
  command: string,
  descriptor: Pick<
    ShellDescriptor,
    "isWin" | "bin" | "buildArgs" | "sanitizeEnv"
  > = activeShellDescriptor()
): { isWin: boolean; shell: string; shellArgs: string[]; env: NodeJS.ProcessEnv } {
  return {
    isWin: descriptor.isWin,
    shell: descriptor.bin,
    shellArgs: descriptor.buildArgs(command),
    // Drop shell-specific injection vectors, then pin the non-interactive vars
    // (pager/editor/credential prompts) so a git/pager command can't hang the turn.
    env: applyNonInteractiveEnv(descriptor.sanitizeEnv(process.env), descriptor),
  }
}

/**
 * Build the tool body from a captured run. When the full output was spilled to
 * a file and exceeds the inline budget, return a head + tail preview led by a
 * reference line naming the file (Claude Code parity — the model can `read` the
 * file for the rest); otherwise return the (possibly tail-truncated) output
 * inline. The reference is its own first line, in the shared recoverable-ref
 * shape, so the later cuts of a retained or summarized result keep it.
 */
export function composeBashBody({
  head,
  tail,
  total,
  fullPath,
  retainedChars,
}: {
  head: string
  tail: string
  total: number
  fullPath: string | null
  retainedChars?: number | undefined
}): { body: string; truncated: boolean } {
  if (!fullPath || total <= MAX_OUTPUT_CHARS) {
    // `tail` carries the full output when it fits the in-memory window.
    const t = tailTruncate(tail)
    return { body: t.text, truncated: t.truncated || total > tail.length }
  }
  const omitted = Math.max(0, total - head.length - tail.length)
  const spillCapped = typeof retainedChars === "number" && retainedChars < total
  const note = spillCapped
    ? `… (${omitted} characters omitted here; the file above holds the first ${retainedChars} of ${total} characters — the rest exceeded the single-file spill limit) …`
    : `… (${omitted} characters omitted here; the file above holds them) …`
  const body = `${formatRecoverableRef(fullPath, total, { retainedChars })}\n${head}\n${note}\n${tail}`
  return { body, truncated: true }
}

/** How a foreground run ended, plus what it captured. */
interface BashRun {
  head: string
  mem: string
  total: number
  retainedChars?: number | undefined
  spillTruncated: boolean
  fileOk: boolean
  fileCreated: boolean
  tmpPath: string
  timedOut: boolean
  /** The user interrupted the call (the tool's abort signal fired). */
  interrupted: boolean
  code: number | null
  signal?: NodeJS.Signals | null
  spawnError?: NodeJS.ErrnoException
}

export function createBashTool({
  cwd,
  sessionId,
  processSignal,
  groupProofSupported = GROUP_KILL,
  bgShells,
  delivery,
  shell,
  spawnProcess = spawn,
  builtinProcessSandbox,
  bashSpillStore,
  createSpillStream,
}: CoreFileToolContext & {
  /** Pins the shell (tests); the host's preferred shell otherwise. */
  shell?: ShellDescriptor | undefined
  /** Process creation seam for deterministic identity-continuity checks. */
  spawnProcess?: typeof spawn | undefined
  /** Spill write-stream factory seam for backpressure and ENOSPC tests. */
  createSpillStream?: SpillStreamFactory | undefined
}) {
  // The shell descriptor the tool drives. Defaults to the host's preferred shell
  // (PowerShell on Windows when present); injectable so tests pin a deterministic
  // shell regardless of what the runner machine happens to have on PATH.
  const descriptor = shell ?? activeShellDescriptor()
  const spillStore = bashSpillStore ?? getOrCreateSessionBashSpillStore(sessionId)
  async function execBash(args: ToolArgs<typeof bashShape>, extra?: ToolHandlerExtra) {
    const abortSignal =
      processSignal && extra?.signal
        ? AbortSignal.any([processSignal, extra.signal])
        : (processSignal ?? extra?.signal)
    try {
      // A one-shot capture shell has no TTY: an interactive program (REPL,
      // editor, ssh, login flow, `git rebase -i`, `psql`, `top`, …) would hang
      // or read EOF here. Reject it early — before any spawn — and point at the
      // PTY escape hatch. Background mode is exempt (a user may intentionally
      // detach a long-running process).
      if (!args.run_in_background) {
        const interactive = detectInteractiveCommand(args.command)
        if (interactive.interactive) {
          const head = interactive.head ?? "command"
          return toolError(
            `command "${head}" is interactive and needs a TTY; the bash tool runs without one, so it would hang or read EOF. Run it through terminal_repl_spawn (a PTY): terminal_repl_spawn({ shell: "${head}", ... }) → terminal_repl_write (append "\\n" to submit) → terminal_repl_read. For git/*-i style, pass a non-interactive flag instead (e.g. git rebase without -i, git commit -m "...").`
          )
        }
      }
      // Parse Bash structurally so quoted examples and safe sinks such as
      // >/dev/null are not confused with executable destructive fragments.
      // PowerShell/cmd use their own grammar, so retain the legacy fail-closed
      // scan on Windows rather than pretending a Bash AST represents them.
      let dangerous: { fragment: string; kind: string } | null = null
      if (descriptor.isWin) {
        for (const pattern of DANGEROUS_PATTERNS) {
          const match = args.command.match(pattern)
          if (match) {
            dangerous = { fragment: match[0], kind: "command" }
            break
          }
        }
      } else {
        dangerous = findDangerousShellFragment(args.command)
      }
      if (dangerous) {
        const category =
          dangerous.kind === "deviceRedirect" ? "unsafe device redirect" : "destructive command"
        return toolError(
          `command rejected: matched ${category} ${JSON.stringify(dangerous.fragment)}. ` +
            "Run the destructive step through the dedicated file/process tools so it gets its own approval."
        )
      }
      const workdir = resolveToolPath(cwd, args.workdir ?? ".")
      const {
        isWin,
        shell,
        shellArgs,
        env: shellEnv,
      } = resolveShellInvocation(args.command, descriptor)
      const env = sandboxedProcessEnv(
        shellEnv,
        builtinProcessSandbox,
        {},
        await resolveProcessPortEnv(workdir)
      )

      const target = sandboxedProcessTarget(shell, shellArgs, workdir, builtinProcessSandbox)
      if (abortSignal?.aborted)
        return toolError("interrupted by the user before the command started — it never ran")
      // Background mode: spawn, register, and return a handle immediately.
      if (args.run_in_background) {
        if (!bgShells) {
          return toolError(
            "background execution is not available in this session (no background-shell registry)"
          )
        }
        // Host-backed registries answer over `host_rpc`, so this is async; the
        // in-process fallback returns synchronously and awaits harmlessly.
        const entry = await bgShells.spawnBackground({
          command: args.command,
          shell: target.command,
          shellArgs: target.args,
          cwd: workdir,
          isWin,
          env,
          detach: args.detach === true,
          label: args.description,
          notify: args.notify ?? "on_exit",
        })
        const scope = args.detach
          ? "processOrigin" in bgShells && bgShells.processOrigin
            ? " It survives turn completion; explicit disposal of this session still stops it."
            : " It will keep running after this session ends, until the app exits."
          : ""
        const delivered =
          (args.notify ?? "on_exit") === "on_exit" && delivery
            ? " Its exit code and output tail will be delivered into this conversation when it ends; you do not need to poll for that."
            : ""
        return toolText(
          `background shell started: ${entry.id} (status: running).${scope}${delivered} Poll output with bash_output({ shellId: "${entry.id}" }) and stop it with kill_shell.`
        )
      }

      const timeoutMs = Math.min(args.timeout ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)
      if (abortSignal?.aborted) {
        return toolError("interrupted by the user before the command started — it never ran")
      }

      const result = await new Promise<BashRun>((resolve) => {
        const child = spawnProcess(target.command, target.args, {
          cwd: workdir,
          env,
          windowsHide: true,
          windowsVerbatimArguments: isWin,
          stdio: ["pipe", "pipe", "pipe"],
          detached: GROUP_KILL,
        })
        // Key ownership by this child handle, never by a reusable numeric PID.
        trackForegroundGroup(sessionId, child, groupProofSupported)
        // Keep fd 0 connected without relying on /dev/null, which may be
        // unavailable inside the macOS sandbox. End it immediately so
        // non-interactive commands that probe stdin observe EOF instead of
        // waiting for input.
        child.stdin.end()
        // Keep a bounded head (frozen) + a rolling tail in memory for the
        // preview. Output is spilled to a private session file ONLY when it
        // grows past the inline budget — most commands print far less, so we
        // avoid creating/writing/deleting a temp file per run. `pending` buffers
        // the output until the spill file opens, then is discarded; it is
        // bounded by MAX_OUTPUT_CHARS + one chunk, so memory stays capped.
        let head = ""
        let mem = ""
        let pending = ""
        let total = 0
        let timedOut = false
        let interrupted = false
        let settled = false
        let stopping = false
        let killTimer: ReturnType<typeof setTimeout> | null = null
        let releaseTimer: ReturnType<typeof setTimeout> | null = null
        let writer: BashSpillWriter | null = null
        let spilling = false
        let fileCreated = false
        let pipesPaused = false

        const pausePipes = () => {
          if (pipesPaused || settled) return
          pipesPaused = true
          child.stdout?.pause()
          child.stderr?.pause()
        }
        const resumePipes = () => {
          if (!pipesPaused) return
          pipesPaused = false
          child.stdout?.resume()
          child.stderr?.resume()
        }
        const writeWithBackpressure = (w: BashSpillWriter, text: string) => {
          const canContinue = w.write(text)
          if (!canContinue) {
            pausePipes()
            w.onceDrain(resumePipes)
          }
        }
        const openSpill = () => {
          spilling = true // never attempt to open twice, even on failure
          try {
            writer = spillStore.createSpillWriter({ createStream: createSpillStream })
            fileCreated = true
            writer.onError(() => {
              resumePipes()
            })
            if (writer.isOk()) {
              writeWithBackpressure(writer, pending)
            }
          } catch {
            writer = null
          }
          pending = "" // freed whether the open succeeded or not
        }
        // Decode bytes auto-detecting the console encoding (UTF-8, or the OEM
        // code page on Windows — cmd built-ins print GBK/Shift-JIS/… to a pipe).
        // One streaming decoder per run, picked from the first chunk and flushed
        // at the end, so multibyte chars split across chunks decode intact.
        let decoder: TextDecoder | null = null
        const append = (s: string) => {
          if (!s) return
          total += s.length
          if (head.length < PREVIEW_HEAD_CHARS) head += s.slice(0, PREVIEW_HEAD_CHARS - head.length)
          mem += s
          if (mem.length > MAX_OUTPUT_CHARS * 2) mem = mem.slice(-MAX_OUTPUT_CHARS * 2)
          if (!spilling) {
            pending += s
            if (total > MAX_OUTPUT_CHARS) openSpill()
          } else if (writer && writer.isOk()) {
            writeWithBackpressure(writer, s)
          }
        }
        const cap = (chunk: Buffer) => {
          if (!decoder) decoder = pickStreamDecoder(chunk)
          append(decoder.decode(chunk, { stream: true }))
        }
        child.stdout.on("data", cap)
        child.stderr.on("data", cap)
        // Stop the run: SIGTERM the tree, then SIGKILL it after a grace period.
        // A descendant that left the group can hold the pipes open forever, so
        // once the SIGKILL is out, stop waiting for `close` shortly after.
        const stop = () => {
          if (stopping) return
          stopping = true
          resumePipes()
          signalProcessTree(child, "SIGTERM")
          killTimer = setTimeout(() => {
            signalProcessTree(child, "SIGKILL")
            releaseTimer = setTimeout(() => {
              child.stdout.destroy()
              child.stderr.destroy()
              finish({ code: null, signal: "SIGKILL" })
            }, PIPE_RELEASE_MS)
          }, KILL_GRACE_MS)
        }
        const timer = setTimeout(() => {
          timedOut = true
          stop()
        }, timeoutMs)
        const onAbort = () => {
          interrupted = true
          stop()
        }
        abortSignal?.addEventListener("abort", onAbort, { once: true })
        const finish = (
          extra: Pick<BashRun, "code"> & Partial<Pick<BashRun, "signal" | "spawnError">>
        ) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (killTimer) clearTimeout(killTimer)
          if (releaseTimer) clearTimeout(releaseTimer)
          abortSignal?.removeEventListener("abort", onAbort)
          resumePipes()
          {
            // The leader exited on SIGTERM; anything left in its group that
            // ignored the signal goes now rather than outliving the call.
            if (stopping) signalForegroundGroup(child, "SIGKILL")
            // Shell exit is independent of descendants, even when all pipes
            // closed. Retain the session's group until ESRCH proves it empty.
            foregroundGroupIsLive(child)
          }
          // Flush any bytes the streaming decoder is holding for a partial char.
          if (decoder) append(decoder.decode())
          if (!writer) {
            resolve({
              head,
              mem,
              total,
              spillTruncated: false,
              fileOk: false,
              fileCreated: false,
              tmpPath: "",
              timedOut,
              interrupted,
              ...extra,
            })
            return
          }
          const activeWriter = writer
          const shouldKeep = total > MAX_OUTPUT_CHARS && activeWriter.isOk() && !extra.spawnError
          const finalize = shouldKeep
            ? activeWriter.finish()
            : activeWriter.discard().then(() => ({
                path: activeWriter.path,
                ok: false,
                retainedBytes: 0,
                totalBytes: 0,
                retainedChars: 0,
                totalChars: total,
                truncated: false,
              }))
          void finalize.then((final) =>
            resolve({
              head,
              mem,
              total,
              retainedChars: final.ok ? final.retainedChars : undefined,
              spillTruncated: final.ok && final.truncated,
              fileOk: final.ok,
              fileCreated,
              tmpPath: final.path,
              timedOut,
              interrupted,
              ...extra,
            })
          )
        }
        child.on("error", (err: NodeJS.ErrnoException) => {
          append(String(err.message ?? err))
          // Carry the error through: `code: null` alone is indistinguishable
          // from a signal-terminated run, and the old code treated both as
          // success — so a missing shell binary (ENOENT) reached the model as
          // ordinary command output with no isError flag.
          finish({ code: null, spawnError: err })
        })
        child.on("close", (code, signal) => finish({ code, signal }))
      })

      const tailPreview = result.mem.slice(-(MAX_OUTPUT_CHARS - PREVIEW_HEAD_CHARS))
      const fullPath =
        result.fileCreated && result.fileOk && result.total > MAX_OUTPUT_CHARS
          ? result.tmpPath
          : null
      const { body: outBody, truncated } = composeBashBody({
        head: result.head,
        tail: fullPath ? tailPreview : result.mem,
        total: result.total,
        fullPath,
        retainedChars: result.spillTruncated ? result.retainedChars : undefined,
      })

      const lines = [outBody.trimEnd()]
      if (truncated && !fullPath) lines.push("(output truncated — only the tail is shown)")
      if (result.timedOut) lines.push(`(command timed out after ${timeoutMs} ms and was killed)`)
      if (result.interrupted) {
        lines.push(
          "(interrupted by the user — the command and every process it started were stopped)"
        )
      }
      if (result.spawnError) {
        const code = result.spawnError.code ? ` (${result.spawnError.code})` : ""
        lines.push(`(the command could not be started${code} — it never ran)`)
      } else if (result.signal && !result.timedOut && !result.interrupted) {
        lines.push(`(terminated by signal ${result.signal})`)
      }
      if (result.code !== 0 && result.code !== null) lines.push(`(exit code ${result.code})`)
      const body = lines.filter((l) => l.length > 0).join("\n")
      const failed =
        result.timedOut ||
        result.interrupted ||
        Boolean(result.spawnError) ||
        Boolean(result.signal) ||
        (result.code !== 0 && result.code !== null)
      return failed
        ? toolError(Object.assign(new Error(body), { code: result.spawnError?.code }), "bash", {
            kind: result.interrupted
              ? "aborted"
              : result.timedOut
                ? "timeout"
                : result.spawnError
                  ? undefined
                  : "execution-failed",
            effects: result.spawnError ? "none" : "unknown",
          })
        : toolText(body || "(no output)")
    } catch (err) {
      return toolError(err, "bash")
    }
  }

  return tool("bash", bashToolDescription(descriptor), bashShape, execBash, { alwaysLoad: true })
}

/** A background-shell read from either registry. */
type ShellRead =
  | {
      ok: true
      data: string
      status: string
      exitCode: number | null
      nextOffset?: number
      hasMore?: boolean
    }
  | { ok: false; reason?: string }

/**
 * `bash_output` — read new output from a background shell started by
 * `bash({ run_in_background: true })`. Non-destructive incremental read:
 * returns only the output appended since the previous poll plus the shell's
 * current status/exit code. Read-only.
 */
export function createBashOutputTool({ bgShells }: CoreFileToolContext) {
  async function execBashOutput(args: ToolArgs<typeof bashOutputShape>) {
    if (!bgShells) {
      return toolError("background shells are not available in this session")
    }
    const readOptions = {
      filter: args.filter,
      maxChars: args.max_chars,
      waitMs: args.wait_ms,
      fromOffset: args.from_offset,
    }
    // A long-poll only makes sense from the live cursor; an explicit look-back
    // offset is a history read and returns immediately.
    // Either registry's read; only the host one reports a cursor.
    const r: ShellRead =
      args.wait_ms && args.from_offset === undefined && typeof bgShells.waitForOutput === "function"
        ? await bgShells.waitForOutput(args.shellId, readOptions)
        : await bgShells.read(args.shellId, readOptions)
    if (!r.ok) return toolError(r.reason ?? `no background shell with id ${args.shellId}`)
    const status =
      r.status === "exited" || (r.status && r.status !== "running")
        ? `(status: ${r.status}${r.exitCode != null ? `, exit code ${r.exitCode}` : ""})`
        : "(status: running)"
    const body = r.data && r.data.length > 0 ? r.data.trimEnd() : "(no new output)"
    // Surfacing the offset lets the model page back deliberately instead of
    // guessing, now that reads are non-destructive.
    const cursor =
      r.nextOffset != null
        ? `\n(next offset: ${r.nextOffset}${r.hasMore ? ", more available" : ""})`
        : ""
    return toolText(`${body}\n${status}${cursor}`)
  }

  return tool(
    "bash_output",
    "Read new output from a background shell started with bash(run_in_background). Returns only the unread delta plus status. Use wait_ms to long-poll efficiently instead of repeatedly polling, and max_chars to page large output without losing the remainder.",
    bashOutputShape,
    execBashOutput
  )
}

/** List every background shell owned by this Agent session. */
export function createListShellsTool({ bgShells }: CoreFileToolContext) {
  async function execListShells() {
    if (!bgShells) {
      return toolError("background shells are not available in this session")
    }
    try {
      return toolText(JSON.stringify({ shells: await bgShells.list() }, null, 2))
    } catch (err) {
      // The host registry no longer swallows a failed `jobs.list`, so a real
      // lookup failure surfaces as a tool error instead of an empty list the
      // model would read as "no background shells".
      return toolError(err, "list_shells")
    }
  }

  return tool(
    "list_shells",
    "List background shells started by bash(run_in_background), including command, status, exit code, working directory, start/end times, and duration. Use it to recover shell ids before bash_output or kill_shell.",
    {},
    execListShells,
    { alwaysLoad: true }
  )
}

/**
 * `kill_shell` — terminate a background shell started by `bash`. Idempotent;
 * safe to call on an already-exited shell.
 */
export function createKillShellTool({ bgShells }: CoreFileToolContext) {
  async function execKillShell(args: ToolArgs<typeof killShellShape>) {
    if (!bgShells) {
      return toolError("background shells are not available in this session")
    }
    const r = await bgShells.kill(args.shellId)
    if (!r.ok) return toolError(r.reason ?? `no background shell with id ${args.shellId}`)
    return toolText(
      `killed background shell ${args.shellId}${r.exitCode != null ? ` (exit code ${r.exitCode})` : ""}`
    )
  }

  return tool(
    "kill_shell",
    "Terminate a background shell started with bash(run_in_background). Idempotent.",
    killShellShape,
    execKillShell
  )
}
