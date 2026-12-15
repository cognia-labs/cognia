/**
 * Rebuild the cells a finished live turn left on screen from what the session
 * transcript kept of it: the provider messages an assistant row's
 * `meta.runtimeHistory` carries (tool calls, their results, the images a tool
 * returned), the UI message `parts` an imported row carries, and the attachment
 * parts of a user row. {@link transcriptToCells} decides which stored messages
 * belong to which turn; this module turns them into cells the way the reducer
 * does for a live turn: text sealed at each tool boundary, tool cards settled
 * and collapsed, task tools folded into the one session todo list, a plan
 * presented through `ExitPlanMode` shown as a plan card. Pure.
 */
import type { CanonicalContentPart } from "@cognia/agent-config-types/agent-execution"

import { classifyRef, extractFileRefs } from "../../agent/attachments/classify"
import type { TranscriptEntry } from "../../agent/transcript"
import { validateContentPart } from "../render/content-part-policy"
import { isExitPlanTool, planBodyFromExitInput } from "../runtime/plan"
import type { Cell, NoticeCell, ToolCell } from "../state/types"
import { compactTodoCalls, foldTodoCalls, isTodoTool, isTodoWriteTool } from "./tools"

/** Translator for the `cliUiReplay` namespace. */
export type ReplayTranslate = (key: string, params?: Record<string, string | number>) => string

export interface TranscriptReplayOptions {
  /** `createCliTranslator(locale, "cliUiReplay")`: the markers replay adds are localized. */
  t: ReplayTranslate
  /** Whether tool cards start collapsed, as `render.collapseToolsByDefault` makes a live turn's. */
  collapseTools: boolean
}

/** Why a reply shows only its text. */
export type MissingStepsReason = "elsewhere" | "compacted" | "notSaved"

type SourceReference = Extract<CanonicalContentPart, { type: "sources" }>["sources"][number]
type Rec = Record<string, unknown>

function isRecord(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

// The AI SDK rail's deferred-tool proxies (`AI_SDK_CALL_DEFERRED_TOOL_NAME` and
// `AI_SDK_TOOL_SEARCH_NAME` in sidecar/src/tools/adapters/ai-sdk-tool-search.ts).
// The live stream shows the tool a proxy call ran, so the replay does too.
const DEFERRED_PROXIES = new Set(["call_deferred_tool", "ToolSearch"])

function unwrapProxy(name: string, input: unknown): { name: string; input: Rec } {
  const record = isRecord(input) ? input : {}
  const target = str(record.tool_name)?.trim()
  if (DEFERRED_PROXIES.has(name) && target) {
    return { name: target, input: isRecord(record.arguments) ? record.arguments : {} }
  }
  return { name, input: record }
}

/**
 * Most non-Anthropic providers cannot carry an image inside a tool result, so
 * the AI SDK rail moves each one into a user message right after the tool
 * message and leaves this line where it was (`projectToolResultImages` in
 * sidecar/src/runtimes/ai-sdk/messages.ts). The live card showed the image;
 * the replay puts it back.
 */
const IMAGE_PLACEHOLDER = /^\[image returned by [^\n\]]* — shown in the next message\]$/

const DATA_URI = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s

/** The bytes (base64) or the address of a stored file payload. */
function filePayload(data: unknown): { base64: string } | { url: string } | undefined {
  if (isRecord(data)) {
    if (data.type === "data") return filePayload(data.data)
    if (data.type === "url") return typeof data.url === "string" ? { url: data.url } : undefined
    return undefined
  }
  if (typeof data !== "string") return undefined
  const uri = DATA_URI.exec(data)
  if (uri) return { base64: uri[2]! }
  if (/^(?:https?|file):/i.test(data)) return { url: data }
  return { base64: data }
}

function isImageType(mediaType: string | undefined): mediaType is string {
  return mediaType === "image" || (mediaType?.startsWith("image/") ?? false)
}

/** An image as the live tool card held it (the MCP content block shape). */
function imageBlock(part: Rec): Rec | undefined {
  const mediaType = str(part.mediaType)
  const payload = filePayload(part.type === "image" ? part.image : part.data)
  if (!payload || !(part.type === "image" || isImageType(mediaType))) return undefined
  if ("url" in payload) return { type: "text", text: payload.url }
  return { type: "image", data: payload.base64, mimeType: mediaType ?? "image/png" }
}

