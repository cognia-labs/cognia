/**
 * A turn the agent starts by itself: a background job of it ended, or something
 * inside it sent the next message. Nobody asked for it through a run, so its
 * events arrive `out_of_band`.
 *
 * A paired page and its Host both keep such a turn, each from the same events.
 * They have to name its messages alike, or the page would show them twice.
 */
import type { UIMessage } from "ai"
import type {
  ExternalAgentContentBlockStartEvent,
  ExternalAgentEvent,
} from "@cognia/plugin-contract/types/agent/external-agent"

import { automatedTurnMetadata } from "@cognia/agent-config-types/automated-turn"

/** The id of the turn that `start` opens, and of its reply. */
export function agentTurnId(start: ExternalAgentEvent): string {
  return `external-turn:${start.sessionId}:${new Date(start.timestamp).getTime()}`
}

/** Whether the agent reports a message it was given, rather than one it says. */
export function isAgentTurnInput(
  event: ExternalAgentEvent
): event is ExternalAgentContentBlockStartEvent {
  return event.type === "content_block_start" && event.role === "user"
}

export function agentTurnInputId(turnId: string, event: ExternalAgentContentBlockStartEvent) {
  return event.messageId ?? `external-user:${turnId}`
}

/** The message with one more block of what the agent was given; `undefined` for a block nobody can read. */
export function withAgentTurnInput(
  existing: UIMessage | undefined,
  turnId: string,
  event: ExternalAgentContentBlockStartEvent
): UIMessage | undefined {
  const { block } = event
  const part =
    block.type === "text"
      ? { type: "text" as const, text: block.text }
      : block.type === "image"
        ? {
            type: "file" as const,
            mediaType: block.mimeType,
            url: `data:${block.mimeType};base64,${block.data}`,
          }
        : undefined
  if (!part) return undefined
  return {
    id: agentTurnInputId(turnId, event),
    role: "user",
    parts: [...(existing?.parts ?? []), part],
    metadata: {
      ...((existing?.metadata as Record<string, unknown> | undefined) ?? {}),
      // Reported by the external runtime, not typed here: never the
      // requester's instruction (ADR-0239).
      ...automatedTurnMetadata("external-runtime"),
    },
  }
}
