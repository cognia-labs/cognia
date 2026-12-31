import type { SDKMessage } from "@cognia/agent-config-types"
import type { CaptureStreamEvent } from "@/lib/ai/agent/execution/capture-types"

type ToolEvent = Extract<CaptureStreamEvent, { type: "tool-call" | "tool-result" }>

function contentBlocks(message: SDKMessage): Record<string, unknown>[] {
  const content = (message as { message?: { content?: unknown } }).message?.content
  if (!Array.isArray(content)) return []
  return content.filter((block) => Boolean(block) && typeof block === "object")
}

/**
 * The tool calls and results in one turn's SDK messages, as the capture events
 * `AgentRunEventProducer` records. A message that repeats a call it already
 * carried (a streamed assistant message does) reports the call once. Text and
 * thinking are left out: a run records what was done, not what was said.
 */
export class SdkToolEvents {
  private readonly calls = new Map<string, { name: string; input: Record<string, unknown> }>()

  /** `withResults` hands the producer the output it reads test counts and failure reasons from. */
  constructor(private readonly options: { withResults?: boolean } = {}) {}

  read(message: SDKMessage): ToolEvent[] {
    const events: ToolEvent[] = []
    if (message.type === "assistant") {
      for (const { type, id, name, input } of contentBlocks(message)) {
        if (
          type !== "tool_use" ||
          typeof id !== "string" ||
          typeof name !== "string" ||
          !input ||
          typeof input !== "object"
        ) {
          continue
        }
        const known = this.calls.has(id)
        this.calls.set(id, { name, input: input as Record<string, unknown> })
        if (!known) {
          events.push({
            type: "tool-call",
            id,
            toolName: name,
            input: input as Record<string, unknown>,
          })
        }
      }
    } else if (message.type === "user") {
      for (const block of contentBlocks(message)) {
        if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue
        const call = this.calls.get(block.tool_use_id)
        events.push({
          type: "tool-result",
          id: block.tool_use_id,
          toolName: call?.name ?? "unknown",
          ...(call ? { input: call.input } : {}),
          result: this.options.withResults ? block.content : undefined,
          isError: Boolean(block.is_error),
        })
      }
    }
    return events
  }
}
