// Persisted row ownership is separate from target selection: the desktop's
// base DB keeps Host mirrors after disconnect. Preview and deletion share this
// policy, including the guard used by the canonical session cascade.
import Dexie from "dexie"

import type { CogniaDB } from "@/lib/db/schema"
import { surfaceBindingKey } from "@/lib/db/surface-binding-key"
import { companionSyncTablesForSources } from "@/lib/data-governance/table-catalog"
import type { CleanupOwnership } from "./cleanup-target"

export const CLEANUP_OWNERSHIP_TABLES = [
  "sessions",
  "messages",
  "hostStateChannels",
  "chatGoals",
  "agentPlans",
  "loops",
  "executionRuns",
] as const

const SESSION_OWNED_SYNC_SOURCES = new Set([
  "sessions",
  "messages",
  "sessionState",
  "sessionUsage",
  "chatGoals",
  "agentPlans",
  "executionRuns",
  "executionRunBindings",
])

/**
 * Rows that are part of a row in another table, by child table. Deleting them on
 * their own leaves the parent reading as intact, so the parent's delete owns
 * them and nothing offers them separately.
 */
const PARENT_TABLES: Readonly<Record<string, string>> = {
  skillResources: "skills",
  mcpServerSummaries: "mcpServers",
  // Pending removals from other agents' configs, written by a server delete.
  mcpSyncJobs: "mcpServers",
}

export function cleanupParentTable(name: string): string | undefined {
  return PARENT_TABLES[name]
}

export function cleanupSourceIsAllowed(name: string, kind: CleanupOwnership["kind"]): boolean {
  if (kind === "local") return true
  if (companionSyncTablesForSources([name]).length === 0) return true
  // Other sync sources have no persisted per-row Host provenance. Protect the
  // entire table on native mixed targets instead of guessing from connectivity.
  return kind === "session-rows" && SESSION_OWNED_SYNC_SOURCES.has(name)
}

const OWNERSHIP_LINK_KEYS = [
  "sessionId",
  "senderSessionId",
  "receiverSessionId",
  "goalId",
  "planId",
  "loopId",
  "runId",
] as const

export const DIRECT_SESSION_LINK_KEYS = [
  "sessionId",
  "senderSessionId",
  "receiverSessionId",
] as const
const MESSAGE_OWNERSHIP_PAGE_SIZE = 500

export function tableNeedsRowOwnership(tableName: string, rows: readonly unknown[]): boolean {
  if (
    tableName === "sessions" ||
    tableName === "messages" ||
    SESSION_OWNED_SYNC_SOURCES.has(tableName)
  ) {
    return true
  }
  for (const value of rows) {
    if (!value || typeof value !== "object") continue
    const record = value as Record<string, unknown>
    for (const key of OWNERSHIP_LINK_KEYS) {
      const link = record[key]
      if (typeof link === "string" && link.length > 0) return true
    }
  }
  return false
}

export interface CleanupRowOwnership {
  allows(table: string, row: unknown): boolean
}

/** Rows one cleanup page is about to delete. */
export interface CleanupOwnershipCandidates {
  table: string
  rows: readonly unknown[]
}

/**
 * What earlier pages of one run found when they read a conversation's messages
 * for Host markers. A page re-reads them only once a newer message arrived.
 */
export type HostedMessageScans = Map<string, { newest: string | undefined; hosted: boolean }>

export interface ReadCleanupRowOwnershipOptions {
  /**
   * Answer for these rows only, reading just the conversations and owners they
   * link to. `allows` then refuses a row that links to any other conversation.
   */
  candidates?: CleanupOwnershipCandidates
  messageScans?: HostedMessageScans
}

type SessionRow = Parameters<CogniaDB["sessions"]["put"]>[0]
interface OwnerRow {
  id: string
  sessionId?: string
}

function linkedIds(rows: readonly unknown[], keys: readonly string[]): Set<string> {
  const ids = new Set<string>()
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    for (const key of keys) {
      const link = (row as Record<string, unknown>)[key]
      if (typeof link === "string" && link.length > 0) ids.add(link)
    }
  }
  return ids
}

/** The conversation a side chat is bound to, when the row carries the canonical key. */
export function sideChatOwner(row: SessionRow): string | undefined {
  const key = row.surfaceBindingKey
  if (!key?.startsWith("session:")) return undefined
  try {
    const sessionId = decodeURIComponent(key.slice("session:".length))
    return surfaceBindingKey({ kind: "session", sessionId }) === key ? sessionId : undefined
  } catch {
    return undefined
  }
}

/** The conversation an attached child (ADR-0204) lives and goes with. */
export function attachedOwner(row: SessionRow): string | undefined {
  return row.parentSessionId &&
    row.attachedChild?.parentSessionId === row.parentSessionId &&
    row.attachedChild.lifecycleOwnerSessionId === row.parentSessionId
    ? row.parentSessionId
    : undefined
}

