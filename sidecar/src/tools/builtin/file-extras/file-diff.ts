// file_diff — unified diff between two files (read-only).

import fsp from "node:fs/promises"
import { z } from "zod"
import { createPatch, formatPatch } from "diff"
import { isMainThread, parentPort, workerData, Worker } from "node:worker_threads"

import { toolError, toolText } from "../../kernel/result.ts"
import { ensureExists } from "../../../platform/fs/stat.ts"
import { headTruncate } from "../../../shared/text/truncate.ts"
import { tool, type ToolArgs, type ToolHandlerExtra } from "../../kernel/define.ts"

const MAX_DIFF_BYTES = 5 * 1024 * 1024 // 5 MB per side; bigger files refuse the diff
// Two near-5 MB files can produce a multi-MB patch; cap the model-facing text
// (git_diff does the same via trimTail) so a single diff can't flood context.
const MAX_PATCH_CHARS = 256 * 1024

const fileDiffShape = {
  pathA: z.string().min(1).describe("Absolute path to the original file."),
  pathB: z.string().min(1).describe("Absolute path to the modified file."),
  context: z
    .number()
    .int()
    .min(0)
    .max(20)
    .default(3)
    .describe("Number of context lines around each hunk."),
}

type DiffInput = { name: string; a: string; b: string; context: number }
const ROLE = "cognia-file-diff"
export const COMPILED_WORKER_ENTRY = "./sidecar/src/tools/builtin/file-extras/file-diff.ts"

// Bound Myers' search. When there is no short edit script, a single
// replacement hunk still round-trips the exact bytes (including final EOL).
function patchFor({ name, a, b, context }: DiffInput) {
  const patch = createPatch(name, a, b, "", "", { context, maxEditLength: 768 })
  if (patch !== undefined) return patch
  const lines: string[] = []
  function append(value: string, prefix: string) {
    let count = 0
    for (let pos = 0; pos < value.length;) {
      const nl = value.indexOf("\n", pos)
      lines.push(prefix + value.slice(pos, nl < 0 ? value.length : nl))
      count++
      if (nl < 0) {
        lines.push("\\ No newline at end of file")
        break
      }
      pos = nl + 1
    }
    return count
  }
  const oldLines = append(a, "-")
  const newLines = append(b, "+")
  return formatPatch({
    oldFileName: name,
    newFileName: name,
    oldHeader: "",
    newHeader: "",
    hunks: [{ oldStart: 1, newStart: 1, oldLines, newLines, lines }],
  })
}

// The current module is also the worker entry, as in CodeGraph extraction.
if (!isMainThread && workerData?.role === ROLE && parentPort) {
  parentPort.postMessage(headTruncate(patchFor(workerData), MAX_PATCH_CHARS))
}

async function diffText(input: DiffInput, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const { a, b } = input
  if (a === b) return headTruncate(createPatch(input.name, "", ""), MAX_PATCH_CHARS)
  if (
    a.length + b.length < 128 * 1024 &&
    (a.match(/\n/g)?.length ?? 0) + (b.match(/\n/g)?.length ?? 0) < 512
  ) {
    return headTruncate(patchFor(input), MAX_PATCH_CHARS)
  }
  const standalone = (globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun
    ?.isStandaloneExecutable
  const worker = new Worker(standalone ? COMPILED_WORKER_ENTRY : new URL(import.meta.url), {
    workerData: { role: ROLE, ...input },
    execArgv: [],
  })
  const abort = () => {
    void worker.terminate()
  }
  signal?.addEventListener("abort", abort, { once: true })
  try {
    return await new Promise<ReturnType<typeof headTruncate>>((resolve, reject) => {
      worker.once("message", resolve)
      worker.once("error", reject)
      worker.once("exit", (code) =>
        reject(signal?.reason ?? new Error("Diff worker exited without a result (" + code + ")"))
      )
    })
  } finally {
    signal?.removeEventListener("abort", abort)
  }
}

async function execFileDiff(args: ToolArgs<typeof fileDiffShape>, extra?: ToolHandlerExtra) {
  try {
    const [stA, stB] = await Promise.all([ensureExists(args.pathA), ensureExists(args.pathB)])
    if (!stA.isFile() || !stB.isFile()) {
      return toolError("both inputs must be regular files")
    }
    if (stA.size > MAX_DIFF_BYTES || stB.size > MAX_DIFF_BYTES) {
      return toolError("file too large to diff (> 5 MB)")
    }
    const [a, b] = await Promise.all([
      fsp.readFile(args.pathA, { encoding: "utf8", signal: extra?.signal }),
      fsp.readFile(args.pathB, { encoding: "utf8", signal: extra?.signal }),
    ])
    const { text, truncated } = await diffText(
      { name: args.pathA, a, b, context: args.context },
      extra?.signal
    )
    const guidance = truncated
      ? "\n(diff truncated — the files differ by more than 256 KB; diff smaller regions or use a lower context.)"
      : ""
    return toolText(`${text}${guidance}`)
  } catch (err) {
    return toolError(err, "file_diff")
  }
}

export const fileDiffTool = tool(
  "file_diff",
  "Produce a unified diff between two files (read-only). Returns the patch text.",
  fileDiffShape,
  execFileDiff,
  { alwaysLoad: true }
)

export { execFileDiff }
