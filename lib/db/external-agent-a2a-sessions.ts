/**
 * A2A sessions kept across processes (schema v269): the context id an A2A
 * agent minted for a conversation and the task the conversation is still in,
 * so a session resumes in a new process inside the agent's own context
 * instead of starting it over. The adapter (`@cognia/agent-a2a`) writes a row
 * whenever either changes; `lib/ai/agent/external/integrations/a2a.ts` hands
 * these functions to it as its session store.
 *
 * Nothing in a row is the user's text: ids, a hash of the configured
 * endpoints and two timestamps. Rows expire {@link A2A_SESSION_RETENTION_DAYS}
 * days after their last change: a read ignores an expired row and every write
 * deletes the expired ones.
 */

import { getDb } from "./schema"

export interface A2aSessionRow {
  sessionId: string
  agentId: string
  /** SHA-256 of the agent's configured endpoints; never the URL itself. */
  endpointKey: string
  contextId?: string
  taskId?: string
  createdAt: number
  updatedAt: number
}

export const A2A_SESSION_RETENTION_DAYS = 30
const RETENTION_MS = A2A_SESSION_RETENTION_DAYS * 24 * 60 * 60_000

export async function getA2aSession(
  sessionId: string,
  now: number = Date.now()
): Promise<A2aSessionRow | undefined> {
  const row = await getDb().externalAgentA2aSessions.get(sessionId)
  return row && row.updatedAt > now - RETENTION_MS ? row : undefined
}

export async function putA2aSession(row: A2aSessionRow, now: number = Date.now()): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.externalAgentA2aSessions, async () => {
    await db.externalAgentA2aSessions.put(row)
    await db.externalAgentA2aSessions
      .where("updatedAt")
      .belowOrEqual(now - RETENTION_MS)
      .delete()
  })
}

export async function deleteA2aSession(sessionId: string): Promise<void> {
  await getDb().externalAgentA2aSessions.delete(sessionId)
}
