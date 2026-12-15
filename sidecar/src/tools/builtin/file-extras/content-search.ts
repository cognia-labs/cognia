// content_search — search file contents under a directory (read-only).

import { assertPatternLength, boundedRegexScan } from "../../kernel/regex-scan.ts"
import path from "node:path"
import { createReadStream } from "node:fs"
import { z } from "zod"

import { toolError, toolText } from "../../kernel/result.ts"
import { statOrNull } from "../../../platform/fs/stat.ts"
import { searchFiles } from "../../../platform/fs/gitignore.ts"
import { tool, type ToolArgs, type ToolHandlerExtra } from "../../kernel/define.ts"

const MAX_CONTENT_MATCH_RESULTS = 500
const MAX_FILE_READ_BYTES = 5 * 1024 * 1024 // skip files larger than 5 MB
// Files are scanned in fast-glob (deterministic) order but READ concurrently in
// batches of this size — the previous one-file-at-a-time await chain serialized
// every stat+read, which dominated wall-clock on large trees. Batching keeps
// the match ordering and the stop-at-cap semantics identical while overlapping
// the IO.
const READ_CONCURRENCY = 16

/** Scan one file, returning its match rows in line order (empty on skip/error). */
interface MatchRow {
  file: string
  line: number
  text: string
}

interface Skipped {
  large: number
  unreadable: number
}

async function scanFile(
  root: string,
  rel: string,
  matcher: RegExp,
  limit: number,
  skipped: Skipped,
  signal?: AbortSignal
): Promise<MatchRow[]> {
  signal?.throwIfAborted()
  const abs = path.join(root, rel)
  const stat = await statOrNull(abs)
  if (!stat || stat.size > MAX_FILE_READ_BYTES) {
    if (stat) skipped.large++
    else skipped.unreadable++
    return []
  }
  const rows: MatchRow[] = []
  let lineNo = 0
  const scanLine = (line: string) => {
    lineNo++
    const index = line.search(matcher)
    if (index < 0) return
    let from = Math.max(0, Math.min(index - 150, line.length - 400))
    if (from && /[\uDC00-\uDFFF]/.test(line[from]!)) from--
    let to = from + 400
    if (to < line.length && /[\uD800-\uDBFF]/.test(line[to - 1]!)) to--
    rows.push({
      file: rel,
      line: lineNo,
      text: line.slice(from, to),
      ...(from ? { column: from + 1 } : {}),
    })
  }
  try {
    let pending = ""
    for await (const chunk of createReadStream(abs, { encoding: "utf8", signal })) {
      signal?.throwIfAborted()
      const text = pending + chunk
      boundedRegexScan(() => {
        let start = 0
        for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", start)) {
          scanLine(text.slice(start, text[end - 1] === "\r" ? end - 1 : end))
          if (rows.length === limit) return
          start = end + 1
        }
        pending = text.slice(start)
      })
      if (rows.length === limit) return rows
    }
    boundedRegexScan(() => scanLine(pending))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error
    signal?.throwIfAborted()
    skipped.unreadable++
  }
  return rows
}

const contentSearchShape = {
  directory: z.string().min(1).describe("Absolute root directory to search."),
  pattern: z.string().min(1).describe("Substring or regex to search for."),
  regex: z.boolean().default(false).describe("Treat pattern as a regular expression."),
  caseSensitive: z.boolean().default(false).describe("Match case-sensitively."),
  extensions: z.array(z.string()).optional().describe("Restrict to these file extensions."),
  recursive: z.boolean().default(true).describe("Walk subdirectories."),
  respectGitignore: z
    .boolean()
    .default(true)
    .describe("Skip files ignored by .gitignore (root + nested). Set false to search everything."),
  includeHidden: z
    .boolean()
    .optional()
    .describe("Include hidden files and directories. Off by default."),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(MAX_CONTENT_MATCH_RESULTS)
    .default(100)
    .describe("Cap on the number of match rows returned."),
}

async function execContentSearch(
  args: ToolArgs<typeof contentSearchShape>,
  extra?: ToolHandlerExtra
) {
  try {
    const signal = extra?.signal
    signal?.throwIfAborted()
    const root = path.resolve(args.directory)
    const rootStat = await statOrNull(root)
    if (!rootStat || !rootStat.isDirectory()) return toolError(`not a directory: ${root}`)
    const flags = args.caseSensitive ? "" : "i"
    if (args.regex) assertPatternLength(args.pattern)
    const matcher = args.regex
      ? new RegExp(args.pattern, flags)
      : new RegExp(args.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags)
    const files = searchFiles(root, args.recursive ? "**/*" : "*", {
      ...args,
      signal,
      includeHidden: args.includeHidden ?? false,
    })
    const skipped: Skipped = { large: 0, unreadable: 0 }
    const matches: MatchRow[] = []
    const batch: string[] = []
    const scanBatch = async () => {
      const remaining = args.maxResults + 1 - matches.length
      const results = await Promise.all(
        batch.map((rel) => scanFile(root, rel, matcher, remaining, skipped, signal))
      )
      batch.length = 0
      for (const rows of results) {
        matches.push(...rows)
        if (matches.length > args.maxResults) return
      }
    }
    for await (const file of files) {
      batch.push(file)
      if (batch.length >= Math.min(READ_CONCURRENCY, args.maxResults + 1 - matches.length)) {
        await scanBatch()
        if (matches.length > args.maxResults) break
      }
    }
    if (batch.length) await scanBatch()
    signal?.throwIfAborted()
    const notes: string[] = []
    if (matches.length > args.maxResults) {
      matches.length = args.maxResults
      notes.push(
        "result capped at " +
          args.maxResults +
          " matches — more exist; narrow the pattern, extensions, or directory."
      )
    }
    if (skipped.large)
      notes.push(skipped.large + " files over 5 MiB skipped. Use read on the specific file.")
    if (skipped.unreadable) notes.push(skipped.unreadable + " files could not be read.")
    return toolText({
      matches,
      truncated: notes.length > 0,
      scope: {
        includeHidden: args.includeHidden === true,
        respectGitignore: args.respectGitignore !== false,
      },
      ...(notes.length ? { note: notes.join(" ") } : {}),
    })
  } catch (err) {
    return toolError(err, "content_search")
  }
}

export const contentSearchTool = tool(
  "content_search",
  "Search file contents under a directory for a substring or regex. Respects .gitignore (root + nested) by default. Read-only. Returns line numbers.",
  contentSearchShape,
  execContentSearch
)

export { execContentSearch }
