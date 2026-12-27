// Core `read` tool — Claude Code-compatible file reader for the ai-sdk path.
//
// cat -n style numbering, offset/limit windowing, per-line and total output
// caps with continuation hints, directory listings, and binary detection.
// Every successful file read is recorded into the session read-tracker so
// write/edit can enforce read-before-write.

import path from "node:path"
import { createHash } from "node:crypto"
import fsp from "node:fs/promises"
import { z } from "zod"
import type { Stats } from "node:fs"

import { tool, type ToolArgs, type ToolHandlerExtra } from "../../kernel/define.ts"
import { toolError, toolText, toolImage } from "../../kernel/result.ts"
import { looksBinary } from "./js-search.ts"
import { resolveToolPath } from "../../../platform/fs/paths.ts"
import { assertNotSecretRead } from "../../../policy/confinement/enforce.ts"
import {
  imageMimeFor,
  modelSupportsImageInput,
  readImageBlock,
  renderNotebook,
  extractPdfText,
} from "./read-media.ts"
import type { CoreFileToolContext } from "./context.ts"
import { checkBashSpillAccess, getSessionBashSpillStore } from "../../state/bash-spill.ts"

export const DEFAULT_LIMIT = 2000
export const MAX_LINE_CHARS = 2000
export const MAX_OUTPUT_BYTES = 50 * 1024

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg"])

export const readShape = {
  file_path: z
    .string()
    .min(1)
    .describe("Path to the file to read (absolute, or relative to the session working directory)."),
  offset: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "1-based line number to start reading from. Use with limit to page through large files."
    ),
  column: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "1-based UTF-16 column on the first requested line. Use the returned column to resume a long line."
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(`Maximum number of lines to read (default ${DEFAULT_LIMIT}).`),
}

