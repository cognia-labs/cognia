/**
 * Append-only JSONL transcript store at `~/.cognia/sessions/<sessionId>.jsonl`.
 *
 * One JSON object per line, in turn order. This is the source the CLI→app
 * handoff ships to the desktop, and what `--continue`/`--resume`
 * will replay. Effects go through an injectable {@link TranscriptFs}
 * so it unit-tests without real disk.
 */

import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { writeAtomicFile } from "../config/credentials"
import { measurePhase } from "../tui/runtime/render-diagnostics"

export type TranscriptRole = "user" | "assistant" | "system"

export interface TranscriptEntry {
  ts: number
  role: TranscriptRole
  content: string
  id?: string
  parts?: import("ai").UIMessage["parts"]
  schemaVersion?: 1
  metadata?: import("ai").UIMessage["metadata"]
  /** Optional per-turn metadata (usage, model, sdkSessionId, …). */
  meta?: Record<string, unknown>
}

export interface TranscriptFs {
  /** A session writer can encode the structured row before serialization. */
  appendEntry?: (absPath: string, record: TranscriptEntry) => void
  append: (absPath: string, line: string) => void
  read: (absPath: string) => string | null
  /** The file's bytes from `offset` on, and its size; null when it is missing.
   * Lets a reader that already parsed a prefix read only what was appended. */
  readFrom?: (absPath: string, offset: number) => { bytes: Buffer; size: number } | null
  /** Remove a transcript or companion file from the same namespace that wrote it. */
  remove?: (absPath: string) => void
  mkdirp: (dir: string) => void
  /** Overwrite the whole file (used by `/rewind` to rebuild a truncated
   * transcript). Optional so existing append-only fakes keep type-checking. */
  write?: (absPath: string, content: string) => void
}

/** Keep a --no-session conversation usable without reading or writing session files. */
export function createTransientTranscriptFs(): TranscriptFs {
  const files = new Map<string, string>()
  return {
    append: (target, line) => {
      files.set(target, (files.get(target) ?? "") + line)
    },
    read: (target) => files.get(target) ?? null,
    readFrom: (target, offset) => {
      const content = files.get(target)
      if (content === undefined) return null
      const bytes = Buffer.from(content)
      return { bytes: bytes.subarray(Math.min(offset, bytes.length)), size: bytes.length }
    },
    remove: (target) => {
      files.delete(target)
    },
    mkdirp() {},
    write: (target, content) => {
      files.set(target, content)
    },
  }
}

export const realTranscriptFs: TranscriptFs = {
  append: (p, line) => fs.appendFileSync(p, line),
  read: (p) => {
    try {
      return measurePhase("diskRead", () => fs.readFileSync(p, "utf8"))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
      throw err
    }
  },
  readFrom: (p, offset) => {
    let fd: number
    try {
      fd = fs.openSync(p, "r")
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
      throw err
    }
    try {
      return measurePhase("diskRead", () => {
        const size = fs.fstatSync(fd).size
        const bytes = Buffer.alloc(Math.max(0, size - offset))
        let read = 0
        while (read < bytes.length) {
          const n = fs.readSync(fd, bytes, read, bytes.length - read, offset + read)
          if (n === 0) break
          read += n
        }
        return { bytes: bytes.subarray(0, read), size }
      })
    } finally {
      fs.closeSync(fd)
    }
  },
  remove: (target) => fs.rmSync(target, { force: true }),
  mkdirp: (dir) => fs.mkdirSync(dir, { recursive: true }),
  // Reuse the canonical fsync + O_EXCL + rename helper so a mid-rewind crash
  // can never leave a truncated JSONL transcript on disk.
  write: (p, content) => writeAtomicFile(p, content, 0o600),
}

export const SESSIONS_DIR = "sessions"

/** Absolute path to a session's transcript file. */
export function sessionTranscriptPath(home: string, sessionId: string): string {
  return path.join(home, SESSIONS_DIR, `${encodeURIComponent(sessionId)}.jsonl`)
}

/** Append one entry to a session's transcript, creating the dir/file as needed. */
export function appendTranscript(
  home: string,
  sessionId: string,
  entry: Omit<TranscriptEntry, "ts"> & { ts?: number },
  fsx: TranscriptFs = realTranscriptFs,
  now: number = Date.now()
): void {
  const target = sessionTranscriptPath(home, sessionId)
  fsx.mkdirp(path.dirname(target))
  const record: TranscriptEntry = { ts: entry.ts ?? now, role: entry.role, content: entry.content }
  if (entry.meta) record.meta = entry.meta
  if (entry.id) record.id = entry.id
  if (entry.parts) record.parts = entry.parts
  if (entry.metadata) record.metadata = entry.metadata
  if (entry.schemaVersion) record.schemaVersion = entry.schemaVersion
  if (fsx.appendEntry) return fsx.appendEntry(target, record)
  fsx.append(target, JSON.stringify(record) + "\n")
}

