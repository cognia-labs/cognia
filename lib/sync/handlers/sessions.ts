import type { ChatSession } from "@cognia/agent-config-types"
import Dexie from "dexie"
import { markSessionRemoved } from "@/lib/chat/search/indexer"
import { removeSessionProjections, searchProjectionStores } from "@/lib/db/chat-search-text"
import { sessionsAwaitingHostIntent } from "@/lib/db/mobile-outbound-queue"
import { getDb } from "@/lib/db/schema"
import type { Transport } from "@/lib/tauri/transport-types"

import type { SyncCursor, SyncOutcome } from "../types"
import { runSyncHandler } from "./base"
import { mergePortableManagedContext } from "@/lib/task-workspace/managed-workspace"

/** The stores {@link dropMirroredSessions} writes besides `sessions`. */
export function sessionCascadeStores(db: ReturnType<typeof getDb>) {
  return [db.messages, db.chatDrafts, ...searchProjectionStores(db)]
}

/** Drop conversations the Host deleted, and what the search index holds of them. */
export async function dropMirroredSessions(
  db: ReturnType<typeof getDb>,
  sessionIds: string[]
): Promise<void> {
  await db.transaction("rw", [db.sessions, ...sessionCascadeStores(db)], async () => {
    await db.sessions.bulkDelete(sessionIds)
    await db.messages.where("sessionId").anyOf(sessionIds).delete()
    await db.chatDrafts.bulkDelete(sessionIds)
    await removeSessionProjections(db, sessionIds)
  })
  const publish = () => {
    for (const sessionId of sessionIds) markSessionRemoved(sessionId)
  }
  let transaction = Dexie.currentTransaction
  if (!transaction) return publish()
  while (transaction.parent) transaction = transaction.parent
  transaction.on("complete", () => Dexie.ignoreTransaction(publish))
}

export function syncSessions(transport: Transport, cursor: SyncCursor): Promise<SyncOutcome> {
  return runSyncHandler<ChatSession>(
    {
      table: "sessions",
      getTable: () => getDb().sessions,
      // A rebuild after the tombstones expired learns of the session only, so
      // its messages go with it here.
      applyDeletes: async (ids, assertCurrent) => {
        assertCurrent()
        await dropMirroredSessions(getDb(), ids)
      },
      relatedTables: sessionCascadeStores(getDb()).map((store) => store.name),
      applyRows: async (rows, assertCurrent) => {
        const db = getDb()
        const table = db.sessions
        // These rows were read before the Host saw what was picked here.
        const modelPicked = await sessionsAwaitingHostIntent("session.model")
        const environmentPicked = await sessionsAwaitingHostIntent("session.environment")
        await db.transaction("rw", table, async () => {
          // Every session can have a device-local Host binding. Read and merge
          // atomically so an arriving delta cannot erase a concurrent choice.
          const existing = new Map(
            (await table.bulkGet(rows.map((row) => row.id)))
              .filter((row): row is ChatSession => row !== undefined)
              .map((row) => [row.id, row])
          )
          assertCurrent()
          await table.bulkPut(
            rows.map((rawRow) => {
              const {
                hostBinding: _untrustedBinding,
                sharingAttempt: _untrustedAttempt,
                externalAgentModels: _hostAgentModels,
                remoteExternalOwners: _hostInternalOwners,
                remoteExternalRunOutcomes: _hostOutcomes,
                sourceHostAgent: _untrustedMarker,
                ...row
              } = rawRow as ChatSession & {
                remoteExternalOwners?: unknown
                remoteExternalRunOutcomes?: unknown
                sourceHostAgent?: unknown
              }
              const local = existing.get(row.id) as
                (ChatSession & { remoteExternalOwners?: unknown }) | undefined
              // Device-local binding, non-builtin lane and per-agent model picks stay
              // with this device. Everything else on the row (working dir, SDK resume
              // ids, execution context) is the source Host's truth — except when the
              // incoming Host row carries neither an executionContext nor an explicit
              // workingDir AND still matches the local context's projectId (e.g. a
              // newly created mobile chat syncing back from an older Host or racing
              // session.create), in which case preserving the local executionContext
              // avoids wiping the user's checkout/base choice without keeping stale
              // context across project changes.
              const localProjectId = local?.executionContext?.projectId || undefined
              const incomingProjectId = row.projectId || undefined
              const sameProject = localProjectId === incomingProjectId
              const merged = row.executionContext
                ? {
                    ...row,
                    executionContext: mergePortableManagedContext(
                      row.executionContext,
                      local?.executionContext
                    ),
                  }
                : local?.executionContext && !row.workingDir && sameProject
                  ? { ...row, executionContext: local.executionContext }
                  : row
              const { runtimeRef: incomingLane, ...rest } = merged
              const lane = deviceLane(incomingLane, local?.runtimeRef)
              return {
                ...rest,
                ...(local && modelPicked.has(row.id)
                  ? {
                      model: local.model,
                      providerOverride: local.providerOverride,
                      accountId: local.accountId,
                    }
                  : {}),
                // A Host-local agent cannot become this device's runtime, but the
                // attached viewer must not send a builtin turn into its session.
                ...(incomingLane && incomingLane.kind !== "builtin"
                  ? { sourceHostAgent: true }
                  : {}),
                ...(local && rest.executionContext && environmentPicked.has(row.id)
                  ? {
                      executionContext: {
                        ...rest.executionContext,
                        environment: local.executionContext?.environment,
                      },
                    }
                  : {}),
                ...(lane ? { runtimeRef: lane } : {}),
                // The agent session this device resumes on that lane; the source
                // Host's row knows none.
                ...(lane && lane.kind !== "builtin" && local?.engineSession
                  ? { engineSession: local.engineSession }
                  : {}),
                ...(local?.hostBinding ? { hostBinding: local.hostBinding } : {}),
                // A Host conversation shared from this device is bound here only;
                // losing that would offer to share it a second time.
                ...(local?.collaboration && !rest.collaboration
                  ? { collaboration: local.collaboration }
                  : {}),
                ...(local?.sharingAttempt ? { sharingAttempt: local.sharingAttempt } : {}),
                ...(local?.externalAgentModels
                  ? { externalAgentModels: local.externalAgentModels }
                  : {}),
                ...(local?.remoteExternalOwners
                  ? { remoteExternalOwners: local.remoteExternalOwners }
                  : {}),
              }
            })
          )
        })
      },
    },
    transport,
    cursor
  )
}

/**
 * A lane names a process relative to the device that runs it (ADR-0268 §9).
 * The source Host's builtin engine is the thread's, because its turns run
 * there; a local agent or a Host configuration picked on this device stays
 * this device's, and an agent local to the source Host names nothing here.
 */
export function deviceLane(
  incoming: ChatSession["runtimeRef"],
  local: ChatSession["runtimeRef"]
): ChatSession["runtimeRef"] {
  if (local && local.kind !== "builtin") return local
  return incoming?.kind === "builtin" ? incoming : local
}
