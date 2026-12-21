/**
 * Durable Squad delegations (schema v283).
 *
 * Persists `TeamDelegationRecord` rows (including PII-redacted `result` /
 * `error` text and the `executionRunId` link) so page reloads and process
 * restarts preserve delegation history, `team_collect_delegation` results,
 * `DelegationsPanel` outputs, and A2A `waiting` settlement mappings.
 *
 * Every free-text field is sanitized through the Squad persistence PII gate
 * (`lib/squads/persisted-text.ts`) before reaching this table.
 */

import type Dexie from "dexie"
import type { Table } from "dexie"
import type {
  AgentSystemType,
  TeamDelegationStatus,
} from "@cognia/plugin-contract/types/agent/agent-team"

export interface SquadDelegationRow {
  id: string
  sourceTeamId: string
  sourceTaskId: string
  targetType: AgentSystemType
  targetId?: string
  status: TeamDelegationStatus
  /** PII-redacted delegation reason. */
  reason: string
  manual: boolean
  /** PII-redacted final result text (when settled). */
  result?: string
  /** PII-redacted error text (when failed/timed out). */
  error?: string
  /** Linked child execution run id (`execution:job:...` / `execution:team:...`). */
  executionRunId?: string
  createdAt: number
  updatedAt: number
  completedAt?: number
  /** Safe metadata (only persisted when it passes the PII gate). */
  metadata?: Record<string, unknown>
}

function delegationsTable(db: Dexie): Table<SquadDelegationRow, string> {
  return db.table("squadDelegations")
}

export async function putSquadDelegation(db: Dexie, row: SquadDelegationRow): Promise<void> {
  await delegationsTable(db).put(row)
}

export async function getSquadDelegation(
  db: Dexie,
  id: string
): Promise<SquadDelegationRow | undefined> {
  return delegationsTable(db).get(id)
}

export async function findSquadDelegationByExecutionRunId(
  db: Dexie,
  executionRunId: string
): Promise<SquadDelegationRow | undefined> {
  return delegationsTable(db).where("executionRunId").equals(executionRunId).first()
}

export async function listSquadDelegations(
  db: Dexie,
  sourceTeamId?: string
): Promise<SquadDelegationRow[]> {
  if (sourceTeamId) {
    return delegationsTable(db).where("sourceTeamId").equals(sourceTeamId).toArray()
  }
  return delegationsTable(db).toArray()
}

export async function deleteSquadDelegation(db: Dexie, id: string): Promise<void> {
  await delegationsTable(db).delete(id)
}

export async function clearTeamSquadDelegations(db: Dexie, sourceTeamId: string): Promise<void> {
  await delegationsTable(db).where("sourceTeamId").equals(sourceTeamId).delete()
}
