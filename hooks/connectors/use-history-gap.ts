"use client"

/** What a platform conversation may be missing from while its bot was offline. */

import { useEffect, useReducer } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import {
  readHistoryState,
  type ConversationHistoryState,
} from "@/lib/connectors/inbox-writes/history"
import { INBOX_WRITE_COMMANDS } from "@/lib/connectors/inbox-writes/route"
import { useInboxWriteReadiness } from "@/lib/connectors/inbox-writes/use-inbox-write-route"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"

/** A paired Host sends no word of a change; a reading under way here has no row to watch. */
const HOST_REREAD_MS = 60_000
const READING_REREAD_MS = 5_000

export interface HistoryGap {
  adapterId: string
  state: ConversationHistoryState | null
  refresh: () => void
}

function adapterOf(conversationKey: string): string {
  try {
    return parseConversationKey(conversationKey).adapterId
  } catch {
    return ""
  }
}

export function useHistoryGap(conversationKey = ""): HistoryGap {
  const { route, availability } = useInboxWriteReadiness(INBOX_WRITE_COMMANDS.history)
  const epoch = useActiveDatabaseEpoch()
  const [revision, refresh] = useReducer((count: number) => count + 1, 0)
  const adapterId = adapterOf(conversationKey)
  const canRead = availability.state === "available" && adapterId !== ""
  const scope = `${epoch}|${route}|${conversationKey}`
  const read = useLiveQuery(async () => {
    if (typeof window === "undefined" || !canRead) return { scope, state: null }
    return {
      scope,
      // Not knowing is no news: the conversation itself still works.
      state: await readHistoryState({ conversationKey, adapterId }).catch(() => null),
    }
  }, [scope, canRead, conversationKey, adapterId, revision])
  const state = read?.scope === scope ? read.state : null
  const every =
    canRead && conversationKey
      ? state?.gap?.state === "reading"
        ? READING_REREAD_MS
        : route === "remote"
          ? HOST_REREAD_MS
          : 0
      : 0
  useEffect(() => {
    if (!every) return
    const timer = setInterval(refresh, every)
    return () => clearInterval(timer)
  }, [every])
  return { adapterId, state, refresh }
}
