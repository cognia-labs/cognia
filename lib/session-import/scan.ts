// Shared desktop-scan driver for per-file JSONL session sources (Claude Code,
// Codex, …). Walks the source's roots, reads each matching file ONCE, and turns
// it into a `SessionSummary` via the adapter's lightweight `summarizeFile` — no
// full parse, no `StoredMessage` allocation (see `AgentSessionSourceAdapter.
// summarizeFile`). The heavy `parseSession` is paid later, only for the
// sessions the user actually imports.

import { walkFiles } from "./fs"
import { everyBudget, mapBounded } from "./pacing"
import type { PickedSessionFile, SessionScanInput, SessionSummary } from "./types"

/** A file's raw content → its summary, or null when it holds no session. */
export type SummarizeFile = (content: string, locator: string) => SessionSummary | null

/**
 * In-flight `readTextFile` calls during a corpus scan. Each read is a Tauri
 * IPC whose cost is mostly transit, so eight lanes cut a serial scan's
 * wall time roughly eight-fold while keeping buffered file bodies bounded —
 * the old unbounded `Promise.all` pattern held the whole corpus at once.
 */
const SCAN_READ_LANES = 8

/**
 * Compute a deterministic, collision-free locator for a picked file.
 *
 * Browser and Capacitor file pickers leave `file.path` empty (`""`) for every
 * selected file (and directory picks or manual callers can occasionally supply
 * duplicate paths). Using a stable synthetic locator when `path` is empty or
 * duplicated guarantees each picked file keeps a distinct identity across
 * listing, UI selection, and parsing (A01).
 */
export function pickedFileLocator(
  file: PickedSessionFile,
  index: number,
  files: readonly PickedSessionFile[]
): string {
  const raw = file.path.trim()
  if (!raw) {
    const safeName = file.name.trim() || "file"
    return `picked://${index}/${safeName}`
  }
  let duplicatesBefore = 0
  for (let i = 0; i < index; i += 1) {
    if (files[i]!.path.trim() === raw) duplicatesBefore += 1
  }
  return duplicatesBefore > 0 ? `${raw}#${duplicatesBefore}` : raw
}

/** Return picked files with collision-free locators stamped into `.path`. */
export function normalizePickedSessionFiles(
  files: readonly PickedSessionFile[]
): PickedSessionFile[] {
  return files.map((file, index) => {
    const locator = pickedFileLocator(file, index, files)
    return locator === file.path ? file : { ...file, path: locator }
  })
}

/** Resolve a picked file by its exact locator (handling both raw and normalized inputs). */
export function findPickedFile(
  files: readonly PickedSessionFile[],
  locator: string
): PickedSessionFile | undefined {
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]!
    if (pickedFileLocator(file, index, files) === locator) return file
  }
  return files.find((file) => file.path === locator)
}

/**
 * List summaries for a per-file source, from either the desktop walk or the
 * hand-picked files. Reads each file exactly once and summarizes it cheaply.
 * Unreadable files and null summaries are skipped (and optionally reported via
 * `onError`); the result is newest-first.
 */
export async function scanFileSummaries(
  input: SessionScanInput,
  roots: string[],
  accept: (name: string) => boolean,
  summarize: SummarizeFile,
  onError?: (locator: string, error: unknown) => void
): Promise<SessionSummary[]> {
  const summaries: SessionSummary[] = []
  const budget = everyBudget()

  if (input.pickedFiles?.length) {
    for (let index = 0; index < input.pickedFiles.length; index += 1) {
      const file = input.pickedFiles[index]!
      if (!accept(file.name)) continue
      await budget()
      const locator = pickedFileLocator(file, index, input.pickedFiles)
      const summary = summarize(file.content, locator)
      if (summary) summaries.push(summary)
    }
    return sortNewestFirst(summaries)
  }

  for (const root of roots) {
    const files = await walkFiles(input.fs, root, accept, 0, onError)
    const scanned = await mapBounded(files, SCAN_READ_LANES, async (file) => {
      await budget()
      let content: string
      try {
        content = await input.fs.readTextFile(file)
      } catch (err) {
        onError?.(file, err)
        // Skip an unreadable transcript rather than sinking the whole scan.
        return null
      }
      return summarize(content, file)
    })
    for (const summary of scanned) {
      if (summary) summaries.push(summary)
    }
  }
  return sortNewestFirst(summaries)
}

function sortNewestFirst(summaries: SessionSummary[]): SessionSummary[] {
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
}
