/**
 * What is kept of a turn on an external agent when no chat page drives it: a
 * Host's background wake (`lib/background-tasks/host-external-turn.ts`) and a
 * board task's attempt (`lib/scheduler/executors/external-attempt.ts`).
 */

import type { UIMessage } from "ai"
import type { ExternalAgentTokenUsage } from "@cognia/plugin-contract/types/agent/external-agent"
import type { HostExternalSession } from "@/lib/background-tasks/host-session-runtime"
import { NEEDS_APPROVAL_STATUS } from "@/lib/ai/agent/execution/permissions/unattended-responder"

export interface ExternalReply {
  id: string
  text: string
  agentId: string
  startedAt: number
  completedAt: number
  model?: string
  needsApproval?: boolean
}

/** The agent's answer as a message of the conversation. */
export function externalReplyMessage(reply: ExternalReply): UIMessage {
  return {
    id: reply.id,
    role: "assistant",
    parts: [{ type: "text", text: reply.text, state: "done" }] as UIMessage["parts"],
    metadata: {
      run: {
        providerId: "external",
        startedAt: reply.startedAt,
        completedAt: reply.completedAt,
        ...(reply.model ? { modelId: reply.model } : {}),
        ...(reply.needsApproval ? { finishReason: NEEDS_APPROVAL_STATUS } : {}),
      },
      externalAgent: { agentId: reply.agentId },
    },
  }
}

/** Remember the agent's own conversation, so the next turn goes on in it. */
export async function keepExternalConversation(
  sessionId: string,
  agentId: string,
  nativeId: string,
  hostRevision?: string,
  previousSessionId?: string
): Promise<void> {
  const [
    { getDb },
    { updateEngineSession },
    { externalLinks, withExternalConversation },
    { rememberGatewaySession },
  ] = await Promise.all([
    import("@/lib/db/schema"),
    import("@/lib/db/sessions"),
    import("@/lib/chat/engine-session"),
    import("@/lib/ai/agent/external/session/session-models"),
  ])
  const db = getDb()
  await db.transaction("rw", db.sessions, async () => {
    await updateEngineSession(sessionId, (current) => {
      const link = externalLinks(current).find(
        (entry) => entry.agentId === agentId && entry.nativeId === nativeId
      ) ?? { agentId, nativeId }
      const { sessions } = rememberGatewaySession(current, link)
      return withExternalConversation(current, link, sessions)
    })
    if (hostRevision === undefined) return
    await db.sessions
      .where("id")
      .equals(sessionId)
      .modify((row: HostExternalSession) => {
        const owners = (row.remoteExternalOwners ??= {})
        const key = `${agentId}:${nativeId}`
        // A wake has no caller identity. Keep the paired owner even if the
        // harness rotates its session id, without replacing an existing owner.
        const previous = previousSessionId ? owners[`${agentId}:${previousSessionId}`] : undefined
        owners[key] = {
          ...(owners[key] ?? previous),
          revision: hostRevision,
          updatedAt: Date.now(),
        }
      })
  })
}

export interface ExternalTurnUsage {
  sessionId: string
  messageId: string
  usage: ExternalAgentTokenUsage
  /** The session the turn ran in: a gateway task link says who paid. */
  externalSessionId?: string
  model?: string
  agentId: string
  projectId?: string
  durationMs?: number
  at: number
}

export async function bookExternalTurnUsage(input: ExternalTurnUsage): Promise<void> {
  const [{ recordExternalAgentUsage }, { externalAgentProviderId, isGatewaySessionLink }] =
    await Promise.all([
      import("@/lib/db/session-usage"),
      import("@/lib/ai/agent/external/session/session-models"),
    ])
  await recordExternalAgentUsage({
    sessionId: input.sessionId,
    messageId: input.messageId,
    usage: input.usage,
    ...(input.model ? { model: input.model } : {}),
    payer: isGatewaySessionLink(input.externalSessionId) ? "cognia" : "agent",
    providerId: externalAgentProviderId(input.agentId),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    at: input.at,
  })
}
