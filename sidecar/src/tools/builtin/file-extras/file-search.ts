// file_search — list files under a directory by glob + extension (read-only).

import path from "node:path"
import { z } from "zod"

import { toolError, toolText } from "../../kernel/result.ts"
import { statOrNull } from "../../../platform/fs/stat.ts"
import { searchFiles } from "../../../platform/fs/gitignore.ts"
import { tool, type ToolArgs, type ToolHandlerExtra } from "../../kernel/define.ts"

const MAX_LIST_ITEMS = 5000

const fileSearchShape = {
  directory: z.string().min(1).describe("Absolute root directory to search."),
  pattern: z
    .string()
    .optional()
    .describe(
      "Glob pattern (e.g., '**/*.ts'). When omitted lists every entry under the directory."
    ),
  extensions: z
    .array(z.string())
    .optional()
    .describe("Filter to files with these extensions (e.g., ['ts','tsx'])."),
  recursive: z.boolean().default(true).describe("Whether to recurse into subdirectories."),
  respectGitignore: z
    .boolean()
    .default(true)
    .describe("Skip files ignored by .gitignore (root + nested). Set false to list everything."),
  exactTotal: z
    .boolean()
    .optional()
    .describe("Count all matches. By default total is a lower bound when results are capped."),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIST_ITEMS)
    .default(200)
    .describe("Hard cap on returned entries."),
}

async function execFileSearch(args: ToolArgs<typeof fileSearchShape>, extra?: ToolHandlerExtra) {
  try {
    const signal = extra?.signal
    signal?.throwIfAborted()
    const root = path.resolve(args.directory)
    const st = await statOrNull(root)
    if (!st || !st.isDirectory()) return toolError(`not a directory: ${root}`)
    const pattern = args.pattern ?? (args.recursive ? "**/*" : "*")
    const results: string[] = []
    let total = 0
    for await (const file of searchFiles(root, pattern, { ...args, signal })) {
      total++
      if (results.length < args.maxResults) results.push(file)
      else if (!args.exactTotal) break
    }
    const truncated = total > results.length
    return toolText({
      total,
      totalExact: !truncated || args.exactTotal === true,
      truncated,
      ...(truncated
        ? {
            note:
              "result capped at " +
              args.maxResults +
              " files - more exist; narrow the pattern, extensions, or directory.",
          }
        : {}),
      results,
    })
  } catch (err) {
    return toolError(err, "file_search")
  }
}

export const fileSearchTool = tool(
  "file_search",
  "List files under a directory matching an optional glob pattern and extension filter. Respects .gitignore (root + nested) by default. Read-only.",
  fileSearchShape,
  execFileSearch
)

export { execFileSearch }