/**
 * Parse one JSONL line into a {@link TranscriptEntry}, or `undefined` for
 * blank/corrupt/wrong-shape lines. A partially migrated file can contain valid
 * JSON of the wrong shape, so validation lives at this boundary before
 * resume/list/export consume anything.
 */
function parseTranscriptLine(line: string): TranscriptEntry | undefined {
  const trimmed = line.trim()
  if (!trimmed) return undefined
  try {
    const entry: unknown = JSON.parse(trimmed)
    if (
      entry === null ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      !("ts" in entry) ||
      typeof entry.ts !== "number" ||
      !Number.isFinite(entry.ts) ||
      !("role" in entry) ||
      !["user", "assistant", "system"].includes(entry.role as string) ||
      !("content" in entry) ||
      typeof entry.content !== "string"
    )
      return undefined
    return entry as TranscriptEntry
  } catch {
    // A corrupt line is skipped rather than failing the whole read.
    return undefined
  }
}

/**
 * v1 stores a complete AI SDK checkpoint. v2 stores only the new messages
 * plus the identity of the preceding checkpoint. The identity covers the
 * entire chain, so losing an intermediate line cannot splice two turns.
 * Provider compaction, edits and runtime changes start a fresh v1 chain.
 * All public replay/export paths return the original v1 shape.
 */
export class TranscriptSnapshots {
  private base?: string
  private provider?: string
  private messages: unknown[] = []
  private messageJsons: string[] = []

  private advance(provider: string, base: string | undefined, added: unknown[], writing = false) {
    this.provider = provider
    const addedJsons = added.map((item) => JSON.stringify(item) ?? "null")
    const json = `[${addedJsons.join(",")}]`
    this.base = createHash("sha256")
      .update(base ?? "")
      .update(json)
      .digest("hex")
    // The runner can mutate its conversation between turns. Compare with
    // the persisted values even when a message object is reused in-place.
    const items = writing ? (JSON.parse(json) as unknown[]) : added
    if (!base) {
      this.messages = items.slice()
      this.messageJsons = addedJsons
    } else {
      for (let i = 0; i < items.length; i += 1) {
        this.messages.push(items[i])
        this.messageJsons.push(addedJsons[i])
      }
    }
  }

  /** Process one row in storage order, with no prefix copying on the tail path. */
  read(entry: TranscriptEntry, materialize = true): TranscriptEntry {
    if (entry.role !== "assistant") return entry
    const h = entry.meta?.runtimeHistory as Record<string, unknown> | undefined
    if (h?.runtime === "ai-sdk" && typeof h.provider === "string") {
      if (h.version === 1 && Array.isArray(h.messages)) {
        this.advance(h.provider, undefined, h.messages)
        return entry
      }
      if (
        h.version === 2 &&
        this.base &&
        h.base === this.base &&
        h.provider === this.provider &&
        Array.isArray(h.addedMessages)
      ) {
        const { base: _base, addedMessages, ...rest } = h
        this.advance(h.provider, this.base, addedMessages)
        if (!materialize) return entry
        return {
          ...entry,
          meta: {
            ...entry.meta,
            runtimeHistory: { ...rest, version: 1, messages: this.messages.slice() },
          },
        }
      }
    }
    // An incomplete v2 row stays incompatible with runtime restore. The
    // canonical message is still available for display and export.
    this.base = undefined
    this.messages = []
    this.messageJsons = []
    return entry
  }

  private prefixMatches(messages: unknown[], count: number): boolean {
    for (let i = 0; i < count; i += 1) {
      if (JSON.stringify(messages[i]) !== this.messageJsons[i]) return false
    }
    return true
  }

