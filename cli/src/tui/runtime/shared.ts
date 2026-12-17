/** Shared helpers for the Cognia runtime controllers. */
import Dexie, { type Subscription } from "dexie"
import { splitTemplateArgs } from "@/lib/slash-commands/apply-template"

import { runGit as defaultRunGit, type ExecResult } from "../../agent/run-git"
import type { CompanionRequirement, DocumentFormat, TuiAction } from "../state/types"

/** Extract a human-readable message from an unknown thrown value. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

/**
 * Open the scrollable {@link DocumentViewer} pager with a rendered body. Used by
 * the skill / tool detail and `/view` file-viewer controllers so the overlay
 * shape lives in one place.
 */
export function openDocument(
  dispatch: (action: TuiAction) => void,
  doc: {
    title: string
    body: string
    format: DocumentFormat
    lang?: string
    requiredTools?: CompanionRequirement[]
  }
): void {
  dispatch({
    type: "OVERLAY_OPEN",
    overlay: {
      kind: "document",
      title: doc.title,
      body: doc.body,
      format: doc.format,
      ...(doc.lang ? { lang: doc.lang } : {}),
      ...(doc.requiredTools?.length ? { requiredTools: doc.requiredTools } : {}),
    },
  })
}

/** Truncate a label to keep the activity pill / select rows compact. */
export function truncate(text: string, max = 60): string {
  const t = text.trim()
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`
}

/** Clamp a numeric value into `[lo, hi]`. */
export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

/**
 * Resolve the database-boot seam shared across Dexie-backed CLI controllers,
 * lazily importing `ensureCliDb` only when no test double is injected so pure
 * helpers in this module never pull in the Dexie schema graph at import time.
 */
export function ensureDbOf(deps: { ensureDb?: () => Promise<unknown> }): () => Promise<unknown> {
  return deps.ensureDb ?? (async () => (await import("../../db/bootstrap")).ensureCliDb())
}

/**
 * Parse a `--flag value …` CLI arg string into a flat record using the
 * canonical quote-aware {@link splitTemplateArgs} tokenizer. Multi-token values
 * between flags are joined with spaces.
 */
export function parseCliFlags(args: string): Record<string, string> {
  const tokens = splitTemplateArgs(args)
  const out: Record<string, string> = {}
  let key: string | null = null
  let val: string[] = []
  const flush = () => {
    if (key) out[key] = val.join(" ")
    key = null
    val = []
  }
  for (const t of tokens) {
    if (t.startsWith("--") && t.length > 2 && !/\s/.test(t)) {
      flush()
      key = t.slice(2)
    } else if (key) {
      val.push(t)
    }
  }
  flush()
  return out
}

/**
 * Subscribe to a `Dexie.liveQuery` observable and return its unsubscribe fn.
 * Uses `Dexie.liveQuery` (not a named import) because dexie's CJS build makes
 * `liveQuery` non-enumerable under SWC wildcard interop.
 */
export function dexieLiveQuerySubscribe<T>(
  query: () => Promise<T>,
  next: (value: T) => void
): () => void {
  const sub: Subscription = Dexie.liveQuery(query).subscribe({
    next,
    error: () => {},
  })
  return () => sub.unsubscribe()
}

/**
 * Resilient wrapper around a live subscription (such as `Dexie.liveQuery`):
 * fences late and reentrant emissions after `stop()`, guarantees idempotent
 * single-call teardown, and degrades silently if subscribing, handling a value,
 * or unsubscribing throws.
 */
export function createDexieLiveWatch<T>(
  subscribe: (next: (value: T) => void) => () => void,
  onValue: (value: T) => void
): { stop: () => void } {
  let unsub: (() => void) | null = null
  let stopped = false
  try {
    unsub = subscribe((value) => {
      if (stopped) return
      try {
        onValue(value)
      } catch {
        // A malformed emission or render failure must never crash the caller.
      }
    })
  } catch {
    // Live subscription unavailable — degrade silently.
  }
  return {
    stop() {
      if (stopped) return
      stopped = true
      try {
        unsub?.()
      } catch {
        // Ignore unsubscribe errors.
      } finally {
        unsub = null
      }
    },
  }
}

/** Argv git runner signature shared by `/commit`, `/pr`, and `/stack`. */
export type GitRunner = (args: string[], cwd: string, input?: string) => Promise<ExecResult>

/** Resolve the argv git runner from controller deps, defaulting to {@link defaultRunGit}. */
export function gitRunnerOf(deps: { runGit?: GitRunner }): GitRunner {
  return (
    deps.runGit ??
    ((args: string[], cwd: string, input?: string) => defaultRunGit(args, cwd, undefined, input))
  )
}

/** Read the current git branch name via `git rev-parse --abbrev-ref HEAD`. */
export async function readCurrentBranch(
  git: GitRunner,
  cwd: string
): Promise<{ branch: string } | { error: string }> {
  const res = await git(["rev-parse", "--abbrev-ref", "HEAD"], cwd)
  if (res.code !== 0) {
    return {
      error: `Not a git repository (or no commits yet): ${res.stderr.trim() || "git failed"}`,
    }
  }
  return { branch: res.stdout.trim() }
}

/** Git config key recording a stacked branch's parent (`branch.<name>.cognia-parent`). */
export function stackParentConfigKey(branch: string): string {
  return `branch.${branch}.cognia-parent`
}
