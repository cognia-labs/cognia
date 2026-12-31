/**
 * What a report was written from, compared with what that is now. A report
 * keeps references, not copies, and a reference to a memory that was corrected
 * since still leads somewhere. The revision taken when it was read tells.
 */

import { isMemoryEligibleForRetrieval } from "@cognia/memory/retrieve"
import { sha256Hex } from "@cognia/agent"
import { awaitsApproval, readOpenObligation, type OpenObligation } from "@/lib/db/obligations"
import { getDb } from "@/lib/db/schema"
import type { RadarReport } from "@cognia/plugin-contract/types/radar/index"

type Database = ReturnType<typeof getDb>
export type RadarSourceRef = NonNullable<RadarReport["sources"]>[number]

/** A revision of some content, which does not give the content away. */
export function contentRev(...content: readonly unknown[]): string {
  return sha256Hex(JSON.stringify(content)).slice(0, 16)
}

/** What a capture says: what was made of it, else what was saved. */
export function captureText(capture: {
  text?: string
  sourceUrl?: string
  enrichment?: { markdown?: string }
}): string {
  return capture.enrichment?.markdown || capture.text || capture.sourceUrl || ""
}

/**
 * The state of something owed, for telling one occasion from the next: a task
 * that fails the same way each time it runs is one failure until it works
 * again. A conversation has none, its due time says it.
 */
export function obligationRev(open: OpenObligation): string | undefined {
  switch (open.kind) {
    case "sla":
      return undefined
    case "draft":
      return contentRev(open.row.segments)
    case "goal":
      return `${open.row.awaitingAcceptance ? "acceptance" : open.row.status}:${open.row.turnsUsed}`
    case "task": {
      const { lastError = "", successCount } = open.row
      return awaitsApproval(open.row)
        ? `approval:${successCount}`
        : // Without the numbers in it, which are mostly times and ids.
          contentRev(successCount, lastError.replace(/\d+/g, "#"))
    }
  }
}

/** The tables {@link reportSourcesHold} reads, for a caller's transaction. */
export function reportSourceTables(db: Database) {
  return [db.memories, db.syncTombstones, db.capturedItems]
}

/** `at` stands in for the revision in a report from before there was one. */
async function knowledgeHolds(db: Database, ref: RadarSourceRef, now: number): Promise<boolean> {
  if (ref.source === "memory") {
    const [memory, tombstone] = await Promise.all([
      db.memories.get(ref.id),
      db.syncTombstones.get(["memories", ref.id]),
    ])
    if (!memory || tombstone || !isMemoryEligibleForRetrieval(memory, now)) return false
    return ref.rev === undefined ? memory.updatedAt === ref.at : contentRev(memory.text) === ref.rev
  }
  const capture = await db.capturedItems.get(ref.id)
  if (!capture) return false
  return ref.rev === undefined || contentRev(captureText(capture)) === ref.rev
}

/** Whether every memory and capture is still there, usable, and says what it said. */
export async function reportSourcesHold(
  db: Database,
  sources: readonly RadarSourceRef[],
  now: number
): Promise<boolean> {
  const holds = await Promise.all(
    sources
      .filter(({ source }) => source === "memory" || source === "capture")
      .map((ref) => knowledgeHolds(db, ref, now))
  )
  return holds.every(Boolean)
}

/**
 * What a suggestion rests on, as it is now:
 *  - `open`: all of it is as the report found it
 *  - `settled`: it was all owed by the person, and is dealt with
 *  - `changed`: part of it was deleted, corrected or dealt with
 *  - `unchecked`: part of it is in another service, or could not be read
 *  - `none`: the report names nothing
 */
export type SuggestionGrounds = "open" | "settled" | "changed" | "unchecked" | "none"

export async function readSuggestionGrounds(
  sources: readonly RadarSourceRef[],
  now = Date.now()
): Promise<SuggestionGrounds> {
  if (sources.length === 0) return "none"
  const states = await Promise.all(
    sources.map(async (ref): Promise<"open" | "gone" | "changed" | "unchecked"> => {
      if (ref.source === "external") return "unchecked"
      try {
        if (ref.source !== "obligation") {
          return (await knowledgeHolds(getDb(), ref, now)) ? "open" : "changed"
        }
        const open = await readOpenObligation(ref.id, now)
        if (!open) return "gone"
        const same =
          open.kind === "sla"
            ? open.row.nextResponseDueAt === ref.at
            : obligationRev(open) === ref.rev
        return same ? "open" : "changed"
      } catch {
        return "unchecked"
      }
    })
  )
  if (states.every((state) => state === "gone")) return "settled"
  if (states.some((state) => state === "gone" || state === "changed")) return "changed"
  return states.includes("unchecked") ? "unchecked" : "open"
}
