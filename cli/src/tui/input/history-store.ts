/**
 * Persistent composer history, stored as newline-delimited entries in
 * `~/.cognia/history.json` (a `.json` extension by convention with the rest of
 * the CLI home). Embedded newlines and backslashes are escaped.
 *
 * Pure core: the fs reader/writer is injected so this unit-tests without disk.
 * The store is best-effort — a read-only home or a corrupt file degrades to an
 * empty history rather than breaking the session.
 */
import path from "node:path"
import fs from "node:fs"

import {
  HISTORY_FILE_NAME,
  HISTORY_LIMIT,
  capHistory,
  parseHistory,
  serializeHistory,
} from "@/lib/cli-bridge/history-format"

import { withFileLockSync } from "../../plugin/file-lock"
import { writeAtomicFileSync } from "../../util/fs"

export interface HistoryStoreDeps {
  readFile?: (absPath: string) => string | null
  writeFile?: (absPath: string, data: string) => void
}

/** Absolute path to the history file for a given home dir. */
export function historyPath(home: string): string {
  return path.join(home, HISTORY_FILE_NAME)
}

interface HistorySnapshot {
  file: string
  version: string
  entries: string[]
  count: number
  needsNewline: boolean
}

// One CLI home is active at a time. Another terminal may append or atomically
// replace the file, so reuse a snapshot only while its revision still matches.
let cached: HistorySnapshot | undefined
function revision(file: string): string {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false })
  return stat ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : ""
}

function snapshot(file: string, read?: HistoryStoreDeps["readFile"]): HistorySnapshot {
  const version = revision(file)
  if (!read && cached?.file === file && cached.version === version) return cached
  const raw = read ? (read(file) ?? "") : version ? fs.readFileSync(file, "utf8") : ""
  const entries = parseHistory(raw)
  cached = {
    file,
    version,
    entries: capHistory(entries),
    count: entries.length,
    needsNewline: !!raw && !raw.endsWith("\n"),
  }
  return cached
}

/** Load persisted history (oldest → newest), capped, or [] when absent. */
export function loadHistory(home: string, deps: HistoryStoreDeps = {}): string[] {
  const file = historyPath(home)
  if (deps.readFile) return capHistory(parseHistory(deps.readFile(file) ?? ""))
  try {
    return snapshot(file).entries.slice()
  } catch {
    return []
  }
}

/**
 * Append a single escaped line on ordinary sends. Compact the journal in
 * batches so being at the history limit does not make every send a rewrite.
 * Both append and replacement take the same lock across CLI processes.
 */
export function appendHistory(home: string, entry: string, deps: HistoryStoreDeps = {}): string[] {
  const file = historyPath(home)
  if (!entry.trim()) return loadHistory(home, deps)
  let entries: string[] = []
  try {
    if (deps.writeFile) {
      const prior = loadHistory(home, deps)
      if (prior.at(-1) === entry) return prior
      entries = capHistory([...prior, entry])
      deps.writeFile(file, serializeHistory(entries))
      return entries
    }
    // Parse a cold or externally changed file outside the lock. The second
    // snapshot checks its revision again after all earlier writers retired.
    snapshot(file, deps.readFile)
    fs.mkdirSync(home, { recursive: true })
    return withFileLockSync(
      file + ".lock",
      (assertHeld) => {
        const prior = snapshot(file)
        if (prior.entries.at(-1) === entry) return prior.entries.slice()
        entries = capHistory([...prior.entries, entry])
        let count = prior.count + 1
        if (count >= HISTORY_LIMIT * 2) {
          writeAtomicFileSync(file, serializeHistory(entries), 0o600, assertHeld)
          count = entries.length
        } else {
          const line = (prior.needsNewline ? "\n" : "") + serializeHistory([entry])
          assertHeld()
          fs.appendFileSync(file, line, { mode: 0o600 })
        }
        cached = { file, version: revision(file), count, entries, needsNewline: false }
        return entries.slice()
      },
      { waitMs: 5000, staleMs: 30_000, retryMs: 5 }
    )
  } catch {
    // History is best effort; a read-only home must not interrupt a submission.
    return entries
  }
}
