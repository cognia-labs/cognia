// Per-tool-result capping applied during compaction (generic path).
//
// Implements `CompressionSettings.maxToolResultTokens` + `preserveToolCallMetadata`
// (types/system/compression.ts). Large tool outputs (bash/grep/read) that survive
// verbatim in the kept slices bloat the post-compaction window; this caps each
// tool-result body to ~`maxToolResultTokens` tokens (`shared/text/result-budget.ts`
// says how they are counted), keeping the tool name/status header when
// `preserveToolCallMetadata` is on. It runs on every compaction, so it meets
// bodies it capped before.
//
// The rail keeps tool results as AI SDK `tool-result` parts in `role:"tool"`
// messages, with a typed `output` (what `builtinToModelOutput` and the AI SDK
// produce): `text` / `error-text` carry a string, `json` / `error-json` a
// value, `content` a list of text and media parts. A cap that only read
// string bodies let every one of these through untouched. Media parts are not
// text and are never cut. A cut keeps the recoverable-output reference the body
// states on its first line (a bash spill path or a session result handle).

import { formatToolHeader } from "../shared/text/recoverable-ref.ts"
import { capResultBlocks, capResultText, resultByteLimit } from "../shared/text/result-budget.ts"
import type { ConversationMessage } from "./compaction.ts"

type Part = Record<string, unknown>

function serialize(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return String(value)
  }
}

/** A typed tool output capped to `maxBytes`, or the same object when it fits. */
function capOutput(output: unknown, maxBytes: number, header: (isError: boolean) => string) {
  if (!output || typeof output !== "object") return output
  const typed = output as { type?: unknown; value?: unknown }
  switch (typed.type) {
    case "text":
    case "error-text": {
      if (typeof typed.value !== "string") return output
      const value = capResultText(typed.value, maxBytes, header(typed.type === "error-text"))
      return value === typed.value ? output : { ...typed, value }
    }
    case "json":
    case "error-json": {
      // A cut JSON value is no longer JSON; it becomes the matching text output.
      const isError = typed.type === "error-json"
      const text = serialize(typed.value)
      const value = capResultText(text, maxBytes, header(isError))
      return value === text ? output : { type: isError ? "error-text" : "text", value }
    }
    case "content": {
      if (!Array.isArray(typed.value)) return output
      const blocks = typed.value as (Part | null | undefined)[]
      const value = capResultBlocks(blocks, maxBytes, header(false))
      return value === blocks ? output : { ...typed, value }
    }
    default:
      return output
  }
}

/** Cap one message's tool-result bodies, returning the same ref when unchanged. */
function capMessage<M extends ConversationMessage | null | undefined>(
  message: M,
  maxBytes: number,
  preserveMeta: boolean
): M {
  if (!message || message.role !== "tool" || !Array.isArray(message.content)) return message
  let changed = false
  const content = (message.content as unknown[]).map((item) => {
    const part = item as Part | null | undefined
    if (part?.type !== "tool-result") return item
    const name = typeof part.toolName === "string" && part.toolName ? part.toolName : "tool"
    const header = (isError: boolean) => (preserveMeta ? formatToolHeader(name, isError) : "")
    const output = capOutput(part.output, maxBytes, header)
    if (output === part.output) return item
    changed = true
    return { ...part, output }
  })
  return changed ? { ...message, content } : message
}

/**
 * Cap every tool-result body in the conversation. No-op when
 * `maxToolResultTokens` is unset / non-positive. Non-tool messages are untouched.
 */
export function capToolResults<M extends ConversationMessage | null | undefined>(
  conversation: readonly M[],
  {
    maxToolResultTokens,
    preserveToolCallMetadata = true,
  }: { maxToolResultTokens?: unknown; preserveToolCallMetadata?: boolean } = {}
): readonly M[] {
  const maxBytes = resultByteLimit(maxToolResultTokens)
  if (maxBytes === null) return conversation
  return conversation.map((m) => capMessage(m, maxBytes, preserveToolCallMetadata))
}
