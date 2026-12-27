/**
 * List past sessions for the `/sessions` browser and the session sidebar.
 * Each summary derives a human-readable title from the first user turn and the
 * most recent activity timestamp.
 *
 * Reading every transcript on each open grows with the history, so summaries
 * are kept per transcript file, valid while the file's revision (inode, size,
 * change time) holds: one cache per sessions directory, shared by every caller
 * in the process and persisted beside the transcripts. A cold start, a new
 * pane and a reopened list then stat the directory and read only the
 * transcripts that changed. An injected `transcriptFs` (tests, `--no-session`)
 * has no files to stat, so it is always read through.
 */
import fs from "node:fs"
import path from "node:path"

import { writeAtomicFileSync } from "../../util/fs"
import { withGuardSync } from "../../plugin/file-lock"
import { z } from "zod"

import { transcriptBatches, SESSIONS_DIR, type TranscriptFs } from "../../agent/transcript"
import type { SessionSummary } from "../state/types"
import { measurePhase } from "../runtime/render-diagnostics"

export type ReadDir = (dir: string) => string[]

export interface SessionsListDeps {
  readdir: ReadDir
  transcriptFs?: TranscriptFs
}

/** The persisted summaries, beside the transcripts (never a `*.jsonl`, never a
 * directory, so neither transcript nor session-store scans pick it up). */
export const SUMMARY_INDEX_FILE = ".summaries.json"

const indexSchema = z.record(
  z.string(),
  z.object({
    revision: z.string(),
    summary: z.object({
      sessionId: z.string(),
      title: z.string(),
      turns: z.number(),
      updatedAt: z.number(),
    }),
  })
)
type SummaryCache = Map<string, z.infer<typeof indexSchema>[string]>

const caches = new Map<string, SummaryCache>()

function cacheFor(dir: string): SummaryCache {
  let cache = caches.get(dir)
  if (!cache) {
    let stored: z.infer<typeof indexSchema> = {}
    try {
      stored =
        indexSchema.safeParse(
          JSON.parse(
            measurePhase("diskRead", () =>
              fs.readFileSync(path.join(dir, SUMMARY_INDEX_FILE), "utf8")
            )
          )
        ).data ?? {}
    } catch {
      // No index yet, or an unreadable one: every transcript is read once.
    }
    cache = new Map(Object.entries(stored))
    caches.set(dir, cache)
  }
  return cache
}

// The guard is outside the directory whose revision fences stale scans.
const summaryGuard = (dir: string) => dir + ".summaries.guard"

function saveIndex(dir: string, cache: SummaryCache, directoryRevision: string): void {
  const file = path.join(dir, SUMMARY_INDEX_FILE)
  try {
    // A background scan can skip publication on contention. Deletion waits for
    // any publisher already in the critical section and removes its old title.
    withGuardSync(
      summaryGuard(dir),
      () => {
        if (transcriptRevision(dir) !== directoryRevision) return
        writeAtomicFileSync(file, JSON.stringify(Object.fromEntries(cache)), 0o600)
      },
      0
    )
  } catch {
    // A cache that cannot be written is only slower next time.
  }
}

/** Delete the derived title together with the transcript even if no scan follows. */
export function forgetSessionSummary(home: string, sessionId: string): void {
  const dir = path.join(home, SESSIONS_DIR)
  const cache = cacheFor(dir)
  const file = encodeURIComponent(sessionId) + ".jsonl"
  cache.delete(file)
  const index = path.join(dir, SUMMARY_INDEX_FILE)
  if (!fs.existsSync(dir)) return
  withGuardSync(summaryGuard(dir), () => {
    if (!fs.existsSync(index)) return
    const raw = fs.readFileSync(index, "utf8")
    let stored: z.infer<typeof indexSchema>
    try {
      stored = indexSchema.parse(JSON.parse(raw))
    } catch {
      // Discard a broken derived index instead of leaving deleted titles in it.
      fs.rmSync(index, { force: true })
      return
    }
    if (Object.hasOwn(stored, file)) {
      delete stored[file]
      writeAtomicFileSync(index, JSON.stringify(stored), 0o600)
    }
  })
}

/** Forget the in-process caches (tests simulate a fresh process). */
export function __resetSessionSummariesForTesting(): void {
  caches.clear()
}

/**
 * A transcript file's revision: inode, size and change time. An append, a
 * rewrite and a replacement each change it, so anything derived from the file
 * stays valid while its revision holds. Throws when the file is gone.
 */
export function transcriptRevision(file: string): string {
  const stat = measurePhase("diskRead", () => fs.statSync(file, { bigint: true }))
  return [stat.ino, stat.size, stat.ctimeNs].join(":")
}

