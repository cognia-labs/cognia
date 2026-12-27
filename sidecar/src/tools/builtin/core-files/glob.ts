// Core `glob` tool — file pattern matching, mtime-sorted (newest first).
//
// Engine: ripgrep `--files --glob` when available (full gitignore fidelity),
// otherwise the fast-glob fallback from js-search.ts (root .gitignore only).

import path from "node:path"
import fsp from "node:fs/promises"
import { z } from "zod"

import { tool, type ToolArgs, type ToolHandlerExtra } from "../../kernel/define.ts"
import { toolError, toolText } from "../../kernel/result.ts"
import { detectRipgrep, runRipgrep } from "./rg.ts"
import { searchFiles } from "../../../platform/fs/gitignore.ts"
import { resolveToolPath } from "../../../platform/fs/paths.ts"
import { assertNotSecretRead } from "../../../policy/confinement/enforce.ts"
import type { CoreFileToolContext } from "./context.ts"
import { checkBashSpillAccess, getSessionBashSpillStore } from "../../state/bash-spill.ts"

export const MAX_FILES = 1000

export const globShape = {
  pattern: z
    .string()
    .min(1)
    .describe('Glob pattern to match files against (e.g. "**/*.ts", "src/**/*.test.tsx").'),
  path: z
    .string()
    .optional()
    .describe(
      "Directory to search in (absolute, or relative to the session working directory). Defaults to the working directory."
    ),
}

/**
 * Enumerate matching files (relative paths). Exported for the grep tool's
 * fallback and for tests.
 */
export async function enumerateGlob({
  pattern,
  root,
  signal,
}: {
  pattern: string
  root: string
  signal?: AbortSignal | undefined
}): Promise<{ files: string[]; truncated: boolean }> {
  const rgPath = await detectRipgrep()
  // Keep a bounded, newest-first selection, including files near the end of
  // the walk. Equal timestamps sort by path on both engines.
  const newest: { rel: string; mtime: number }[] = []
  const batch: string[] = []
  let count = 0
  let capped = false
  async function flush() {
    signal?.throwIfAborted()
    const stats = await Promise.all(
      batch.map(async (rel) => {
        const stat = await fsp.stat(path.join(root, rel)).catch(() => null)
        return { rel, mtime: stat?.mtimeMs ?? 0 }
      })
    )
    batch.length = 0
    newest.push(...stats)
    if (newest.length >= MAX_FILES * 2) keepNewest()
  }
  function keepNewest() {
    newest.sort((a, b) => b.mtime - a.mtime || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    if (newest.length > MAX_FILES) newest.length = MAX_FILES
  }
  async function* paths() {
    if (!rgPath) {
      yield* searchFiles(root, pattern, { signal })
      return
    }
    // Request newest paths first even if the runner's byte budget is hit.
    const { stdout, truncated } = await runRipgrep(
      [
        "--no-config",
        "--files",
        "--null",
        "--sortr",
        "modified",
        "--glob",
        pattern,
        "--glob",
        "!.git/**",
      ],
      { cwd: root, rgPath, signal }
    )
    capped = truncated
    let from = 0
    for (let i = stdout.indexOf("\0"); i >= 0; i = stdout.indexOf("\0", from)) {
      const rel = stdout.slice(from, i)
      yield path.sep === "\\" ? rel.replace(/\\/g, "/") : rel
      from = i + 1
    }
  }
  for await (const rel of paths()) {
    count++
    batch.push(rel)
    if (batch.length === 64) await flush()
  }
  if (batch.length) await flush()
  keepNewest()
  return { files: newest.map((s) => s.rel), truncated: capped || count > MAX_FILES }
}

export function createGlobTool({ cwd, sessionId, bashSpillStore }: CoreFileToolContext) {
  async function execGlob(args: ToolArgs<typeof globShape>, extra?: unknown) {
    try {
      const root = resolveToolPath(cwd, args.path ?? ".")
      assertNotSecretRead(cwd, root)
      const activeSpillStore = bashSpillStore ?? getSessionBashSpillStore(sessionId)
      const spillAccess = checkBashSpillAccess(root, activeSpillStore)
      if (!spillAccess.allowed) {
        return toolError(spillAccess.reason, "glob", {
          kind: "permission-denied",
          effects: "none",
        })
      }
      const { files, truncated } = await enumerateGlob({
        pattern: args.pattern,
        root,
        signal: (extra as ToolHandlerExtra | undefined)?.signal,
      })
      if (files.length === 0) return toolText("No files matched the pattern.")

      const note = truncated
        ? `\n… result capped at ${MAX_FILES} files — narrow the pattern or path.`
        : ""
      return toolText(`${files.join("\n")}${note}`)
    } catch (err) {
      return toolError(err, "glob")
    }
  }

  return tool(
    "glob",
    'Find files by glob pattern (e.g. "**/*.ts"). Results are sorted by modification time, newest first. Respects .gitignore. Read-only.',
    globShape,
    execGlob,
    { alwaysLoad: true }
  )
}
