/**
 * Estimate how the *visible transcript* divides across injection sources, for
 * the context hover card's "context by source" panel. This is the estimate-path
 * companion to the SDK-authoritative `SdkBreakdown` (which reports the true
 * system-prompt / tools / memory occupancy): when the live SDK usage isn't
 * available we can still break the conversation itself down by what produced
 * each chunk.
 *
 * Token figures are char/4 estimates (the same rough heuristic the composer
 * uses when the SDK reports nothing) — directional, not billing-accurate. Pure.
 */

import type { UIMessage } from "ai"

export type ContextSourceId =
  | "userMessages"
  | "assistantMessages"
  | "mentionedFiles"
  | "toolOutputs"
  | "thinking"
  | "taskCoordination"

/** Tools that are team/task coordination rather than real work. */
const COORDINATION_TOOLS = new Set(["SendMessage", "TaskCreate", "TaskUpdate", "TeamCreate"])

export interface ContextSourceRow {
  id: ContextSourceId
  tokens: number
}

export interface ContextSourceBreakdown {
  rows: ContextSourceRow[]
  totalTokens: number
}

type AnyPart = {
  type?: string
  text?: string
  /** Set on `file` parts (attachments, images, PDFs). */
  url?: string
  mediaType?: string
  filename?: string
  data?: unknown
  /** Set on `dynamic-tool` parts, whose `type` does not carry the name. */
  toolName?: string
  input?: unknown
  /** A tool's result: a string, or any structured value it returned. */
  output?: unknown
  errorText?: string
}

/**
 * Match CJK / Kana / Hangul / fullwidth characters, which typically tokenize at
 * ~1.5 chars per token rather than the ~4 chars per token of ASCII/Latin prose.
 */
const CJK_RE = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff01-\uff60]/g

/**
 * Weighted character equivalent for `text` (in Latin-char units, where 4 units
 * ≈ 1 token). Pure ASCII returns `text.length` unchanged, while CJK characters
 * weigh `4 / 1.5` so Chinese/Japanese/Korean transcripts are not undercounted
 * by 2.5–3×.
 */
function weightedChars(text: string): number {
  if (!text) return 0
  let cjk = 0
  CJK_RE.lastIndex = 0
  while (CJK_RE.exec(text) !== null) cjk += 1
  if (cjk === 0) return text.length
  const other = text.length - cjk
  return other + Math.ceil((cjk * 4) / 1.5)
}

/** Rough token estimate from weighted Latin-equivalent character units (≈ 4 / token). */
function estTokens(chars: number): number {
  return Math.ceil(chars / 4)
}

function partsOf(message: UIMessage): AnyPart[] {
  return (message.parts ?? []) as unknown as AnyPart[]
}

/** The tool a part records: a static `tool-<name>` part or a `dynamic-tool` part. */
function toolNameOf(part: AnyPart): string | null {
  if (part.type === "dynamic-tool") return typeof part.toolName === "string" ? part.toolName : ""
  if (!part.type || !part.type.startsWith("tool-")) return null
  return part.type.slice("tool-".length)
}

/**
 * Characters one media block stands for: one image's ≈1,600 tokens. Providers
 * bill an image by its pixels, not by its base64, and counting the base64 put
 * a screenshot at hundreds of thousands of "tokens".
 */
const MEDIA_BLOCK_CHARS = 1_600 * 4

/**
 * A block a tool result hands the model as media rather than as text: an MCP
 * image, audio or blob resource block, or an AI SDK image or file part. A
 * base64 string anywhere else (a JSON field) does reach the model as text.
 */
function isMediaBlock(value: Record<string, unknown>): boolean {
  switch (value.type) {
    case "image":
      return typeof value.data === "string" || value.image != null
    case "audio":
      return typeof value.data === "string"
    case "file":
      return value.data != null
    case "resource": {
      const resource = value.resource as Record<string, unknown> | null | undefined
      return typeof resource?.blob === "string"
    }
    default:
      return false
  }
}

/**
 * Characters a value occupies as the model receives it: strings as-is, the
 * rest as JSON, each media block it holds at {@link MEDIA_BLOCK_CHARS}.
 */
function serializedChars(value: unknown): number {
  if (value == null) return 0
  if (typeof value === "string") return weightedChars(value)
  let mediaBlocks = 0
  try {
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (item && typeof item === "object" && isMediaBlock(item as Record<string, unknown>)) {
        mediaBlocks++
        return null
      }
      return item
    })
    return (json ? weightedChars(json) : 0) + mediaBlocks * MEDIA_BLOCK_CHARS
  } catch {
    return 0
  }
}

interface MessageCharTotals {
  role: UIMessage["role"]
  parts: UIMessage["parts"]
  userMessages: number
  assistantMessages: number
  mentionedFiles: number
  toolOutputs: number
  thinking: number
  taskCoordination: number
}