/** Every conversation connected to `seeds` by parent, attachment or side-chat links. */
async function readSessionLineage(
  db: CogniaDB,
  seeds: ReadonlySet<string>
): Promise<{ sessions: SessionRow[]; visited: Set<string> }> {
  const visited = new Set(seeds)
  const rows = new Map<string, SessionRow>()
  let frontier = [...seeds]
  while (frontier.length > 0) {
    const found = [
      ...(await db.sessions.bulkGet(frontier)),
      ...(await db.sessions.where("parentSessionId").anyOf(frontier).toArray()),
      ...(await db.sessions
        .where("surfaceBindingKey")
        .anyOf(frontier.map((sessionId) => surfaceBindingKey({ kind: "session", sessionId })))
        .toArray()),
    ]
    frontier = []
    for (const row of found) {
      if (!row || rows.has(row.id)) continue
      rows.set(row.id, row)
      for (const id of [row.id, row.parentSessionId, sideChatOwner(row)]) {
        if (!id || visited.has(id)) continue
        visited.add(id)
        frontier.push(id)
      }
    }
  }
  return { sessions: [...rows.values()], visited }
}

/** Protect whatever a protected conversation owns, and the parents that could delete it. */
function propagateProtection(sessions: readonly SessionRow[], protectedSessions: Set<string>) {
  const neighbors = new Map<string, string[]>()
  const addEdge = (from: string | undefined, to: string | undefined) => {
    if (!from || !to) return
    const list = neighbors.get(from)
    if (list) list.push(to)
    else neighbors.set(from, [to])
  }
  for (const row of sessions) {
    addEdge(attachedOwner(row), row.id)
    addEdge(sideChatOwner(row), row.id)
    addEdge(row.id, row.parentSessionId)
    addEdge(row.id, sideChatOwner(row))
  }
  const queue = [...protectedSessions]
  for (let i = 0; i < queue.length; i += 1) {
    for (const target of neighbors.get(queue[i]!) ?? []) {
      if (protectedSessions.has(target)) continue
      protectedSessions.add(target)
      queue.push(target)
    }
  }
}

/** Read one page of encrypted bodies at a time, stopping at the first Host marker. */
async function hasHostedMessage(
  db: CogniaDB,
  sessionId: string,
  scans?: HostedMessageScans
): Promise<boolean> {
  const newest = scans
    ? (
        await db.messages
          .where("[sessionId+createdAt]")
          .between([sessionId, Dexie.minKey], [sessionId, Dexie.maxKey])
          .reverse()
          .limit(1)
          .primaryKeys()
      )[0]
    : undefined
  const known = scans?.get(sessionId)
  if (known && known.newest === newest) return known.hosted
  let hosted = false
  // By `sessionId` alone: messages written without `createdAt` count too.
  const keys = await db.messages.where("sessionId").equals(sessionId).primaryKeys()
  for (let offset = 0; !hosted && offset < keys.length; offset += MESSAGE_OWNERSHIP_PAGE_SIZE) {
    const rows = await db.messages.bulkGet(keys.slice(offset, offset + MESSAGE_OWNERSHIP_PAGE_SIZE))
    hosted = rows.some((row) => row?.metadata?.hostState)
  }
  scans?.set(sessionId, { newest, hosted })
  return hosted
}

async function readAllHostedSessions(db: CogniaDB): Promise<Set<string>> {
  const hosted = new Set<string>()
  let after: string | undefined
  for (;;) {
    // `toArray()` pages rather than `each()`: an encrypted database decrypts a
    // page in parallel instead of spinning a serial cursor.
    const page = await (
      after === undefined ? db.messages.orderBy("id") : db.messages.where("id").above(after)
    )
      .limit(MESSAGE_OWNERSHIP_PAGE_SIZE)
      .toArray()
    for (const row of page) if (row.metadata?.hostState) hosted.add(row.sessionId)
    if (page.length < MESSAGE_OWNERSHIP_PAGE_SIZE) return hosted
    after = page[page.length - 1]!.id
  }
}

/** The goal, plan, loop and run rows whose conversation decides a linked row. */
async function readOwnerRows(db: CogniaDB, candidates?: CleanupOwnershipCandidates) {
  // Read sequentially: encrypted cursors in a shared transaction must not hold
  // each other open while awaiting decryption.
  const read = async (
    table: {
      toArray(): PromiseLike<OwnerRow[]>
      bulkGet(ids: string[]): PromiseLike<(OwnerRow | undefined)[]>
    },
    key: string
  ): Promise<OwnerRow[]> => {
    if (!candidates) return table.toArray()
    const ids = [...linkedIds(candidates.rows, [key])]
    return ids.length > 0 ? (await table.bulkGet(ids)).filter((row) => row !== undefined) : []
  }
  return {
    goals: await read(db.chatGoals, "goalId"),
    plans: await read(db.agentPlans, "planId"),
    loops: await read(db.loops, "loopId"),
    runs: await read(db.executionRuns, "runId"),
  }
}

