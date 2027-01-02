/**
 * Add one message a workflow wrote to a conversation.
 *
 * Only that row is written. A person, another device or a reply in progress may
 * be writing to the same conversation, and a transcript read here and written
 * back whole would take what they wrote in between with it.
 */

import type { UIMessage } from "ai"

import { automatedTurnMetadata } from "@cognia/agent-config-types/automated-turn"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

export async function appendWorkflowMessage(
  ctx: Pick<StepExecutionContext, "runId" | "stepId" | "stepKey">,
  sessionId: string,
  { role, text }: { role: "user" | "assistant"; text: string }
): Promise<string> {
  const { commitMessageDelta, listRecentMessages, stampSessionLastMessage } =
    await import("@/lib/db/messages")
  // The same for a replayed step, which writes its message again in its place
  // rather than a second copy of it.
  const id = `msg_wf_${ctx.runId}_${ctx.stepKey ?? ctx.stepId}`
  const [last] = await listRecentMessages(sessionId, 1)
  const lastAt = (last?.metadata as { createdAt?: number } | undefined)?.createdAt ?? 0
  // Rows show in the order of their times, and the last one may be this millisecond's.
  const createdAt = Math.max(Date.now(), lastAt + 1)
  const message = {
    id,
    role,
    parts: [{ type: "text", text }],
    // A workflow wrote it, not the person (ADR-0239).
    metadata: { ...automatedTurnMetadata("workflow"), createdAt },
  } as UIMessage
  await commitMessageDelta(sessionId, { upserts: [message] })
  // A replayed message keeps its old time, so the newest one is read, not assumed.
  const [newest] = await listRecentMessages(sessionId, 1)
  if (newest) {
    const { createdAt: newestAt } = newest.metadata as { createdAt: number }
    await stampSessionLastMessage(sessionId, { parts: newest.parts, createdAt: newestAt })
  }
  return id
}
