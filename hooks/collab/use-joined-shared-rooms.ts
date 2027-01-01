"use client"

/**
 * Shared conversations this person joined that have not loaded on this device,
 * and loading one. The invite is spent by then, so this is the only way on;
 * the note it reads survives closing the dialog and restarting.
 */

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { CollabError } from "@/lib/collab/client"
import { openAcceptedSharedSession, type JoinedSharedRoom } from "@/lib/collab/open-shared-session"
import { resolveCurrentCollabContext } from "@/lib/collab/runtime-client"
import { listUnloadedJoinedRooms, sharedChatCacheKey } from "@/lib/db/collab-chat-mirror"

/**
 * `lost`: this person was removed since. `elsewhere`: the room belongs to an
 * organization or server this app is not signed in to now.
 */
export type LoadJoinedRoomResult = "opened" | "failed" | "lost" | "elsewhere"

const NONE: readonly JoinedSharedRoom[] = Object.freeze([])

export function useJoinedSharedRooms(switchToDm: () => void): {
  rooms: readonly JoinedSharedRoom[]
  /** The room being loaded. */
  loading: string | null
  load: (room: JoinedSharedRoom) => Promise<LoadJoinedRoomResult>
} {
  const rooms = useLiveQuery(
    async () =>
      (await listUnloadedJoinedRooms()).map(({ sessionId, joined }): JoinedSharedRoom => ({
        key: sessionId,
        ...joined!,
      })),
    [],
    NONE
  )
  const [loading, setLoading] = useState<string | null>(null)

  const load = async (room: JoinedSharedRoom): Promise<LoadJoinedRoomResult> => {
    setLoading(room.key)
    try {
      const context = await resolveCurrentCollabContext()
      if (
        !context ||
        sharedChatCacheKey(context.orgId, room.sharedSessionId, context.client.baseUrl) !== room.key
      )
        return "elsewhere"
      await openAcceptedSharedSession({
        client: context.client,
        orgId: context.orgId,
        sharedSessionId: room.sharedSessionId,
        switchToDm,
      })
      return "opened"
    } catch (error) {
      return error instanceof CollabError && error.isAccessLost ? "lost" : "failed"
    } finally {
      setLoading(null)
    }
  }

  return { rooms, loading, load }
}
