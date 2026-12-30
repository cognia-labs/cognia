// Execute the `ast-grep` CLI with an argv array (never a shell string — the
// pattern must not be able to break out) and parse its `--json=compact`
// output. Ported from oh-my-opencode-slim's `src/tools/ast-grep/cli.ts`, adapted
// to cognia's `core/rg.ts` spawn conventions (node:child_process, byte cap,
// timeout, no-binary → structured error).

import {
  ProcessSandboxUnavailableError,
  spawnInProcessSandbox as spawn,
} from "../../../platform/process/exec.ts"
import { astGrepEnvironment, detectAstGrep } from "./binary.ts"

export const DEFAULT_MAX_MATCHES = 100
export const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024 // 10 MB
export const DEFAULT_TIMEOUT_MS = 30_000

export interface SgPosition {
  line: number
  column: number
}

export interface SgMatch {
  file: string
  text: string
  range: { start: SgPosition; end: SgPosition }
  lines?: string
  replacement?: string
}

export interface SgResult {
  matches: SgMatch[]
  totalMatches: number
  totalFiles?: number
  unchanged?: number
  warning?: string
  truncated?: boolean
  truncatedReason?: string
  error?: string
}

/** What to run: an `ast-grep run` search, or a rewrite when `rewrite` is set. */
export interface SgRunOptions {
  pattern: string
  lang: string
  paths?: string[] | undefined
  globs?: string[] | undefined
  rewrite?: string | undefined
  context?: number | undefined
  updateAll?: boolean | undefined
}

/** How to run it; the `*Impl` hooks are for tests. */
export interface SgExecOptions {
  cwd?: string | undefined
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
  maxBuffer?: number | undefined
  maxMatches?: number | undefined
  sgPath?: string | undefined
  spawnImpl?: typeof spawn | undefined
  detectImpl?: (() => Promise<string | null>) | undefined
  envImpl?: typeof astGrepEnvironment | undefined
  /** Set on a rewrite that writes files, so an interrupted run says so. */
  updateAll?: boolean | undefined
}

/** Build the argv for an `ast-grep run` invocation. */
export function buildArgs(options: SgRunOptions): string[] {
  const args = ["run", "-p", options.pattern, "--lang", options.lang]
  if (!options.updateAll || options.rewrite === undefined) args.push("--json=compact")

  if (options.rewrite !== undefined) {
    args.push("-r", options.rewrite)
    if (options.updateAll) args.push("--update-all")
  }
  if (typeof options.context === "number" && options.context > 0) {
    args.push("-C", String(options.context))
  }
  if (Array.isArray(options.globs)) {
    for (const glob of options.globs) args.push("--globs", glob)
  }
  const paths = Array.isArray(options.paths) && options.paths.length > 0 ? options.paths : ["."]
  args.push(...paths)
  return args
}

/** The fields of a raw `--json=compact` entry this reads. */
interface RawSgEntry {
  file?: unknown
  text?: unknown
  lines?: unknown
  replacement?: unknown
  range?: {
    start?: { line?: unknown; column?: unknown }
    end?: { line?: unknown; column?: unknown }
  }
}

/**
 * Normalise one raw `--json=compact` entry into an `SgMatch`. ast-grep emits
 * 0-based line/column numbers under `range.start` / `range.end`.
 */
function toMatch(value: unknown): SgMatch | null {
  if (!value || typeof value !== "object") return null
  const raw = value as RawSgEntry
  const range = raw.range && typeof raw.range === "object" ? raw.range : {}
  const start = range.start && typeof range.start === "object" ? range.start : {}
  const end = range.end && typeof range.end === "object" ? range.end : {}
  const match: SgMatch = {
    file: typeof raw.file === "string" ? raw.file : "",
    text: typeof raw.text === "string" ? raw.text : "",
    range: {
      start: { line: Number(start.line) || 0, column: Number(start.column) || 0 },
      end: { line: Number(end.line) || 0, column: Number(end.column) || 0 },
    },
  }
  if (typeof raw.lines === "string") match.lines = raw.lines
  if (typeof raw.replacement === "string") match.replacement = raw.replacement
  return match
}

/**
 * Parse ast-grep `--json=compact` stdout (a single JSON array) into matches,
 * applying the match cap. Exposed for unit tests.
 */
