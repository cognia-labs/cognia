/**
 * The unfinished share a private conversation remembers.
 *
 * Sharing takes several requests. What was started is written on the session
 * row before the first one, so closing the panel or restarting goes on with the
 * same room, and a share that starts over can delete the room it replaces.
 */

import type { ChatSharingAttempt, SharedSession } from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import type { CollabClient } from "./client"
import { isAccessRefusal } from "./sync"

type AbandonedRoomClient = { readonly baseUrl?: string } & Pick<
  CollabClient,
  "createSharedSession" | "getSharedSession" | "listSessionMembers" | "deleteSharedSession"
>

/** Write the attempt on its conversation; null forgets it. */
export async function writeSharingAttempt(
  localSessionId: string,
  attempt: ChatSharingAttempt | null
): Promise<void> {
  const db = getDb()
  // Device bookkeeping: it neither reorders the conversation nor syncs.
  await db.sessions.update(localSessionId, { sharingAttempt: attempt ?? undefined })
}

/** The rooms unfinished shares of this device are still filling. */
export async function listUnfinishedSharedRooms(
  orgId: string,
  endpoint?: string
): Promise<Set<string>> {
  const rows = await getDb()
    .sessions.filter(
      ({ sharingAttempt }) =>
        sharingAttempt?.sharedSessionId !== undefined &&
        sharingAttempt.orgId === orgId &&
        (sharingAttempt.endpoint ?? "") === (endpoint ?? "")
    )
    .toArray()
  return new Set(rows.map((row) => row.sharingAttempt!.sharedSessionId!))
}

/**
 * Give up an unfinished share: delete its room and forget it. A room somebody
 * else joined stays, and so does one on a service this client does not speak
 * to. A server that cannot be reached keeps the attempt, to be tried again.
 */
export async function discardSharingAttempt(
  client: AbandonedRoomClient,
  localSessionId: string,
  attempt: ChatSharingAttempt
): Promise<void> {
  if ((attempt.endpoint ?? "") === (client.baseUrl ?? "")) {
    try {
      await deleteAbandonedRoom(client, attempt)
    } catch (error) {
      // Deleted already, or no longer this person's to delete.
      if (!isAccessRefusal(error)) throw error
    }
  }
  await writeSharingAttempt(localSessionId, null)
}

async function deleteAbandonedRoom(
  client: AbandonedRoomClient,
  attempt: ChatSharingAttempt
): Promise<void> {
  const { orgId, workspaceId, operation } = attempt
  const room: SharedSession = attempt.sharedSessionId
    ? await client.getSharedSession(orgId, attempt.sharedSessionId)
    : // The answer that named the room was lost: the same operation names it
      // again. Had it never arrived, this room is deleted below, unseen.
      await client.createSharedSession(orgId, workspaceId, {
        title: operation,
        importing: attempt.kind === "history",
        operationId: `${operation}:create`,
      })
  if (room.status === "deleting") return
  if (room.status !== "importing" && (await client.listSessionMembers(orgId, room.id)).length > 1)
    return
  await client.deleteSharedSession(orgId, room.id, {
    operationId: `${operation}:discard`,
    baseRevision: room.revision,
  })
}
