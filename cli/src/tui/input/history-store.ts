/**
 * Persistent composer history, stored as newline-delimited entries in
 * `~/.cognia/history.json` (a `.json` extension by convention with the rest of
 * the CLI home, though the body is plain lines so a multi-line paste collapses
 * to a single visual entry on disk via the same placeholder the buffer uses).
 *
 * Pure core: the fs reader/writer is injected so this unit-tests without disk.
 * The store is best-effort — a read-only home or a corrupt file degrades to an
 * empty history rather than breaking the session.
 */
import path from "node:path"

import {
  HISTORY_FILE_NAME,
  capHistory,
  parseHistory,
  serializeHistory,
} from "@/lib/cli-bridge/history-format"

import { readTextFileOrNull, writeTextFile } from "../fs-helpers"

export interface HistoryStoreDeps {
  readFile?: (absPath: string) => string | null
  writeFile?: (absPath: string, data: string) => void
}

/** Absolute path to the history file for a given home dir. */
export function historyPath(home: string): string {
  return path.join(home, HISTORY_FILE_NAME)
}

/** Load persisted history (oldest → newest), capped, or `[]` when absent. */
export function loadHistory(home: string, deps: HistoryStoreDeps = {}): string[] {
  const read = deps.readFile ?? readTextFileOrNull
  const raw = read(historyPath(home))
  if (!raw) return []
  return capHistory(parseHistory(raw))
}

/**
 * Append one entry and persist the (capped, consecutive-deduped) history. A
 * blank entry is ignored. Returns the new full list so the caller can keep the
 * in-memory and on-disk views identical. Write failures are swallowed.
 */
export function appendHistory(home: string, entry: string, deps: HistoryStoreDeps = {}): string[] {
  const trimmed = entry.trim()
  const read = deps.readFile ?? readTextFileOrNull
  const write = deps.writeFile ?? writeTextFile
  const existing = loadHistory(home, { readFile: read })
  if (trimmed.length === 0) return existing
  const deduped = existing[existing.length - 1] === entry ? existing : [...existing, entry]
  const capped = capHistory(deduped)
  try {
    write(historyPath(home), serializeHistory(capped))
  } catch {
    // best-effort — a read-only home shouldn't break the turn.
  }
  return capped
}
