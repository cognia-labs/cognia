/**
 * A conversation keeps pointing at the agent-side session it continues, live
 * and in its row. Once that session is deleted the pointer names nothing, and
 * an agent that cannot tell in advance would refuse every later turn. Dropping
 * it makes the next turn start a new session with the transcript handed over.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import { externalLink, withoutNativeConversation } from "@/lib/chat/engine-session"
import { getDb } from "@/lib/db/schema"
import { freezeImportedSession, updateEngineSession } from "@/lib/db/sessions"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"

/**
 * Forget a deleted native session in every conversation that continues it.
 * `agentIds` are the configurations that read the same history: the one it was
 * deleted through, and those sharing its state (ADR-0216).
 */
export async function forgetNativeSession(
  agentIds: readonly string[],
  nativeSessionId: string
): Promise<void> {
  const { sessionExternalLinks, setSessionExternalLink } = useAgentRuntimeStore.getState()
  for (const [chatId, link] of Object.entries(sessionExternalLinks)) {
    if (!link.host && agentIds.includes(link.agentId) && link.sessionId === nativeSessionId)
      setSessionExternalLink(chatId, undefined)
  }

  // Neither pointer is indexed; deleting native history is a rare, asked-for act.
  const rows = await getDb()
    .sessions.filter((row) => {
      const link = externalLink(row.engineSession)
      return link?.nativeId === nativeSessionId
        ? agentIds.includes(link.agentId)
        : isNativeBoundTo(row, agentIds, nativeSessionId)
    })
    .toArray()
  for (const row of rows) {
    await updateEngineSession(
      row.id,
      (current) => {
        const link = externalLink(current)
        return link?.nativeId === nativeSessionId && agentIds.includes(link.agentId)
          ? withoutNativeConversation(current)
          : current
      },
      { guard: false, touch: false }
    )
    // Its source is gone: the imported copy is all there is, so it is Cognia's.
    if (isNativeBoundTo(row, agentIds, nativeSessionId)) await freezeImportedSession(row.id)
  }
}

function isNativeBoundTo(
  row: ChatSession,
  agentIds: readonly string[],
  nativeSessionId: string
): boolean {
  const owner = row.composition?.verifiedNativeResumeAgentId
  return (
    row.importOwnership === "native-bound" &&
    row.importRuntimeBinding?.nativeSessionId === nativeSessionId &&
    Boolean(owner && agentIds.includes(owner))
  )
}
