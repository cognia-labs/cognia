// Persisted row ownership is separate from target selection: the desktop's
// base DB keeps Host mirrors after disconnect. Preview and deletion share this
// policy, including the guard used by the canonical session cascade.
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

const DIRECT_SESSION_LINK_KEYS = ["sessionId", "senderSessionId", "receiverSessionId"] as const
const INDIRECT_OWNER_LINK_KEYS = ["goalId", "planId", "loopId", "runId"] as const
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

export function extractCandidateSessionScope(
  tableName: string,
  rows: readonly unknown[]
): ReadonlySet<string> | undefined {
  if (rows.length === 0) return new Set()
  const ids = new Set<string>()
  for (const value of rows) {
    if (!value || typeof value !== "object") return undefined
    const record = value as Record<string, unknown>
    if (tableName === "sessions") {
      if (typeof record.id === "string" && record.id.length > 0) ids.add(record.id)
      continue
    }
    for (const key of INDIRECT_OWNER_LINK_KEYS) {
      if (typeof record[key] === "string" && record[key].length > 0) return undefined
    }
    for (const key of DIRECT_SESSION_LINK_KEYS) {
      const link = record[key]
      if (typeof link === "string" && link.length > 0) ids.add(link)
    }
  }
  return ids
}

export interface CleanupRowOwnership {
  allows(table: string, row: unknown): boolean
}

export interface ReadCleanupRowOwnershipOptions {
  /**
   * When revalidating a specific set of candidate sessions inside a cleanup
   * write transaction, only scan messages belonging to unprotected sessions in
   * their connected lineage component instead of scanning every message in the
   * database.
   */
  scopeSessionIds?: ReadonlySet<string>
}

