/**
 * Dexie accessor for Agent Team PR observations (ADR — team PR feedback loop).
 * One row per (team run, PR): the durable {@link PrObservation} facts, the
 * read-time-derived {@link PrDerivedStatus} (cached so the workspace UI can
 * liveQuery it without re-deriving), and the persisted reaction dedup ledger
 * ({@link PrReactionSignature}) so a reload never re-nudges for feedback already
 * sent. Display status is a cache of a derivation — the `facts` are the source
 * of truth.
 *
 * Table declared in `lib/db/schema.ts` v103.
 */

import type { PrNudgeCategory, PrReactionSignature } from "@/lib/squads/pr-feedback/reactions"
import type { PrDerivedStatus, PrObservation } from "@/lib/github/pr-observe/types"
import { getDb } from "./schema"

/** The rework of a stacked pull request, kept beside what was observed on it. */
export interface TeamPrRework {
  /** Reworks started since the pull request was last in order. */
  attempts: number
  /** What the last one was about. */
  category: PrNudgeCategory
  /** The run working on it now, or whose result is not on GitHub yet. */
  active?: { runId: string; taskId: string; startedAt: number }
}

export interface TeamPrObservationRow {
  /** `${runId}:${prUrl}` — one row per (run, PR). */
  id: string
  runId: string
  teamId: string
  teammateId: string
  taskId: string
  prUrl: string
  branch: string
  /** "owner/name". */
  repo: string
  /** Full observation snapshot (durable facts + carried ETags). */
  facts: PrObservation
  /** Cached read-time status derivation for the workspace UI. */
  derivedStatus: PrDerivedStatus
  /** Persisted reaction dedup ledger (restart-safe). */
  lastNudgeSignature: PrReactionSignature
  rework?: TeamPrRework
  observedAt: number
  updatedAt: number
}

/** Deterministic row id for a (run, PR) pair. */
export function teamPrObservationId(runId: string, prUrl: string): string {
  return `${runId}:${prUrl}`
}

/** Insert or replace the observation row (idempotent by id). */
export async function recordTeamPrObservation(row: TeamPrObservationRow): Promise<void> {
  await getDb().teamPrObservations.put(row)
}

export async function getTeamPrObservation(id: string): Promise<TeamPrObservationRow | undefined> {
  return getDb().teamPrObservations.get(id)
}

/** Newest-first observations for a team (drives the workspace PR-status UI). */
export async function listTeamPrObservationsByTeam(
  teamId: string
): Promise<TeamPrObservationRow[]> {
  const rows = await getDb().teamPrObservations.where("teamId").equals(teamId).toArray()
  return rows.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function listTeamPrObservationsByRun(runId: string): Promise<TeamPrObservationRow[]> {
  return getDb().teamPrObservations.where("runId").equals(runId).toArray()
}

export async function updateTeamPrRework(id: string, rework: TeamPrRework): Promise<void> {
  await getDb().teamPrObservations.update(id, { rework })
}
