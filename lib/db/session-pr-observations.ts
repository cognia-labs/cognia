/**
 * Dexie accessor for project-thread PR observations (ADR-0204). The session
 * counterpart of `team-pr-observations.ts`: one row per thread conversation,
 * holding the observed {@link PrObservation} facts, the cached derived status
 * the threads board reads, and the reaction dedup ledger so a reload never
 * re-nudges for feedback already sent.
 *
 * Its own table rather than rows in `teamPrObservations`: team queries key on
 * `teamId`/`runId`, and a session row there would have to impersonate both.
 * Table declared in `lib/db/schema.ts` v233.
 */

import type { PrNudgeCategory, PrReactionSignature } from "@/lib/squads/pr-feedback/reactions"
import type { PrDerivedStatus, PrObservation } from "@/lib/github/pr-observe/types"
import { getDb } from "./schema"

/**
 * Feedback on the thread's pull request waiting for the person (ADR-0268 P2):
 * the PII-gated nudge the reaction engine produced (CI failure, review
 * comments, a conflict), shown in the conversation until it is handed to the
 * agent or dismissed. A thread the coordinator auto-fixes never holds one.
 */
export interface ThreadPrFeedback {
  key: string
  category: PrNudgeCategory
  message: string
  at: number
}

export interface SessionPrObservationRow {
  /** The thread's session id — a thread follows one PR at a time. */
  id: string
  sessionId: string
  projectId: string
  prUrl: string
  prNumber?: number
  branch: string
  /** "owner/name". */
  repo: string
  facts: PrObservation
  derivedStatus: PrDerivedStatus
  lastNudgeSignature: PrReactionSignature
  /** Feedback the person has not acted on yet; see {@link ThreadPrFeedback}. */
  pendingFeedback?: ThreadPrFeedback
  observedAt: number
  updatedAt: number
}

export async function recordSessionPrObservation(row: SessionPrObservationRow): Promise<void> {
  await getDb().sessionPrObservations.put(row)
}

export async function getSessionPrObservation(
  sessionId: string
): Promise<SessionPrObservationRow | undefined> {
  return getDb().sessionPrObservations.get(sessionId)
}

/** Every observed thread PR, to watch them again after a restart. */
export async function listSessionPrObservations(): Promise<SessionPrObservationRow[]> {
  return getDb().sessionPrObservations.toArray()
}

/** Hold `feedback` for the person, or clear it (`null`). A missing row stays missing. */
export async function setSessionPrFeedback(
  sessionId: string,
  feedback: ThreadPrFeedback | null
): Promise<void> {
  await getDb().sessionPrObservations.update(sessionId, {
    pendingFeedback: feedback ?? undefined,
  })
}

/** Every observed thread PR of a workspace, for the threads board. */
export async function listSessionPrObservationsByProject(
  projectId: string
): Promise<SessionPrObservationRow[]> {
  return getDb().sessionPrObservations.where("projectId").equals(projectId).toArray()
}

export async function deleteSessionPrObservation(sessionId: string): Promise<void> {
  await getDb().sessionPrObservations.delete(sessionId)
}