const messageCharTotalsCache = new WeakMap<UIMessage, MessageCharTotals>()

function totalsForMessage(message: UIMessage): MessageCharTotals {
  const cached = messageCharTotalsCache.get(message)
  if (cached && cached.parts === message.parts && cached.role === message.role) {
    return cached
  }

  let userMessages = 0
  let assistantMessages = 0
  let mentionedFiles = 0
  let toolOutputs = 0
  let thinking = 0
  let taskCoordination = 0

  for (const part of partsOf(message)) {
    if (part.type === "text" && typeof part.text === "string") {
      const chars = weightedChars(part.text)
      if (message.role === "user") {
        userMessages += chars
        // @-mentioned paths inflate context with file contents the SDK injects;
        // approximate their weight from the mention tokens in the message.
        for (const m of part.text.match(/@\S+/g) ?? []) mentionedFiles += weightedChars(m)
      } else if (message.role === "assistant") {
        // The model's own replies are resent every turn like any other history.
        assistantMessages += chars
      }
      continue
    }
    if (part.type === "file") {
      // Uploaded files / images / PDFs occupy window tokens even without a
      // text body. Text/code attachments count their text if inline; binary
      // images & documents count at the standard media-block weight.
      if (typeof part.text === "string" && part.text.length > 0) {
        mentionedFiles += weightedChars(part.text)
      } else if (
        typeof part.url === "string" &&
        part.url.startsWith("data:") &&
        part.mediaType?.startsWith("text/")
      ) {
        const comma = part.url.indexOf(",")
        mentionedFiles +=
          comma >= 0 ? Math.min(part.url.length - comma - 1, 64_000) : MEDIA_BLOCK_CHARS
      } else {
        mentionedFiles += MEDIA_BLOCK_CHARS
      }
      continue
    }
    if (part.type === "reasoning" && typeof part.text === "string") {
      thinking += weightedChars(part.text)
      continue
    }
    const tool = toolNameOf(part)
    if (!tool) continue
    const inputChars = serializedChars(part.input)
    const outputChars = serializedChars(part.output) + serializedChars(part.errorText)
    if (COORDINATION_TOOLS.has(tool)) {
      taskCoordination += inputChars + outputChars
    } else {
      toolOutputs += inputChars + outputChars
    }
  }

  const entry: MessageCharTotals = {
    role: message.role,
    parts: message.parts,
    userMessages,
    assistantMessages,
    mentionedFiles,
    toolOutputs,
    thinking,
    taskCoordination,
  }
  messageCharTotalsCache.set(message, entry)
  return entry
}

function isCompactBoundaryMessage(message: UIMessage): boolean {
  if (message.role !== "system") return false
  return partsOf(message).some((p) => p.type === "compact-boundary")
}

/**
 * Break the active (post-compaction) transcript into per-source token
 * estimates. `claude-md` / system-prompt is intentionally absent — it isn't
 * visible from the message log (the SDK breakdown covers it on the
 * authoritative path).
 *
 * Messages before the newest `compact-boundary` were compacted out of the
 * model's active window and are excluded so the estimate stays aligned with
 * the live occupancy after `/compact` or auto-compaction.
 *
 * Per-message character totals are cached in a `WeakMap<UIMessage, ...>` so
 * streaming frames avoid re-serializing historical tool inputs and outputs.
 */
export function buildContextSourceBreakdown(messages: UIMessage[]): ContextSourceBreakdown {
  let startIdx = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isCompactBoundaryMessage(messages[i])) {
      startIdx = i + 1
      break
    }
  }

  let userMessages = 0
  let assistantMessages = 0
  let mentionedFiles = 0
  let toolOutputs = 0
  let thinking = 0
  let taskCoordination = 0

  for (let i = startIdx; i < messages.length; i++) {
    const totals = totalsForMessage(messages[i])
    userMessages += totals.userMessages
    assistantMessages += totals.assistantMessages
    mentionedFiles += totals.mentionedFiles
    toolOutputs += totals.toolOutputs
    thinking += totals.thinking
    taskCoordination += totals.taskCoordination
  }

  const raw: Record<ContextSourceId, number> = {
    userMessages: estTokens(userMessages),
    assistantMessages: estTokens(assistantMessages),
    mentionedFiles: estTokens(mentionedFiles),
    toolOutputs: estTokens(toolOutputs),
    thinking: estTokens(thinking),
    taskCoordination: estTokens(taskCoordination),
  }

  const rows = (Object.keys(raw) as ContextSourceId[])
    .map((id) => ({ id, tokens: raw[id] }))
    .filter((r) => r.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)

  return { rows, totalTokens: rows.reduce((acc, r) => acc + r.tokens, 0) }
}