async function candidateSessionIds(
  db: CogniaDB,
  candidates: CleanupOwnershipCandidates,
  owners: readonly OwnerRow[]
): Promise<Set<string>> {
  if (candidates.table !== "sessions")
    return new Set([
      ...linkedIds(candidates.rows, DIRECT_SESSION_LINK_KEYS),
      ...linkedIds(owners, ["sessionId"]),
    ])
  const ids = linkedIds(candidates.rows, ["id"])
  // A session delete also drops its peer messages, unless the other end is protected.
  const peers = await db.sessionPeerMessages
    .where("senderSessionId")
    .anyOf([...ids])
    .or("receiverSessionId")
    .anyOf([...ids])
    .toArray()
  return new Set([...ids, ...linkedIds(peers, ["senderSessionId", "receiverSessionId"])])
}

export async function readCleanupRowOwnership(
  db: CogniaDB,
  { candidates, messageScans }: ReadCleanupRowOwnershipOptions = {}
): Promise<CleanupRowOwnership> {
  const { goals, plans, loops, runs } = await readOwnerRows(db, candidates)
  const lineage = candidates
    ? await readSessionLineage(
        db,
        await candidateSessionIds(db, candidates, [...goals, ...plans, ...loops, ...runs])
      )
    : undefined
  const sessions = lineage?.sessions ?? (await db.sessions.toArray())
  const protectedSessions = new Set(
    sessions
      .filter((row) => row.programmaticCreator === "host-state" || row.deliverySourceHosts?.length)
      .map((row) => row.id)
  )
  // persistConfirmedState marks newly created sessions, but retains an existing
  // row's creator. Its persisted channel binding covers those updates as well.
  for (const { state } of await db.hostStateChannels.toArray()) {
    if (state.kind === "session") protectedSessions.add(state.sessionId)
    else for (const summary of state.sessions) protectedSessions.add(summary.sessionId)
  }
  propagateProtection(sessions, protectedSessions)

  // materializeOptimisticMessages also persists metadata.hostState. Retain
  // that provenance if its channel or session creator is no longer present.
  if (lineage) {
    for (const sessionId of lineage.visited) {
      if (protectedSessions.has(sessionId)) continue
      if (await hasHostedMessage(db, sessionId, messageScans)) protectedSessions.add(sessionId)
    }
  } else {
    for (const sessionId of await readAllHostedSessions(db)) protectedSessions.add(sessionId)
  }
  propagateProtection(sessions, protectedSessions)

  const localSessions = new Set(
    sessions.filter((row) => !protectedSessions.has(row.id)).map((row) => row.id)
  )
  const protectedOwners = (rows: readonly OwnerRow[]) =>
    new Set(rows.filter((row) => protectedSessions.has(row.sessionId ?? "")).map((row) => row.id))
  const protectedGoals = protectedOwners(goals)
  const protectedPlans = protectedOwners(plans)
  const protectedLoops = protectedOwners(loops)
  const protectedRuns = protectedOwners(runs)
  const localRuns = new Set(
    runs.filter((row) => localSessions.has(row.sessionId ?? "")).map((row) => row.id)
  )
  const protects = (sessionId: string) =>
    protectedSessions.has(sessionId) ||
    (sessionId !== "" && lineage !== undefined && !lineage.visited.has(sessionId))
  return {
    allows(table, value) {
      if (!value || typeof value !== "object") return false
      const row = value as Record<string, unknown>
      const id = (key: string) => (typeof row[key] === "string" ? (row[key] as string) : "")
      if (table === "sessions") return !protects(id("id"))
      if (
        DIRECT_SESSION_LINK_KEYS.some((key) => protects(id(key))) ||
        protectedGoals.has(id("goalId")) ||
        protectedPlans.has(id("planId")) ||
        protectedLoops.has(id("loopId")) ||
        protectedRuns.has(id("runId"))
      )
        return false
      if (table === "messages" && (row.metadata as { hostState?: unknown } | undefined)?.hostState)
        return false
      if (!SESSION_OWNED_SYNC_SOURCES.has(table)) return true
      if (table === "executionRunBindings") return localRuns.has(id("runId"))
      // A session link without its owning session cannot establish local
      // provenance (for example, a stale mirrored message after disconnect).
      return localSessions.has(id("sessionId"))
    },
  }
}
