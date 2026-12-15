/**
 * Shared on-disk format for the cognia CLI composer history file
 * (`~/.cognia/history.json`). Pure functions — no fs, no env — so both the
 * standalone CLI (`cli/src/tui/input/history-store.ts`) and the desktop→CLI
 * push (`lib/cli-bridge/push-history.ts`) serialize byte-for-byte the same way
 * and never drift.
 *
 * Body is newline-delimited (one entry per line). A multi-line entry survives
 * a round-trip because it is escaped onto a single visual line: `\` becomes
 * `\\` and a newline becomes `\n`. Both directions are a single left-to-right
 * pass, so the escape is unambiguous: a literal backslash-n in an entry
 * (`C:\new`, `"a\nb"`) is stored as `\\n` and reads back as backslash-n, never
 * as a line break. Every file this serializer has written uses exactly this
 * escape, so existing history reads back unchanged.
 */

/** Max entries kept on disk. Matches Claude Code's 100-entry composer history. */
export const HISTORY_LIMIT = 100

export const HISTORY_FILE_NAME = "history.json"

/** Escape one entry onto a single line (`\` → `\\`, newline → `\n`). */
function encodeEntry(entry: string): string {
  return entry.replace(/[\\\n]/g, (ch) => (ch === "\n" ? "\\n" : "\\\\"))
}

/**
 * Undo {@link encodeEntry} in one pass: each escape is consumed together with
 * its backslash, so `\\n` is a backslash followed by `n`. A backslash before
 * any other character (a hand-edited file) is kept as written.
 */
function decodeEntry(line: string): string {
  return line.replace(/\\([\\n])/g, (_escape, ch: string) => (ch === "n" ? "\n" : "\\"))
}

/**
 * Parse the file body into entries (oldest → newest). Blank lines are dropped;
 * a trailing newline (common) does not produce an empty entry.
 */
export function parseHistory(raw: string): string[] {
  const out: string[] = []
  for (const line of raw.split("\n")) {
    // Entries are stored with newlines escaped (see serializeHistory); a raw
    // blank line is just padding and is skipped.
    if (line.length === 0) continue
    out.push(decodeEntry(line))
  }
  return out
}

/**
 * Serialize entries (oldest → newest) to the file body, one escaped entry per
 * line so a multi-line entry survives the round-trip. Always ends with a
 * trailing newline.
 */
export function serializeHistory(entries: string[]): string {
  return entries.map(encodeEntry).join("\n") + "\n"
}

/**
 * Cap a list to the newest {@link HISTORY_LIMIT} entries (entries are
 * oldest → newest, so the tail is kept).
 */
export function capHistory(entries: string[]): string[] {
  return entries.length > HISTORY_LIMIT ? entries.slice(entries.length - HISTORY_LIMIT) : entries
}