  encode(entry: TranscriptEntry): TranscriptEntry {
    if (entry.role !== "assistant") return entry
    const h = entry.meta?.runtimeHistory as Record<string, unknown> | undefined
    if (
      h?.runtime !== "ai-sdk" ||
      h.version !== 1 ||
      typeof h.provider !== "string" ||
      !Array.isArray(h.messages)
    )
      return this.read(entry, false)
    const { messages, ...rest } = h
    const n = this.messages.length
    if (
      !this.base ||
      h.provider !== this.provider ||
      n === 0 ||
      messages.length < n ||
      !this.prefixMatches(messages, n)
    ) {
      this.advance(h.provider, undefined, messages, true)
      return entry
    }
    const base = this.base
    const addedMessages = messages.slice(n)
    this.advance(h.provider, base, addedMessages, true)
    return {
      ...entry,
      meta: { ...entry.meta, runtimeHistory: { ...rest, version: 2, base, addedMessages } },
    }
  }
}

const TRANSCRIPT_BATCH_BYTES = 64 * 1024

/** Replay a bounded tail first without miscounting its leading partial row. */
export function transcriptPreview(
  home: string,
  id: string,
  fsx: TranscriptFs = realTranscriptFs
): TranscriptEntry[] {
  if (fsx !== realTranscriptFs) return []
  const file = sessionTranscriptPath(home, id)
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0
  if (size <= TRANSCRIPT_BATCH_BYTES) return []
  const bytes = fsx.readFrom!(file, size - TRANSCRIPT_BATCH_BYTES)?.bytes
  if (!bytes) return []
  const first = bytes.indexOf(10)
  return first < 0 ? [] : [...iterTranscriptLines(bytes.toString("utf8", first + 1))]
}

/** A bounded step, even when one UTF-8 record spans many reads. The caller
 * can suspend or cancel between steps without keeping a whole file in memory. */
export function* transcriptBatches(
  home: string,
  id: string,
  fsx: TranscriptFs = realTranscriptFs
): Generator<TranscriptEntry[]> {
  const file = sessionTranscriptPath(home, id)
  if (
    fsx !== realTranscriptFs ||
    (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) <= TRANSCRIPT_BATCH_BYTES
  ) {
    const raw = fsx.read(file)
    if (!raw) return
    let batch: TranscriptEntry[] = []
    for (const row of iterTranscriptLines(raw)) {
      batch.push(row)
      if (batch.length === 128) {
        yield batch
        batch = []
      }
    }
    if (batch.length) yield batch
    return
  }
  const fd = fs.openSync(file, "r")
  try {
    const buffer = Buffer.allocUnsafe(TRANSCRIPT_BATCH_BYTES)
    const decoder = new TextDecoder()
    let pending: string[] = []
    for (;;) {
      const count = measurePhase("diskRead", () => fs.readSync(fd, buffer, 0, buffer.length, null))
      if (!count) break
      const chunk = decoder.decode(buffer.subarray(0, count), { stream: true })
      const boundary = chunk.lastIndexOf("\n") + 1
      if (!boundary) {
        pending.push(chunk)
        yield []
        continue
      }
      pending.push(chunk.slice(0, boundary))
      yield [...iterTranscriptLines(pending.join(""))]
      pending = [chunk.slice(boundary)]
    }
    pending.push(decoder.decode())
    if (pending.length) yield [...iterTranscriptLines(pending.join(""))]
  } finally {
    fs.closeSync(fd)
  }
}

/** Raw rows for canonical-only consumers that never restore provider state. */
export function* iterStoredTranscript(
  home: string,
  sessionId: string,
  fsx: TranscriptFs = realTranscriptFs
): Generator<TranscriptEntry> {
  const raw = fsx.read(sessionTranscriptPath(home, sessionId))
  if (raw === null) return
  yield* iterTranscriptLines(raw)
}

/**
 * Parse the stored transcript rows in `raw` from offset `start` (a line start)
 * to `end`. Lets a caller that already parsed a prefix read only what was
 * appended since.
 */
export function* iterTranscriptLines(
  raw: string,
  start = 0,
  end = raw.length
): Generator<TranscriptEntry> {
  while (start < end) {
    const nl = raw.indexOf("\n", start)
    const lineEnd = nl === -1 || nl > end ? end : nl
    const entry = parseTranscriptLine(raw.slice(start, lineEnd))
    start = lineEnd + 1
    if (entry !== undefined) yield entry
  }
}

/** Decode snapshots lazily, keeping each yielded message list independent. */
export function* iterTranscriptEntries(
  home: string,
  sessionId: string,
  fsx: TranscriptFs = realTranscriptFs
): Generator<TranscriptEntry> {
  const snapshots = new TranscriptSnapshots()
  for (const entry of iterStoredTranscript(home, sessionId, fsx)) yield snapshots.read(entry)
}