/** Number `lines` cat -n style from `startLine`, clipping over-long lines. */
export function formatCatN(lines: readonly string[], startLine: number): string {
  return lines
    .map((line, i) => {
      const text =
        line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}… (line truncated)` : line
      return `${String(startLine + i).padStart(6)}\t${text}`
    })
    .join("\n")
}

// Hash the exact bytes once per file version. Only every 256th line needs
// a seek position; text and buffers never live in the session cache.
const STRIDE = 256
const BLOCK_BYTES = 64 * 1024
interface TextIndex {
  stat: Stats
  version: string
  offsets: number[]
  totalLines: number
}

function sameFile(a: Stats, b: Stats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.ctimeMs === b.ctimeMs &&
    a.mtimeMs === b.mtimeMs
  )
}

async function indexText(
  file: fsp.FileHandle,
  stat: Stats,
  signal?: AbortSignal
): Promise<TextIndex | null> {
  const hash = createHash("sha256")
  const offsets = [0]
  const buf = Buffer.allocUnsafe(Math.min(256 * 1024, stat.size))
  let totalLines = 1
  for (let pos = 0; pos < stat.size;) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(buf, 0, buf.length, pos)
    if (!bytesRead) throw new Error("File changed during read. Read it again.")
    const chunk = buf.subarray(0, bytesRead)
    if (!pos && looksBinary(chunk)) return null
    if (!pos && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) offsets[0] = 3
    hash.update(chunk)
    for (let i = 0; i < bytesRead; i++) {
      if (chunk[i] !== 10) continue
      if (totalLines++ % STRIDE === 0) offsets.push(pos + i + 1)
    }
    pos += bytesRead
  }
  if (stat.size === offsets[0]) totalLines = 0
  return { stat, version: hash.digest("hex"), offsets, totalLines }
}

async function readPage(
  file: fsp.FileHandle,
  index: TextIndex,
  start: number,
  limit: number,
  column: number,
  signal?: AbortSignal
) {
  const block = Math.floor((start - 1) / STRIDE)
  let lineNo = block * STRIDE + 1
  let position = index.offsets[block]!
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true })
  const buf = Buffer.allocUnsafe(Math.min(BLOCK_BYTES, index.stat.size))
  const rows: string[] = []
  let bytes = 0
  let skip = column - 1
  let line = ""
  let nextColumn: number | undefined
  let clipped = false
  // Decode only the requested page. A very long line stops this page at a
  // resumable column instead of dropping its tail or retaining it in memory.
  page: while (lineNo <= index.totalLines && rows.length < limit) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(buf, 0, buf.length, position)
    position += bytesRead
    const eof = position >= index.stat.size
    if (!bytesRead && !eof) throw new Error("File changed during read. Read it again.")
    const text = decoder.decode(buf.subarray(0, bytesRead), { stream: !eof })
    let from = 0
    while (from <= text.length) {
      const nl = text.indexOf("\n", from)
      const to = nl < 0 ? text.length : nl
      if (lineNo >= start) {
        const ignored = Math.min(skip, to - from)
        skip -= ignored
        line += text.slice(from + ignored, Math.min(to, from + ignored + MAX_LINE_CHARS + 2))
        if (nl < 0 && !eof && line.length <= MAX_LINE_CHARS + 1) break
        if (line.endsWith("\r") && nl >= 0) line = line.slice(0, -1)
        if (skip || (lineNo === start && column > 1 && /^[\uDC00-\uDFFF]/.test(line))) {
          throw new Error(
            "Invalid column on line " + lineNo + ". Use the returned continuation column."
          )
        }
        let end = MAX_LINE_CHARS
        if (line.length > end && /[\uD800-\uDBFF]/.test(line[end - 1]!)) end--
        const partial = line.length > end
        const row =
          String(lineNo).padStart(6) +
          "\t" +
          (partial ? line.slice(0, end) + "… (line truncated)" : line)
        const size = Buffer.byteLength(row) + (rows.length ? 1 : 0)
        if (bytes + size > MAX_OUTPUT_BYTES) {
          clipped = true
          break page
        }
        rows.push(row)
        bytes += size
        if (partial) {
          nextColumn = (lineNo === start ? column : 1) + end
          clipped = true
          break page
        }
        if (rows.length === limit) break page
        line = ""
      }
      if (nl < 0) break
      lineNo++
      from = nl + 1
    }
    if (eof) break
  }
  return { body: rows.join("\n"), lastShown: start + rows.length - 1, nextColumn, clipped }
}

export function createReadTool({
  cwd,
  readTracker,
  model,
  provider,
  sessionId,
  bashSpillStore,
}: CoreFileToolContext = {}) {
  const indexes = new Map<string, TextIndex>()
  async function execRead(args: ToolArgs<typeof readShape>, extra?: ToolHandlerExtra) {
    const signal = extra?.signal
    try {
      signal?.throwIfAborted()
      const abs = resolveToolPath(cwd, args.file_path)
      assertNotSecretRead(cwd, abs)
      const activeSpillStore = bashSpillStore ?? getSessionBashSpillStore(sessionId)
      const spillAccess = checkBashSpillAccess(abs, activeSpillStore)
      if (!spillAccess.allowed) {
        return toolError(spillAccess.reason, "read", {
          kind: "permission-denied",
          effects: "none",
        })
      }
      let st: Stats
      try {
        st = await fsp.stat(abs)
      } catch {
        return toolError(`file not found: ${abs}`)
      }

      const ext = path.extname(abs).toLowerCase()

      // Jupyter notebook — render cells as readable text instead of raw JSON.
      if (st.isFile() && ext === ".ipynb") {
        try {
          const raw = await fsp.readFile(abs, { encoding: "utf8", signal })
          const rendered = renderNotebook(raw)
          signal?.throwIfAborted()
          readTracker?.record(abs, st)
          return toolText(rendered)
        } catch (err) {
          return toolError(
            `could not parse notebook ${abs}: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }

      // Image — return a real image content block when the model accepts
      // images; otherwise an honest redirect (the @-attachment pipeline and
      // vision-capable models are the supported paths).
      if (st.isFile() && imageMimeFor(abs)) {
        if (modelSupportsImageInput(provider, model)) {
          const img = await readImageBlock(abs)
          if (img.ok) {
            signal?.throwIfAborted()
            readTracker?.record(abs, st)
            return toolImage(img.data, img.mimeType, `${abs} (${img.size} bytes)`)
          }
          if (img.reason === "too_large") {
            return toolText(
              `${abs} is an image but exceeds the inline limit (${img.size} bytes). Use file_info / file_hash for metadata.`
            )
          }
        }
        return toolText(
          `${abs} is an image file (${st.size} bytes). The active model cannot accept image input — switch to a vision-capable model or attach it with @${args.file_path} in your message.`
        )
      }

      // PDF — extract page text with pdfjs (Node-safe). MCP tool results carry
      // no document type, so we can't inline the original; when extraction
      // fails we fall back to the honest @-attachment redirect.
      if (st.isFile() && ext === ".pdf") {
        const pdf = await extractPdfText(abs)
        if (pdf.ok && pdf.text.trim().length > 0) {
          signal?.throwIfAborted()
          readTracker?.record(abs, st)
          const note = pdf.truncated
            ? `\n\n(showing the first ${pdf.shown} of ${pdf.pages} pages; attach with @${args.file_path} to send the original PDF as a document)`
            : `\n\n(extracted text from a ${pdf.pages}-page PDF; attach with @${args.file_path} to send the original document)`
          return toolText(`${pdf.text}${note}`)
        }
        return toolText(
          `${abs} is a PDF (${st.size} bytes) and its text could not be extracted. Attach it with @${args.file_path} in your message to send it as a document, or use file_info for metadata.`
        )
      }

      if (st.isDirectory()) {
        const entries = await fsp.readdir(abs, { withFileTypes: true })
        entries.sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
          return a.name < b.name ? -1 : 1
        })
        const listing = entries.slice(0, 500).map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        const note =
          entries.length > 500
            ? `\n… ${entries.length - 500} more entries (use ls with a deeper path)`
            : ""
        return toolText(`${abs} is a directory. Contents:\n${listing.join("\n")}${note}`)
      }
      if (!st.isFile()) return toolError(`not a regular file: ${abs}`)

      const file = await fsp.open(abs, "r")
      const start = args.offset ?? 1
      const column = args.column ?? 1
      let index = indexes.get(abs)
      let page
      try {
        if (!index || !sameFile(index.stat, st)) {
          index = (await indexText(file, st, signal)) ?? undefined
          if (!index) {
            const kind = IMAGE_EXTS.has(ext) ? "an image" : "a binary"
            return toolText(
              abs +
                " is " +
                kind +
                " file (" +
                st.size +
                " bytes). The core read tool cannot display its contents; use file_info or file_hash for metadata."
            )
          }
        }
        if (start > index.totalLines && index.totalLines) {
          return toolError(
            "offset " + start + " is beyond the end of the file (" + index.totalLines + " lines)"
          )
        }
        if (index.totalLines)
          page = await readPage(file, index, start, args.limit ?? DEFAULT_LIMIT, column, signal)
        if (!sameFile(st, await file.stat()))
          return toolError("File changed during read. Read it again.")
      } finally {
        await file.close()
      }
      signal?.throwIfAborted()
      if (!sameFile(st, await fsp.stat(abs)))
        return toolError("File changed during read. Read it again.")
      signal?.throwIfAborted()
      indexes.delete(abs)
      if (indexes.size === 8) indexes.delete(indexes.keys().next().value!)
      indexes.set(abs, index)
      const { version, totalLines } = index
      readTracker?.record(abs, { mtimeMs: st.mtimeMs, size: st.size, sha256: version })
      if (!page) return toolText("(" + abs + " is empty — 0 bytes)")
      const { body, lastShown, nextColumn, clipped } = page
      const hasMore = lastShown < totalLines
      const resume = nextColumn
        ? "offset=" + lastShown + " column=" + nextColumn
        : hasMore
          ? "offset=" + (lastShown + 1)
          : ""
      const hint = resume
        ? "\n\n(showing lines " +
          start +
          "-" +
          lastShown +
          " of " +
          totalLines +
          "; continue with " +
          resume +
          ")"
        : ""
      const truncated = clipped || column > 1
      const observed = {
        path: abs,
        version,
        start,
        end: lastShown,
        totalLines,
        complete: start === 1 && !hasMore && !truncated,
        truncated,
        ...(column > 1 ? { column } : {}),
        ...(nextColumn ? { nextColumn } : {}),
      }
      const output = "[Read: " + JSON.stringify(observed) + "]\n" + body + hint
      readTracker?.recordOutput?.(abs, output)
      return toolText(output)
    } catch (err) {
      return toolError(err, "read")
    }
  }

  return tool(
    "read",
    "Read a text file with line numbers (cat -n style), up to 50 KiB per page. Follow the returned offset to continue large files; use local computation for bulk data analysis. Lists directories; detects binary files. Always read a file before editing it.",
    readShape,
    execRead,
    { alwaysLoad: true }
  )
}
