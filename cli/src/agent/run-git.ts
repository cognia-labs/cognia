/**
 * Argv-based git / gh runner for the git-first dev commands (`/commit`, `/pr`).
 *
 * Spawns via `execFile` (no shell) so a multi-line commit message or a CJK path
 * can never be re-parsed as shell metacharacters — the same discipline the
 * sidecar git tools use (`sidecar/src/tools/builtin/git/run.ts`). Every git call is
 * prefixed with `-c core.quotepath=false` (readable non-ASCII paths) and
 * `--no-optional-locks` (don't contend with a concurrent git process). The
 * spawner is injectable so the controllers unit-test without a real process.
 */
import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process"

/** 16 MB capture ceiling; overflow is reported explicitly, never a successful diff. */
export const GIT_CAPTURE_MIB = 16
const MAX_BUFFER = GIT_CAPTURE_MIB * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 60_000

export interface ExecResult {
  stdout: string
  stderr: string
  /** Process exit code. `127` when the executable was not found (ENOENT). */
  code: number
  /** Transport/capture failure (timeout, overflow, spawn), distinct from process exit. */
  error?: string
  overflow?: boolean
}

export interface ExecOpts {
  cwd?: string
  timeoutMs?: number
  signal?: AbortSignal
  /** Written to the child's stdin, which is then closed. */
  input?: string
  /** Variables set over the inherited environment for this child only. */
  env?: Record<string, string>
}

export type ExecFn = (file: string, args: string[], opts?: ExecOpts) => Promise<ExecResult>

/** Run an executable with an argv list; never rejects — failures surface as a
 * non-zero {@link ExecResult.code} so callers branch on exit status, not throw. */
export const runExec: ExecFn = (file, args, opts = {}) =>
  new Promise<ExecResult>((resolve) => {
    const execOptions: ExecFileOptionsWithStringEncoding & {
      stdio: ["pipe", "pipe", "pipe"]
    } = {
      cwd: opts.cwd,
      signal: opts.signal,
      ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
      encoding: "utf8",
      // Git opens /dev/null when any standard fd is missing. External
      // ACP/MCP hosts can close inherited descriptors, so keep all three
      // streams connected explicitly instead of relying on runtime defaults.
      stdio: ["pipe", "pipe", "pipe"],
    }
    const child = execFile(file, args, execOptions, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null
      let code = 0
      if (e) {
        if (typeof e.code === "number") code = e.code
        else if (e.code === "ENOENT") code = 127
        else code = 1
      }
      resolve({
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
        code,
        ...(e?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? { overflow: true } : {}),
        ...(e && typeof e.code !== "number" ? { error: e.message } : {}),
      })
    })
    if (opts.input !== undefined && child.stdin) {
      // A child that exits before reading its stdin raises EPIPE here. The exit
      // code above already reports the failure, so the write error is not a
      // second result.
      child.stdin.on("error", () => {})
      child.stdin.end(opts.input)
    }
  })

/**
 * No editor can run under piped stdio, yet some steps still start one
 * (`rebase --continue` opens the continued commit's message) and would block
 * until the exec timeout. `true` accepts the prepared message or todo as is.
 * Set in the environment because `GIT_EDITOR` outranks `-c core.editor`.
 */
const NO_EDITOR = { GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" }

/** Run `git` with an argv list against `cwd`, optionally feeding `input` on
 * stdin. Injectable exec seam for tests. */
export function runGit(
  args: string[],
  cwd: string,
  exec: ExecFn = runExec,
  input?: string,
  signal?: AbortSignal
): Promise<ExecResult> {
  const full = ["-c", "core.quotepath=false", "--no-optional-locks", ...args]
  return exec("git", full, {
    cwd,
    env: NO_EDITOR,
    ...(input === undefined ? {} : { input }),
    ...(signal ? { signal } : {}),
  })
}
