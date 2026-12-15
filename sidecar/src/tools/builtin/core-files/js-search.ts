// Pure-JS search fallback for the core grep/glob tools, used when ripgrep is
// not installed. Enumeration goes through fast-glob (already a sidecar dep)
// with gitignore-derived ignore patterns from `platform/fs/gitignore.ts`; content
// matching is line-based regex in JS. Deterministic ordering throughout so
// repeated identical calls serialize identically (prompt-cache stability).

import { assertPatternLength, boundedRegexScan } from "../../kernel/regex-scan.ts"
import path from "node:path"
import fsp from "node:fs/promises"

import { searchFiles } from "../../../platform/fs/gitignore.ts"

const MAX_FILE_BYTES = 4 * 1024 * 1024 // skip files >4 MB in the JS engine
const BINARY_SNIFF_BYTES = 8 * 1024
/** Files read concurrently per chunk — bounds open FDs while overlapping I/O
 * latency (the previous sequential read was the JS-engine bottleneck). */
const READ_CONCURRENCY = 24

/** Extensions we treat as binary by name, so we never even read them. Catches
 * the bulk of non-text files cheaply; anything not listed still gets the NUL
 * sniff. */
const BINARY_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "bmp",
  "ico",
  "webp",
  "tif",
  "tiff",
  "avif",
  "heic",
  "mp3",
  "wav",
  "flac",
  "ogg",
  "m4a",
  "aac",
  "mp4",
  "mov",
  "avi",
  "mkv",
  "webm",
  "wmv",
  "flv",
  "zip",
  "gz",
  "tar",
  "tgz",
  "bz2",
  "xz",
  "7z",
  "rar",
  "zst",
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "exe",
  "dll",
  "so",
  "dylib",
  "bin",
  "o",
  "a",
  "obj",
  "class",
  "wasm",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "png",
  "psd",
  "sketch",
  "db",
  "sqlite",
  "sqlite3",
  "pyc",
])

/** One matching line: 1-based, relative to the search root. */
export interface GrepMatch {
  file: string
  line: number
  text: string
}

/** True when a relative path's extension is a known-binary type. */
export function hasBinaryExtension(rel: string): boolean {
  const dot = rel.lastIndexOf(".")
  if (dot < 0) return false
  return BINARY_EXTENSIONS.has(rel.slice(dot + 1).toLowerCase())
}

/** A buffer is "binary" when its first 8 KB contain a NUL byte. */
export function looksBinary(buf: Uint8Array): boolean {
  const upto = Math.min(buf.length, BINARY_SNIFF_BYTES)
  for (let i = 0; i < upto; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

/**
 * Enumerate files matching a glob pattern. Results are RELATIVE to `cwd`,
 * sorted lexicographically (callers re-sort by mtime when needed).
 */
export async function jsGlob({
  pattern,
  cwd,
  cap = 1000,
  signal,
}: {
  pattern: string
  cwd: string
  cap?: number
  signal?: AbortSignal | undefined
}): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = []
  let truncated = false
  for await (const file of searchFiles(cwd, pattern, { signal })) {
    if (files.length === cap) {
      truncated = true
      break
    }
    files.push(file)
  }
  files.sort()
  return { files, truncated }
}

/**
 * Line-based regex search over the files matched by `glob` (default: all
 * files) under `root`.
 *
 * `matches` is sorted by (file, line). `line` is 1-based. With `multiline`,
 * the match is reported at the line where it starts.
 */
export async function jsGrep({
  pattern,
  root,
  glob,
  ignoreCase,
  multiline,
  cap = 2000,
  signal,
}: {
  pattern: string
  root: string
  glob?: string | undefined
  ignoreCase?: boolean | undefined
  multiline?: boolean | undefined
  cap?: number
  signal?: AbortSignal | undefined
}): Promise<{ matches: GrepMatch[]; truncated: boolean; fileCount: number; note?: string }> {
  const flags = `${ignoreCase ? "i" : ""}${multiline ? "ms" : ""}`
  // Validate the pattern once up front so a bad regex fails loudly.
  assertPatternLength(pattern)
  const re = new RegExp(pattern, flags)

  const { files, truncated: fileLimit } = await jsGlob({
    pattern: glob ?? "**/*",
    cwd: root,
    cap: 50_000,
    signal,
  })
  // Drop known-binary files by extension up front so we never read them.
  const candidates = files.filter((rel) => !hasBinaryExtension(rel))
  const matches: GrepMatch[] = []
  let truncated = false
  let large = 0,
    unreadable = 0

  // Read in bounded-concurrency chunks (I/O overlap) while preserving the
  // original file order for scanning, so output and the cap short-circuit stay
  // deterministic across identical calls.
  outer: for (let start = 0; start < candidates.length; start += READ_CONCURRENCY) {
    if (matches.length >= cap) {
      truncated = true
      break
    }
    signal?.throwIfAborted()
    const chunk = candidates.slice(start, start + READ_CONCURRENCY)
    const bufs = await Promise.all(
      chunk.map(async (rel) => {
        try {
          const st = await fsp.stat(path.join(root, rel))
          if (!st.isFile()) return null
          if (st.size > MAX_FILE_BYTES) {
            large++
            return null
          }
          return await fsp.readFile(path.join(root, rel), { signal })
        } catch {
          signal?.throwIfAborted()
          unreadable++
          return null
        }
      })
    )

    for (let ci = 0; ci < chunk.length; ci++) {
      if (matches.length >= cap) {
        truncated = true
        break outer
      }
      const rel = chunk[ci]!
      const buf = bufs[ci]
      if (!buf || looksBinary(buf)) continue
      const content = buf.toString("utf-8")

      boundedRegexScan(() => {
        if (multiline) {
          // Multiline: run against the whole content, report the start line of
          // each match. Split into lines ONCE and track the line number with a
          // monotonic newline counter — exec() yields matches in non-decreasing
          // index order, so we never rescan from the start (the previous
          // slice(0,index).split() per match was O(matches × fileSize)).
          const g = new RegExp(pattern, flags.includes("g") ? flags : `g${flags}`)
          const fileLines = content.split("\n")
          let scanPos = 0
          let scanLine = 1
          let m: RegExpExecArray | null
          while ((m = g.exec(content)) !== null) {
            while (scanPos < m.index) {
              if (content.charCodeAt(scanPos) === 10 /* \n */) scanLine++
              scanPos++
            }
            matches.push({ file: rel, line: scanLine, text: fileLines[scanLine - 1] ?? "" })
            if (matches.length >= cap) {
              truncated = true
              break
            }
            if (m.index === g.lastIndex) g.lastIndex++ // zero-width safety
          }
        } else {
          const lines = content.split("\n")
          for (let li = 0; li < lines.length; li++) {
            if (re.test(lines[li]!)) {
              matches.push({ file: rel, line: li + 1, text: lines[li]! })
              if (matches.length >= cap) {
                truncated = true
                break
              }
            }
          }
        }
      })
    }
  }

  matches.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1))
  const notes = []
  if (fileLimit) notes.push("File limit reached (50000). Narrow the path or glob.")
  if (large) notes.push(large + " files larger than 4 MiB skipped. Use read for a specific file.")
  if (unreadable) notes.push(unreadable + " files could not be read.")
  if (truncated) notes.push("Match limit reached. Narrow the pattern.")
  return {
    matches,
    truncated: notes.length > 0,
    fileCount: new Set(matches.map((m) => m.file)).size,
    ...(notes.length ? { note: notes.join(" ") } : {}),
  }
}