/** Read + parse a session transcript. Returns [] when the file is missing. */
export function readTranscript(
  home: string,
  sessionId: string,
  fsx: TranscriptFs = realTranscriptFs,
  format: "expanded" | "stored" = "expanded"
): TranscriptEntry[] {
  const iterate = format === "stored" ? iterStoredTranscript : iterTranscriptEntries
  return Array.from(iterate(home, sessionId, fsx))
}

/**
 * The tail of a transcript that a provider-runtime resume needs, found by
 * walking backwards to the latest complete provider checkpoint.
 */
export interface TranscriptTail {
  /** Whether at least one structurally valid entry exists. */
  hasEntries: boolean
  /** The most recent assistant entry (carries the saved runtime metadata). */
  latestAssistant?: TranscriptEntry
  /** Role of the most recent non-system entry, when one exists. */
  lastNonSystemRole?: TranscriptRole
  /**
   * User entries after {@link latestAssistant} (or in the whole transcript when
   * there is none): requests whose turn failed before it saved a reply.
   */
  unfinishedUserTurns: number
}

/**
 * Walk backwards only to the newest complete provider checkpoint. Replay
 * any appended deltas once, without materializing every historical prefix.
 */
export function readTranscriptTail(
  home: string,
  sessionId: string,
  fsx: TranscriptFs = realTranscriptFs
): TranscriptTail {
  const raw = fsx.read(sessionTranscriptPath(home, sessionId))
  if (raw === null) return { hasEntries: false, unfinishedUserTurns: 0 }
  let hasEntries = false
  let latestAssistant: TranscriptEntry | undefined
  let lastNonSystemRole: TranscriptRole | undefined
  let unfinishedUserTurns = 0
  const deltas: TranscriptEntry[] = []
  let end = raw.length
  while (end > 0) {
    const nl = raw.lastIndexOf("\n", end - 1)
    const line = raw.slice(nl + 1, end)
    end = nl
    const entry = parseTranscriptLine(line)
    if (!entry) continue
    hasEntries = true
    if (entry.role === "assistant") latestAssistant ??= entry
    if (entry.role === "user" && latestAssistant === undefined) unfinishedUserTurns += 1
    if (entry.role !== "system" && lastNonSystemRole === undefined) {
      lastNonSystemRole = entry.role
    }
    if (entry.role !== "assistant") continue
    if ((entry.meta?.runtimeHistory as { version?: number } | undefined)?.version === 2) {
      deltas.push(entry)
      continue
    }
    if (deltas.length) {
      const snapshots = new TranscriptSnapshots()
      snapshots.read(entry, false)
      for (let i = deltas.length - 1; i >= 0; i--)
        latestAssistant = snapshots.read(deltas[i], i === 0)
    }
    break
  }
  const tail: TranscriptTail = { hasEntries, unfinishedUserTurns }
  if (latestAssistant !== undefined) tail.latestAssistant = latestAssistant
  if (lastNonSystemRole !== undefined) tail.lastNonSystemRole = lastNonSystemRole
  return tail
}

/**
 * Cut a session transcript back to its first `keepUserTurns` user turns: every
 * entry before the next user entry stays exactly as written, including the
 * assistant entries' `meta.runtimeHistory`, which is what a later turn resumes
 * the provider conversation from. Used by `/rewind` and edit-and-fork.
 */
export function truncateTranscriptToUserTurns(
  home: string,
  sessionId: string,
  keepUserTurns: number,
  fsx: TranscriptFs = realTranscriptFs
): void {
  const kept: TranscriptEntry[] = []
  let users = 0
  for (const entry of iterStoredTranscript(home, sessionId, fsx)) {
    if (entry.role === "user") {
      if (users >= keepUserTurns) break
      users += 1
    }
    kept.push(entry)
  }
  writeTranscript(home, sessionId, kept, fsx)
}

/**
 * Overwrite a session transcript with `entries` (used by `/rewind` to rebuild a
 * truncated history that matches the restored conversation). An empty list
 * writes an empty file so a fully-rewound session starts clean.
 */
export function writeTranscript(
  home: string,
  sessionId: string,
  entries: TranscriptEntry[],
  fsx: TranscriptFs = realTranscriptFs
): void {
  const target = sessionTranscriptPath(home, sessionId)
  fsx.mkdirp(path.dirname(target))
  const body = entries.map((e) => JSON.stringify(e)).join("\n")
  fsx.write?.(target, body.length > 0 ? body + "\n" : "")
}
