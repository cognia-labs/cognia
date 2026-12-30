/**
 * The conversations most recently worked in, for a short "recent" menu.
 *
 * Across every workspace, like the menu that lists them, so opening one goes
 * through `lib/chat/focus-session.ts`, which follows it into its own. Read off
 * the `updatedAt` index and stopped at `limit`: this runs in a live query on
 * every desktop route, where reading the whole table to show eight rows does
 * not belong.
 */

import type { ChatSession } from "@cognia/agent-config-types"

import { isSessionExposed } from "@/lib/chat/session-exposure"
import { getDb } from "@/lib/db/schema"

export function listRecentSessions(limit: number): Promise<ChatSession[]> {
  return getDb()
    .sessions.orderBy("updatedAt")
    .reverse()
    .filter((session) => session.archivedAt == null && isSessionExposed(session, "main-list"))
    .limit(limit)
    .toArray()
}