/** A concurrent removal or loss of read access invalidates a cached revision. */
export function tryTranscriptRevision(file: string): string | undefined {
  try {
    return transcriptRevision(file)
  } catch {
    return undefined
  }
}

export function titleFrom(content: string): string {
  const oneLine = content.replace(/\s+/g, " ").trim()
  return oneLine.length > 60 ? oneLine.slice(0, 59) + "…" : oneLine || "(empty)"
}

/** How long one slice of a background scan may hold the event loop. */
const SCAN_SLICE_MS = 8

/**
 * Every saved session, newest first. The scan reads each changed transcript,
 * so it hands the event loop back every few milliseconds: keystrokes are not
 * held behind a cold read of a long history. Rejects with the signal's reason
 * once aborted.
 */
export async function listSessionsAsync(
  home: string,
  deps: SessionsListDeps,
  signal?: AbortSignal
): Promise<SessionSummary[]> {
  return runSliced(scanSessions(home, deps), signal)
}

/**
 * Drive a scan that yields between units of work, handing the event loop back
 * once a slice has held it for {@link SCAN_SLICE_MS}. `onSlice` runs just
 * before each hand-back (a caller reports progress there). Rejects with the
 * signal's reason once aborted.
 */
export async function runSliced<T>(
  scan: Generator<void, T>,
  signal?: AbortSignal,
  onSlice?: () => void
): Promise<T> {
  try {
    let sliceStart = performance.now()
    for (;;) {
      signal?.throwIfAborted()
      const step = scan.next()
      if (step.done) return step.value
      if (performance.now() - sliceStart >= SCAN_SLICE_MS) {
        onSlice?.()
        await new Promise<void>((resume) => setImmediate(resume))
        sliceStart = performance.now()
      }
    }
  } finally {
    scan.return(undefined as T)
  }
}

/** The scan behind both listings; yields before each transcript it reads. */
function* scanSessions(home: string, deps: SessionsListDeps): Generator<void, SessionSummary[]> {
  const dir = path.join(home, SESSIONS_DIR)
  let files: string[]
  let directoryRevision: string | undefined
  try {
    if (!deps.transcriptFs) directoryRevision = transcriptRevision(dir)
    files = measurePhase("diskRead", () => deps.readdir(dir))
  } catch {
    return []
  }
  const summaries: SessionSummary[] = []
  const cache = deps.transcriptFs ? null : cacheFor(dir)
  let changed = false
  const active = new Set(files)
  for (const file of cache?.keys() ?? []) {
    if (!active.has(file)) changed = cache!.delete(file) || changed
  }
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue
    yield
    let sessionId: string
    let revision: string | undefined
    // Stream the entries — the summary needs only first-user/count/last-ts, so
    // materializing the whole array would multiply the scan's footprint by the
    // number of sessions listed.
    let firstUser: string | undefined
    let firstContent: string | undefined
    let turns = 0
    let updatedAt = 0
    let sawAny = false
    try {
      if (cache) {
        revision = transcriptRevision(path.join(dir, file))
        const cached = cache.get(file)
        if (cached?.revision === revision) {
          summaries.push(cached.summary)
          continue
        }
      }
      sessionId = decodeURIComponent(file.slice(0, -".jsonl".length))
      for (const batch of transcriptBatches(home, sessionId, deps.transcriptFs)) {
        for (const entry of batch) {
          if (!sawAny) {
            sawAny = true
            firstContent = entry.content
          }
          if (entry.role === "user") {
            turns++
            if (firstUser === undefined) firstUser = entry.content
          }
          updatedAt = entry.ts
        }
        yield
      }
      if (revision && transcriptRevision(path.join(dir, file)) !== revision) continue
    } catch {
      // A disappearing/unreadable transcript must not hide every other session.
      continue
    }
    if (!sawAny) continue
    const summary = {
      sessionId,
      title: titleFrom(firstUser ?? firstContent ?? ""),
      turns,
      updatedAt,
    }
    summaries.push(summary)
    if (cache && revision) {
      cache.set(file, { revision, summary })
      changed = true
    }
  }
  if (cache && directoryRevision !== undefined) {
    // A peer can delete a transcript already collected before a later slice.
    // Only rescan revisions if the directory actually changed during the scan.
    const current = tryTranscriptRevision(dir)
    if (current === undefined) {
      cache.clear()
      return []
    }
    if (current !== directoryRevision) {
      for (const [file, row] of cache) {
        if (tryTranscriptRevision(path.join(dir, file)) !== row.revision) {
          cache.delete(file)
          changed = true
        }
        yield
      }
    }
    if (changed) saveIndex(dir, cache, current)
    return summaries
      .flatMap(
        (summary) => cache.get(encodeURIComponent(summary.sessionId) + ".jsonl")?.summary ?? []
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
}