export function parseSgJson(stdout: string, maxMatches: number = DEFAULT_MAX_MATCHES): SgResult {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return { matches: [], totalMatches: 0 }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (err) {
    return {
      matches: [],
      totalMatches: 0,
      error: `Failed to parse ast-grep output: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  if (!Array.isArray(parsed)) return { matches: [], totalMatches: 0 }
  // The CLI counts replacement attempts, including identical text.
  const all: SgMatch[] = []
  let noops = 0
  for (const entry of parsed) {
    const match = toMatch(entry)
    if (!match) continue
    if (match.replacement === match.text) noops++
    else all.push(match)
  }
  const unchanged = noops ? { unchanged: noops } : {}
  const totalMatches = all.length
  if (totalMatches > maxMatches) {
    return {
      ...unchanged,
      matches: all.slice(0, maxMatches),
      totalMatches,
      totalFiles: new Set(all.map((m) => m.file)).size,
      truncated: true,
      truncatedReason: `match limit (${maxMatches})`,
    }
  }
  return { ...unchanged, matches: all, totalMatches }
}

/**
 * Run ast-grep. Resolves an `SgResult`; never throws for "no matches" or a
 * missing binary — those are reported in the result so the tool surfaces a
 * clean message.
 */
export async function runSg(options: SgRunOptions, opts: SgExecOptions = {}): Promise<SgResult> {
  const bin = opts.sgPath ?? (await (opts.detectImpl ?? detectAstGrep)())
  if (!bin) {
    return {
      matches: [],
      totalMatches: 0,
      error:
        "ast-grep is not available. Install it (`@ast-grep/cli`, cargo, scoop, or brew) " +
        "or set COGNIA_AST_GREP_PATH to the binary.",
    }
  }

  if (options.updateAll && options.rewrite !== undefined) {
    // ast-grep's JSON printer previews edits even with --update-all. Only the
    // normal printer performs writes and reports the actual number applied.
    const preview = await invokeSg(
      { ...options, updateAll: false },
      { ...opts, updateAll: false, sgPath: bin }
    )
    if (preview.error) return preview
    if (preview.warning)
      return { ...preview, error: "Incomplete preview. No changes made. " + preview.warning }
    if (preview.totalMatches === 0) return preview
    const applied = await invokeSg(options, { ...opts, updateAll: true, sgPath: bin })
    if (applied.error) return applied
    if (applied.totalMatches !== preview.totalMatches + (preview.unchanged ?? 0)) {
      return {
        ...applied,
        error: "Rewrite count differs from preview. Inspect the changed files before retrying.",
      }
    }
    return preview
  }
  return invokeSg(options, { ...opts, sgPath: bin })
}

async function invokeSg(
  options: SgRunOptions,
  opts: SgExecOptions & { sgPath: string }
): Promise<SgResult> {
  const bin = opts.sgPath
  const args = buildArgs(options)
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_OUTPUT_BYTES
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const spawnImpl = opts.spawnImpl ?? spawn
  const env = (opts.envImpl ?? astGrepEnvironment)()

  let child: Awaited<ReturnType<typeof spawn>>
  try {
    child = await spawnImpl(bin, args, {
      cwd: opts.cwd,
      signal: opts.signal,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(env ? { env: env as NodeJS.ProcessEnv } : {}),
    })
  } catch (err) {
    // Thrown on, so the result keeps what kind of failure this is.
    if (err instanceof ProcessSandboxUnavailableError) throw err
    return {
      matches: [],
      totalMatches: 0,
      error: err instanceof Error ? err.message : String(err),
    }
  }
  return new Promise<SgResult>((resolve) => {
    let out = ""
    let err = ""
    let truncated = false
    let settled = false
    const finish = (result: SgResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      finish({
        matches: [],
        totalMatches: 0,
        truncated: true,
        truncatedReason: "timeout",
        error: `Search timed out after ${timeoutMs}ms`,
      })
    }, timeoutMs)

    child.stdout?.setEncoding?.("utf8")
    child.stderr?.setEncoding?.("utf8")
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (truncated) return
      out += chunk
      if (out.length > maxBuffer) {
        truncated = true
        out = out.slice(0, maxBuffer)
        try {
          child.kill()
        } catch {
          /* already gone */
        }
      }
    })
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (err.length < 16 * 1024) err += chunk
    })
    child.on("error", (e: unknown) => {
      finish({ matches: [], totalMatches: 0, error: e instanceof Error ? e.message : String(e) })
    })
    child.on("close", (code: number | null) => {
      // ast-grep exits non-zero on a bad pattern/language; a truncated stream
      // killed the child so accept whatever code accompanies it.
      if (truncated) {
        const parsed = parseSgJson(out, opts.maxMatches)
        finish({
          ...parsed,
          truncated: true,
          truncatedReason: parsed.truncatedReason ?? "output size",
          // A truncated SEARCH is just a partial result. A truncated REWRITE
          // means the child was killed mid-`--update-all`: some files may be
          // rewritten and others not. Reporting that as a clean
          // "[APPLIED] changed N matches" is a lie the agent cannot detect.
          ...(opts.updateAll
            ? {
                error:
                  "the rewrite was interrupted by the output-size cap — some files may have been modified and others not. Inspect `git status` / `git diff` before continuing, then re-run with a narrower `paths` or `globs` scope.",
              }
            : {}),
        })
        return
      }
      const diagnostics = err
        .split(/\r?\n/)
        .filter((line) => /^error\b/i.test(line))
        .join("\n")
      if (opts.updateAll) {
        const count = /Applied (\d+) changes?\b/i.exec(out + "\n" + err)
        if (code !== 0 || diagnostics || !count) {
          finish({
            matches: [],
            totalMatches: 0,
            error:
              (diagnostics || err.trim() || "Rewrite was not confirmed") +
              ". Inspect the files for partial changes.",
          })
        } else {
          finish({ matches: [], totalMatches: Number(count[1]) })
        }
        return
      }
      const parsed = parseSgJson(out, opts.maxMatches)
      // Status 1 with [] and no diagnostic is a clean empty search.
      if (code !== 0 && !(code === 1 && out.trim() === "[]" && !diagnostics)) {
        parsed.error = diagnostics || err.trim() || "ast-grep exited with code " + code
      } else if (diagnostics) {
        if (parsed.totalMatches > 0 || parsed.unchanged) parsed.warning = diagnostics
        else parsed.error = diagnostics
      }
      if (!options.context) for (const match of parsed.matches) delete match.lines
      finish(parsed)
    })
  })
}
