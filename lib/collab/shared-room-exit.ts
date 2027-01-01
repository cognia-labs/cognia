/**
 * Leave a shared conversation, or delete it for everyone.
 *
 * Two steps: the server ends it, then this device removes its copy and, with
 * it, the live file shares it holds for the conversation. The first step is
 * noted on the room's sync state, so when the second one fails it is the only
 * one tried again, also after a restart.
 */

import { loggers } from "@cognia/logging"
import { deleteSessionsWithTeardown } from "@/lib/chat/session-deletion"
import { noteCollabChatMembership, sharedChatCacheKey } from "@/lib/db/collab-chat-mirror"
import { CollabError, type CollabClient } from "./client"
import { purgeRevokedSharedSession } from "./shared-chat-sync"

type ExitClient = { readonly baseUrl?: string } & Pick<CollabClient, "getSharedSession">

export interface SharedRoomRef {
  localSessionId: string
  orgId: string
  sharedSessionId: string
}

/** `copy-kept`: the server is done, and the copy on this device is still here. */
export type SharedRoomExit = "gone" | "copy-kept"

export async function leaveSharedRoom(
  client: ExitClient & Pick<CollabClient, "removeSessionMember">,
  room: SharedRoomRef,
  userId: string
): Promise<SharedRoomExit> {
  await endOnServer(client, room, () =>
    client.removeSessionMember(room.orgId, room.sharedSessionId, userId)
  )
  return finishExit(client, room, "left")
}

export async function deleteSharedRoom(
  client: ExitClient & Pick<CollabClient, "deleteSharedSession">,
  room: SharedRoomRef,
  baseRevision: number
): Promise<SharedRoomExit> {
  await endOnServer(client, room, () =>
    client.deleteSharedSession(room.orgId, room.sharedSessionId, {
      operationId: `delete-session:${crypto.randomUUID()}`,
      baseRevision,
    })
  )
  return finishExit(client, room, "deleted")
}

async function endOnServer(
  client: ExitClient,
  { orgId, sharedSessionId }: SharedRoomRef,
  request: () => Promise<void>
): Promise<void> {
  try {
    await request()
  } catch (error) {
    if (!(error instanceof CollabError)) throw error
    // A refusal may mean an earlier try landed and its answer was lost.
    const held = await client.getSharedSession(orgId, sharedSessionId).catch((cause: unknown) => {
      if (cause instanceof CollabError && cause.isAccessLost) return null
      throw error
    })
    if (held && held.status !== "deleting") throw error
  }
}

async function finishExit(
  client: ExitClient,
  room: SharedRoomRef,
  ended: "left" | "deleted"
): Promise<SharedRoomExit> {
  try {
    await noteCollabChatMembership(
      sharedChatCacheKey(room.orgId, room.sharedSessionId, client.baseUrl),
      room.orgId,
      { ended }
    )
    await removeSharedRoomCopy(room, client.baseUrl)
    return "gone"
  } catch (error) {
    loggers.store.warn("local copy of an ended shared conversation is still here", {
      sessionId: room.localSessionId,
      error: String(error),
    })
    return "copy-kept"
  }
}

/** Remove what this device holds of a room its person is no longer in. */
export async function removeSharedRoomCopy(room: SharedRoomRef, endpoint?: string): Promise<void> {
  await deleteSessionsWithTeardown([room.localSessionId])
  await purgeRevokedSharedSession(room.sharedSessionId, room.orgId, endpoint)
}
