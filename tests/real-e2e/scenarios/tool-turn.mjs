// Shared wire fixture for the real SDK on desktop and Web + Headless.
export const TOOL_TURN_MARKER = "[dual-host:tool-turn]"
export const TOOL_TURN_FINAL_TEXT = "[dual-host] tool turn complete"
export const TOOL_TURN_ID = "toolu_dual_host_1"

export const TOOL_TURN_INPUT = { pattern: "cognia-e2e-tool-turn-*.md" }

export function firstResponse(model = "claude-e2e") {
  return {
    id: "msg_dual_host_tool",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "tool_use", id: TOOL_TURN_ID, name: "Glob", input: TOOL_TURN_INPUT }],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 32 },
  }
}

export function followUpResponse(model = "claude-e2e", failed = false) {
  return {
    id: "msg_dual_host_final",
    type: "message",
    role: "assistant",
    model,
    content: [
      { type: "text", text: failed ? "[dual-host] tool turn failed" : TOOL_TURN_FINAL_TEXT },
    ],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 8 },
  }
}

/** Convert either non-streaming response into the SDK's Messages SSE wire format. */
export function streamingResponse(message) {
  const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const block = message.content[0]
  const tool = block.type === "tool_use"
  const deltas = tool
    ? (() => {
        const input = JSON.stringify(block.input)
        const split = Math.floor(input.length / 2)
        return [input.slice(0, split), input.slice(split)].map((partial_json) => ({
          type: "input_json_delta",
          partial_json,
        }))
      })()
    : [{ type: "text_delta", text: block.text }]
  return [
    event("message_start", {
      message: {
        ...message,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    }),
    event("content_block_start", {
      index: 0,
      content_block: tool ? { ...block, input: {} } : { type: "text", text: "" },
    }),
    ...deltas.map((delta) => event("content_block_delta", { index: 0, delta })),
    event("content_block_stop", { index: 0 }),
    event("message_delta", {
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: { output_tokens: message.usage.output_tokens },
    }),
    event("message_stop", {}),
  ].join("")
}

/** Only the latest textual user prompt selects the scenario; tool results have no prompt. */
export function toolTurnResponse(request) {
  if (!Array.isArray(request.tools) || !request.tools.some((tool) => tool?.name === "Glob"))
    return null
  const messages = Array.isArray(request.messages) ? request.messages : []
  let result
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, content } = messages[i]
    if (role !== "user") continue
    const blocks = Array.isArray(content) ? content : []
    const text =
      typeof content === "string"
        ? content
        : blocks
            .filter((block) => block?.type === "text")
            .map((block) => block.text)
            .join("\n")
    if (text) {
      if (!text.includes(TOOL_TURN_MARKER)) return null
      const message = result
        ? followUpResponse(request.model, result.is_error === true)
        : firstResponse(request.model)
      return { message, sse: streamingResponse(message) }
    }
    result ??= blocks.findLast(
      (block) => block?.type === "tool_result" && block.tool_use_id === TOOL_TURN_ID
    )
  }
  return null
}