export async function readCleanupRowOwnership(
  db: CogniaDB,
  options: ReadCleanupRowOwnershipOptions = {}
): Promise<CleanupRowOwnership> {
  const sessions = await db.sessions.toArray()
  const channels = await db.hostStateChannels.toArray()
  const protectedSessions = new Set(
    sessions
      .filter((row) => row.programmaticCreator === "host-state" || row.deliverySourceHosts?.length)
      .map((row) => row.id)
  )
  // persistConfirmedState marks newly created sessions, but retains an existing
  // row's creator. Its persisted channel binding covers those updates as well.
  for (const { state } of channels) {
    if (state.kind === "session") protectedSessions.add(state.sessionId)
    else for (const summary of state.sessions) protectedSessions.add(summary.sessionId)
  }
  const bindingOwners = new Map(
    [...new Set([...sessions.map((row) => row.id), ...protectedSessions])].map((id) => [
      surfaceBindingKey({ kind: "session", sessionId: id }),
      id,
    ])
  )
  // Build O(N) directed/undirected adjacency maps once rather than re-scanning
  // all `sessions` in nested `do { for ... } while (expanded)` loops.
  const propagateProtected = () => {
    const neighbors = new Map<string, string[]>()
    const addEdge = (from: string | undefined, to: string | undefined) => {
      if (!from || !to) return
      const list = neighbors.get(from)
      if (list) list.push(to)
      else neighbors.set(from, [to])
    }
    for (const row of sessions) {
      const sideChatOwner = bindingOwners.get(row.surfaceBindingKey ?? "")
      const attachedOwner =
        row.parentSessionId &&
        row.attachedChild?.parentSessionId === row.parentSessionId &&
        row.attachedChild.lifecycleOwnerSessionId === row.parentSessionId
          ? row.parentSessionId
          : undefined
      // If attachedOwner or sideChatOwner is protected -> row is protected
      addEdge(attachedOwner, row.id)
      addEdge(sideChatOwner, row.id)
      // If row is protected -> parentSessionId & sideChatOwner are protected
      addEdge(row.id, row.parentSessionId)
      addEdge(row.id, sideChatOwner)
    }
    const queue = [...protectedSessions]
    for (let i = 0; i < queue.length; i += 1) {
      const next = neighbors.get(queue[i]!)
      if (!next) continue
      for (const target of next) {
        if (!protectedSessions.has(target)) {
          protectedSessions.add(target)
          queue.push(target)
        }
      }
    }
  }

  propagateProtected()

  // materializeOptimisticMessages also persists metadata.hostState. Retain
  // that provenance if its channel or session creator is no longer present.
  // Use batched `toArray()` queries instead of `messages.each()` so encrypted
  // databases decrypt pages in parallel rather than spinning a serial cursor.
  if (options.scopeSessionIds !== undefined) {
    const component = new Set(options.scopeSessionIds)
    const undirected = new Map<string, string[]>()
    const linkBoth = (a: string | undefined, b: string | undefined) => {
      if (!a || !b) return
      let la = undirected.get(a)
      if (!la) {
        la = []
        undirected.set(a, la)
      }
      la.push(b)
      let lb = undirected.get(b)
      if (!lb) {
        lb = []
        undirected.set(b, lb)
      }
      lb.push(a)
    }
    for (const row of sessions) {
      const sideChatOwner = bindingOwners.get(row.surfaceBindingKey ?? "")
      const attachedOwner =
        row.parentSessionId &&
        row.attachedChild?.parentSessionId === row.parentSessionId &&
        row.attachedChild.lifecycleOwnerSessionId === row.parentSessionId
          ? row.parentSessionId
          : undefined
      linkBoth(row.id, row.parentSessionId)
      linkBoth(row.id, sideChatOwner)
      linkBoth(row.id, attachedOwner)
    }
    const queue = [...component]
    for (let i = 0; i < queue.length; i += 1) {
      const next = undirected.get(queue[i]!)
      if (!next) continue
      for (const target of next) {
        if (!component.has(target)) {
          component.add(target)
          queue.push(target)
        }
      }
    }
    for (const sessionId of component) {
      if (protectedSessions.has(sessionId)) continue
      // Include legacy messages without createdAt. Only materialize one
      // page of encrypted bodies at a time, stopping at the first Host marker.
      const keys = await db.messages.where("sessionId").equals(sessionId).primaryKeys()
      for (let offset = 0; offset < keys.length; offset += MESSAGE_OWNERSHIP_PAGE_SIZE) {
        const rows = await db.messages.bulkGet(
          keys.slice(offset, offset + MESSAGE_OWNERSHIP_PAGE_SIZE)
        )
        if (rows.some((row) => row?.metadata?.hostState)) {
          protectedSessions.add(sessionId)
          break
        }
      }
    }
  } else {
    let after: string | undefined
    for (;;) {
      const page = await (
        after === undefined ? db.messages.orderBy("id") : db.messages.where("id").above(after)
      )
        .limit(MESSAGE_OWNERSHIP_PAGE_SIZE)
        .toArray()
      if (page.length === 0) break
      for (const row of page) {
        if (row.metadata?.hostState) protectedSessions.add(row.sessionId)
      }
      after = page[page.length - 1].id
      if (page.length < MESSAGE_OWNERSHIP_PAGE_SIZE) break
    }
  }

  for (const id of protectedSessions) {
    bindingOwners.set(surfaceBindingKey({ kind: "session", sessionId: id }), id)
  }
  propagateProtected()
  const localSessions = new Set(
    sessions.filter((row) => !protectedSessions.has(row.id)).map((row) => row.id)
  )
  // Read sequentially: encrypted cursors in a shared transaction must not hold
  // each other open while awaiting decryption.
  const goals = await db.chatGoals.toArray()
  const plans = await db.agentPlans.toArray()
  const loops = await db.loops.toArray()
  const runs = await db.executionRuns.toArray()
  const protectedGoals = new Set(
    goals.filter((row) => protectedSessions.has(row.sessionId)).map((row) => row.id)
  )
  const protectedPlans = new Set(
    plans.filter((row) => protectedSessions.has(row.sessionId)).map((row) => row.id)
  )
  const protectedLoops = new Set(
    loops.filter((row) => protectedSessions.has(row.sessionId)).map((row) => row.id)
  )
  const protectedRuns = new Set(
    runs.filter((row) => protectedSessions.has(row.sessionId ?? "")).map((row) => row.id)
  )
  const localRuns = new Set(
    runs.filter((row) => localSessions.has(row.sessionId ?? "")).map((row) => row.id)
  )
  return {
    allows(table, value) {
      if (!value || typeof value !== "object") return false
      const row = value as Record<string, unknown>
      const id = (key: string) => (typeof row[key] === "string" ? (row[key] as string) : "")
      if (table === "sessions") return !protectedSessions.has(id("id"))
      if (
        protectedSessions.has(id("sessionId")) ||
        protectedSessions.has(id("senderSessionId")) ||
        protectedSessions.has(id("receiverSessionId")) ||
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