/** One item of a provider `content` tool output, in the shape the live card showed. */
function contentBlock(item: unknown): unknown {
  if (!isRecord(item)) return item
  switch (item.type) {
    case "text":
      return { type: "text", text: item.text }
    case "file":
    case "media":
    case "image-data":
    case "file-data": {
      const image = imageBlock({ ...item, type: "file" })
      if (image) return image
      const payload = filePayload(item.data)
      return payload && "url" in payload ? { type: "text", text: payload.url } : item
    }
    case "image-url":
    case "file-url":
      return typeof item.url === "string" ? { type: "text", text: item.url } : item
    default:
      return item
  }
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * A provider tool output (`ToolResultOutput`) as the live tool card showed it:
 * the sidecar hands the renderer text as it is, any other value as JSON, and
 * rich results as their content blocks.
 */
export function toolOutputResult(
  output: unknown,
  toolName: string,
  t: ReplayTranslate
): { result: unknown; isError: boolean } {
  if (!isRecord(output)) return { result: output, isError: false }
  switch (output.type) {
    case "text":
      return { result: output.value, isError: false }
    case "json":
      return { result: json(output.value), isError: false }
    case "error-text":
      return { result: output.value, isError: true }
    case "error-json":
      return { result: json(output.value), isError: true }
    case "execution-denied":
      return { result: str(output.reason) ?? t("tool.denied", { tool: toolName }), isError: true }
    case "content":
      return {
        result: Array.isArray(output.value) ? output.value.map(contentBlock) : output.value,
        isError: false,
      }
    default:
      return { result: output, isError: false }
  }
}

/** How many of the moved images a tool result points to. */
function placeholderCount(result: unknown): number {
  if (typeof result === "string") {
    return result.split("\n").filter((line) => IMAGE_PLACEHOLDER.test(line)).length
  }
  if (!Array.isArray(result)) return 0
  return result.filter(
    (block) =>
      isRecord(block) && block.type === "text" && IMAGE_PLACEHOLDER.test(str(block.text) ?? "")
  ).length
}

/** `result` with its image placeholders replaced by `images`. */
function withImages(result: unknown, images: Rec[]): unknown {
  if (Array.isArray(result)) {
    const queue = [...images]
    const blocks = result.map((block) =>
      isRecord(block) &&
      block.type === "text" &&
      IMAGE_PLACEHOLDER.test(str(block.text) ?? "") &&
      queue.length > 0
        ? queue.shift()!
        : block
    )
    return [...blocks, ...queue]
  }
  const text =
    typeof result === "string"
      ? result
          .split("\n")
          .filter((line) => !IMAGE_PLACEHOLDER.test(line))
          .join("\n")
      : ""
  return [...(text.trim() ? [{ type: "text", text }] : []), ...images]
}

/**
 * Accumulates the replayed cells in transcript order. Each row's cells get ids
 * derived from the row's index (`r<row>`, then `r<row>.<n>`), so a replay is
 * deterministic and never collides with the reducer's live ids (`c<seq>`).
 */
export class ReplayCells {
  readonly cells: Cell[] = []
  private row = 0
  private readonly serials = new Map<number, number>()
  /** Assistant text since the last boundary; sealed into a cell by the next step. */
  private text: string | null = null
  private sources: SourceReference[] = []
  /** Open tool cards of the current turn, by call id. */
  private readonly open = new Map<string, number>()
  /** Cards the current tool message answered, in order, for images moved after it. */
  private answered: number[] = []
  /** Calls that render as something other than a card (a captured plan). */
  private readonly hidden = new Set<string>()
  /** The session's task-tool calls, as the live todo cell keeps them. */
  private todoCalls: ToolCell[] = []
  private readonly openTodos = new Map<string, number>()
  private todoAt = -1

  constructor(private readonly options: TranscriptReplayOptions) {}

  /** Give the next cells ids derived from stored row `row`. */
  beginRow(row: number): void {
    this.row = row
  }

  private nextId(): string {
    const n = this.serials.get(this.row) ?? 0
    this.serials.set(this.row, n + 1)
    return n === 0 ? `r${this.row}` : `r${this.row}.${n}`
  }

  private push(make: (id: string) => Cell): number {
    this.cells.push(make(this.nextId()))
    return this.cells.length - 1
  }

  /** Commit pending text, as the live reducer does at every tool boundary. */
  private seal(): void {
    if (this.text) {
      const raw = this.text
      this.push((id) => ({ id, kind: "assistant", raw }))
    }
    this.text = null
  }

  private flushSources(): void {
    if (this.sources.length === 0) return
    const validated = validateContentPart({ type: "sources", sources: this.sources })
    this.sources = []
    if (!validated.ok) return
    this.push((id) => ({ id, kind: "content-part", partId: id, part: validated.part }))
  }

  /** Close what the current text and sources run, before a different step. */
  private boundary(): void {
    this.seal()
    this.flushSources()
  }

  user(entry: TranscriptEntry, turn: number): void {
    this.push((id) => ({ id, kind: "user", text: entry.content, turn }))
    this.attachments(entry)
  }

  notice(message: string, extra: Pick<NoticeCell, "compactMessage" | "tone"> = {}): void {
    this.boundary()
    this.push((id) => ({ id, kind: "notice", message, ...extra }))
  }

  /** Say plainly that this reply's steps are not in the transcript. */
  missingSteps(reason: MissingStepsReason, runtime = ""): void {
    const { t } = this.options
    this.notice(t(`steps.${reason}`, { runtime }), {
      compactMessage: t(`steps.${reason}Short`),
    })
  }

  private describeFile(part: Rec): string {
    const { t } = this.options
    const name = str(part.filename) ?? str(part.name) ?? t("attachment.unnamed")
    const mediaType = str(part.mediaType)
    const extracted = typeof part.text === "string" && part.text.length > 0
    if (isImageType(mediaType))
      return t(extracted ? "attachment.imageText" : "attachment.image", { name })
    if (mediaType === "application/pdf") {
      return t(extracted ? "attachment.pdfText" : "attachment.pdf", { name })
    }
    if (extracted) return t("attachment.inlined", { name })
    return t("attachment.file", { name, mediaType: mediaType ?? "application/octet-stream" })
  }

  /**
   * What a user row attached. The live turn announced it in a notice; the row's
   * file parts keep each source's name, type and extracted text. A row that
   * names files but kept no parts predates them (or failed to read them).
   */
  private attachments(entry: TranscriptEntry): void {
    const { t } = this.options
    // The CLI's own attachment parts carry `filename`, `text` and
    // `extractedContent` beyond the AI SDK `FileUIPart` fields.
    const files = ((entry.parts ?? []) as unknown[]).filter(
      (part): part is Rec => isRecord(part) && part.type === "file"
    )
    if (files.length > 0) {
      const list = files.map((part) => this.describeFile(part)).join(t("listSeparator"))
      this.notice(t("attachments", { list }))
      return
    }
    if (extractFileRefs(entry.content).some((ref) => classifyRef(ref) !== "unknown")) {
      this.notice(t("attachmentsNotSaved"))
    }
  }

  private addText(text: unknown): void {
    if (typeof text !== "string" || text.length === 0) return
    if (this.sources.length > 0) this.flushSources()
    this.text = (this.text ?? "") + text
  }

  private thinking(text: unknown): void {
    if (typeof text !== "string" || text.trim().length === 0) return
    this.boundary()
    this.push((id) => ({ id, kind: "thinking", text, collapsed: true }))
  }

  private source(source: SourceReference): void {
    this.seal()
    this.sources.push(source)
  }

  private outputFile(part: Rec): void {
    this.notice(this.options.t("outputFiles", { list: this.describeFile(part) }))
  }

  private toolCall(callId: string, rawName: string, rawInput: unknown): void {
    const { name, input } = unwrapProxy(rawName, rawInput)
    if (isExitPlanTool(name)) {
      const raw = planBodyFromExitInput(input)?.trim()
      if (raw) {
        this.boundary()
        this.push((id) => ({ id, kind: "plan", raw }))
        this.hidden.add(callId)
        return
      }
    }
    this.boundary()
    if (isTodoTool(name)) {
      this.openTodos.set(callId, this.todoCalls.length)
      this.todoCalls.push({
        id: callId,
        kind: "tool",
        callKey: callId,
        toolName: name,
        input,
        status: "running",
        collapsed: true,
      })
      if (this.todoAt < 0) {
        this.todoAt = this.push((id) => ({ id, kind: "todo", todos: [], toolCalls: [] }))
      }
      return
    }
    this.open.set(
      callId,
      this.push((id) => ({
        id,
        kind: "tool",
        callKey: callId,
        toolName: name,
        input,
        status: "running",
        collapsed: this.options.collapseTools,
      }))
    )
  }

  /** Settle a call; returns the index of its card when it has one. */
  private toolResult(callId: string, result: unknown, isError: boolean): number | undefined {
    if (this.hidden.has(callId)) return undefined
    const status = isError ? "error" : "done"
    const todo = this.openTodos.get(callId)
    if (todo !== undefined) {
      this.openTodos.delete(callId)
      const call: ToolCell = {
        ...this.todoCalls[todo]!,
        status,
        result,
        ...(isError ? { isError: true } : {}),
      }
      this.todoCalls[todo] = call
      // A failed task mutation keeps a visible error record, as live.
      if (isError) {
        this.boundary()
        this.push((id) => ({ ...call, id }))
      }
      return undefined
    }
    const at = this.open.get(callId)
    if (at === undefined) return undefined
    this.open.delete(callId)
    const card = this.cells[at] as ToolCell
    this.cells[at] = { ...card, status, result, ...(isError ? { isError: true } : {}) }
    return at
  }

  private toolNameOf(callId: string, fallback: string): string {
    const at = this.open.get(callId)
    if (at !== undefined) return (this.cells[at] as ToolCell).toolName
    const todo = this.openTodos.get(callId)
    return todo !== undefined ? this.todoCalls[todo]!.toolName : fallback
  }

  private providerResult(part: Rec): number | undefined {
    const callId = str(part.toolCallId)
    if (!callId) return undefined
    const { result, isError } = toolOutputResult(
      part.output,
      this.toolNameOf(callId, str(part.toolName) ?? ""),
      this.options.t
    )
    return this.toolResult(callId, result, isError)
  }

  /** Give the cards the last tool message answered back the images moved after it. */
  private movedImages(content: unknown[]): void {
    const images = content.flatMap((part) => {
      const image = isRecord(part) ? imageBlock(part) : undefined
      return image ? [image] : []
    })
    if (images.length === 0 || this.answered.length === 0) return
    const queue = [...images]
    const shares = this.answered.map((at) =>
      queue.splice(0, placeholderCount((this.cells[at] as ToolCell).result))
    )
    shares[shares.length - 1]!.push(...queue)
    this.answered.forEach((at, index) => {
      const share = shares[index]!
      if (share.length === 0) return
      const card = this.cells[at] as ToolCell
      this.cells[at] = { ...card, result: withImages(card.result, share) }
    })
  }

  /** Replay one turn's provider messages (AI SDK `ModelMessage`s). */
  modelMessages(messages: readonly unknown[]): void {
    let previous: unknown
    for (const message of messages) {
      if (!isRecord(message)) continue
      const { role, content } = message
      if (role === "assistant") {
        if (typeof content === "string") this.addText(content)
        else if (Array.isArray(content)) {
          for (const part of content) {
            if (!isRecord(part)) continue
            if (part.type === "text") this.addText(part.text)
            else if (part.type === "reasoning") this.thinking(part.text)
            else if (part.type === "tool-call" && typeof part.toolCallId === "string") {
              this.toolCall(part.toolCallId, str(part.toolName) ?? "", part.input)
            } else if (part.type === "tool-result") this.providerResult(part)
            else if (part.type === "file") this.outputFile(part)
          }
        }
      } else if (role === "tool" && Array.isArray(content)) {
        this.answered = []
        for (const part of content) {
          if (!isRecord(part) || part.type !== "tool-result") continue
          const at = this.providerResult(part)
          if (at !== undefined) this.answered.push(at)
        }
      } else if (role === "user" && previous === "tool" && Array.isArray(content)) {
        this.movedImages(content)
      }
      previous = role
    }
  }

  private uiTool(part: Rec, name: string, index: number): void {
    const callId = str(part.toolCallId) ?? `${name}:${index}`
    this.toolCall(callId, name, part.input)
    if (part.state === "output-available") this.toolResult(callId, part.output, false)
    else if (part.state === "output-error") this.toolResult(callId, str(part.errorText) ?? "", true)
    else if (part.state === "output-denied") {
      this.toolResult(callId, this.options.t("tool.denied", { tool: name }), true)
    }
  }

  /**
   * Replay a row's UI message parts (an imported desktop message). Returns
   * whether they produced anything: when they did, they ARE the reply, and the
   * row's text (a serialization of these same parts) is not shown again.
   */
  uiParts(parts: readonly unknown[]): boolean {
    const start = this.cells.length
    const unshown = new Set<string>()
    parts.forEach((part, index) => {
      if (!isRecord(part) || typeof part.type !== "string") return
      const type = part.type
      if (type === "text") this.addText(part.text)
      else if (type === "markdown") this.addText(str(part.md) ?? part.text)
      else if (type === "code") {
        const code = str(part.code) ?? str(part.text)
        if (code) this.addText(`\`\`\`${str(part.language) ?? ""}\n${code}\n\`\`\``)
      } else if (type === "reasoning") this.thinking(part.text)
      else if (type === "dynamic-tool") this.uiTool(part, str(part.toolName) ?? "tool", index)
      else if (type.startsWith("tool-")) this.uiTool(part, type.slice("tool-".length), index)
      else if (type === "source-url") {
        const url = str(part.url)
        this.source({
          id: str(part.sourceId) ?? url ?? `source-${index}`,
          ...(str(part.title) ? { title: str(part.title) } : {}),
          ...(url ? { url } : {}),
        })
      } else if (type === "source-document") {
        const title = str(part.title) ?? str(part.filename)
        this.source({
          id: str(part.sourceId) ?? `source-${index}`,
          ...(title ? { title } : {}),
          ...(str(part.mediaType) ? { origin: str(part.mediaType) } : {}),
        })
      } else if (type === "file") this.outputFile(part)
      else if (type !== "step-start") unshown.add(type)
    })
    if (unshown.size > 0) {
      const { t } = this.options
      this.notice(t("partsNotShown", { types: [...unshown].join(t("listSeparator")) }))
    }
    return this.cells.length > start || this.text !== null || this.sources.length > 0
  }

  /**
   * The reply text the row stored: its final answer. When it is the text the
   * steps already end with, nothing more shows. A completed turn's answer
   * stands in for a different trailing text (a middleware rewrote it); an
   * interrupted turn's is the partial text after its last saved step.
   */
  reply(content: string, interrupted: boolean): void {
    const answer = content.trim()
    if (answer && this.text?.trim() !== answer) {
      if (this.text !== null && !interrupted) this.text = content
      else {
        this.boundary()
        this.text = content
      }
    }
    this.boundary()
  }

  /**
   * Close a turn as the live reducer does: no card keeps running (a reply only
   * stores finished steps, so an open one never finished), and the session's
   * task calls settle and compact into the one todo cell.
   */
  endTurn(outcome: "done" | "cancelled"): void {
    this.boundary()
    const unfinished = this.options.t("tool.unfinished")
    for (const at of this.open.values()) {
      this.cells[at] = { ...(this.cells[at] as ToolCell), status: "cancelled", result: unfinished }
    }
    this.open.clear()
    this.hidden.clear()
    this.answered = []
    this.openTodos.clear()
    if (this.todoAt < 0) return
    this.todoCalls = compactTodoCalls(
      this.todoCalls.map((call) =>
        call.status === "running"
          ? { ...call, status: isTodoWriteTool(call.toolName) ? "done" : outcome }
          : call
      )
    )
    const cell = this.cells[this.todoAt]!
    if (cell.kind === "todo") {
      this.cells[this.todoAt] = {
        ...cell,
        todos: foldTodoCalls(this.todoCalls),
        toolCalls: this.todoCalls,
      }
    }
  }
}
