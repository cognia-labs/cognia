/**
 * Convert a stored JSONL transcript (see `cli/src/agent/transcript.ts`) into TUI
 * cells, for the session-resume flow. Pure: ids are index-derived so replay is
 * deterministic, and each user cell carries its position among the transcript's
 * user entries (`turn`), where a rewind or an edit cuts.
 *
 * A reply is rebuilt from what its row stored, not just its text: the provider
 * messages in `meta.runtimeHistory` (a full checkpoint, or the delta a later
 * row appends to the previous one) hold the turn's tool calls and results, and
 * an imported row's `parts` hold the same as UI parts. A row that kept only its
 * text says so instead of looking like a reply that used no tools.
 */
import type { TranscriptEntry } from "../../agent/transcript"
import { isRecord } from "../primitives"
import type { Cell } from "../state/types"
import {
  ReplayCells,
  type MissingStepsReason,
  type TranscriptReplayOptions,
} from "./transcript-replay"

export type { TranscriptReplayOptions } from "./transcript-replay"

/** A user or system row waiting for the reply that closes its turn. */
interface PendingRow {
  row: number
  entry: TranscriptEntry
  /** Set on user rows: their position among the transcript's user entries. */
  turn?: number
}

type Rec = Record<string, unknown>

/** The text a provider user message carries, its text parts joined as blocks. */
function userText(message: unknown): string | undefined {
  if (!isRecord(message) || message.role !== "user") return undefined
  const { content } = message
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return undefined
  return content
    .filter((part): part is Rec => isRecord(part) && part.type === "text")
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("\n\n")
}

/**
 * Whether `message` is the provider message a turn sent for `prompt`. The CLI
 * sends the prompt verbatim, possibly after context blocks (twin, contextual
 * skills) and before inlined attachment text, each a separate block.
 */
function isPromptMessage(message: unknown, prompt: string): boolean {
  const text = userText(message)
  if (text === undefined) return false
  if (text === prompt) return true
  if (!prompt) return false
  return (
    text.startsWith(`${prompt}\n\n`) ||
    text.endsWith(`\n\n${prompt}`) ||
    text.includes(`\n\n${prompt}\n\n`)
  )
}

function lastPrompt(messages: readonly unknown[], prompt: string, end: number): number {
  for (let i = end - 1; i >= 0; i--) if (isPromptMessage(messages[i], prompt)) return i
  return -1
}

/** Where a reply's steps come from, or why it has none to show. */
type ReplySource =
  | {
      kind: "messages"
      /** This reply's own messages: those after its turn's prompt. */
      messages: readonly unknown[]
      /** Earlier prompts' messages (turns that failed before saving a reply). */
      earlier: (readonly unknown[] | undefined)[]
    }
  | { kind: "parts"; parts: readonly unknown[] }
  | { kind: "missing"; reason: MissingStepsReason; runtime?: string }

/**
 * Split stored provider messages among the turns waiting for this reply, by
 * finding each turn's prompt, latest first. A delta holds only what the turn
 * (and any failed turn before it) appended, so when its prompt cannot be found
 * (a middleware rewrote it) everything after its leading prompt is the turn's.
 * A full checkpoint holds the whole conversation: without the prompt (a
 * compaction summarized it away) the turn's part of it is unknown.
 */
function locateTurns(
  messages: readonly unknown[],
  prompts: readonly string[],
  delta: boolean
): Extract<ReplySource, { kind: "messages" }> | undefined {
  const earlier = new Array<readonly unknown[] | undefined>(Math.max(0, prompts.length - 1))
  let own: readonly unknown[] | undefined
  let end = messages.length
  for (let j = prompts.length - 1; j >= 0; j--) {
    const at = lastPrompt(messages, prompts[j]!, end)
    if (at < 0) continue
    const segment = messages.slice(at + 1, end)
    if (j === prompts.length - 1) own = segment
    else earlier[j] = segment
    end = at
  }
  if (own) return { kind: "messages", messages: own, earlier }
  if (!delta) return undefined
  let start = 0
  while (start < messages.length && userText(messages[start]) !== undefined) start++
  return { kind: "messages", messages: messages.slice(start), earlier: earlier.fill(undefined) }
}

function replySource(entry: TranscriptEntry, prompts: readonly string[]): ReplySource {
  const history = isRecord(entry.meta?.runtimeHistory) ? entry.meta.runtimeHistory : undefined
  const delta = Array.isArray(history?.addedMessages) ? history.addedMessages : undefined
  const messages = delta ?? (Array.isArray(history?.messages) ? history.messages : undefined)
  if (messages) {
    return (
      locateTurns(messages, prompts, delta !== undefined) ?? {
        kind: "missing",
        reason: "compacted",
      }
    )
  }
  if (Array.isArray(entry.parts) && entry.parts.length > 0)
    return { kind: "parts", parts: entry.parts }
  // A native SDK keeps the conversation in its own session and the row only
  // references it.
  if (typeof history?.sdkSessionId === "string" && typeof history.runtime === "string") {
    return { kind: "missing", reason: "elsewhere", runtime: history.runtime }
  }
  return { kind: "missing", reason: "notSaved" }
}

function emitRow(out: ReplayCells, pending: PendingRow): void {
  out.beginRow(pending.row)
  if (pending.turn !== undefined) out.user(pending.entry, pending.turn)
  else out.notice(pending.entry.content)
}

/**
 * Emit the rows a reply closes, then the reply. A turn's steps follow its own
 * rows: a failed turn's (saved inside this reply's delta) just before the next
 * prompt, this reply's at the reply itself.
 */
function* replayReply(
  out: ReplayCells,
  options: TranscriptReplayOptions,
  row: number,
  entry: TranscriptEntry,
  pending: readonly PendingRow[]
): Generator<void> {
  const users = pending.filter((p) => p.turn !== undefined)
  const source = replySource(
    entry,
    users.map((p) => p.entry.content)
  )
  let seen = 0
  let emitted = 0
  for (const p of pending) {
    if (++emitted % 128 === 0) yield
    if (p.turn !== undefined) {
      const previous = seen > 0 ? users[seen - 1] : undefined
      const steps = source.kind === "messages" ? source.earlier[seen - 1] : undefined
      if (previous && steps) {
        out.beginRow(previous.row)
        out.modelMessages(steps)
        out.endTurn("cancelled")
      }
      seen += 1
    }
    emitRow(out, p)
  }
  out.beginRow(row)
  const interrupted = entry.meta?.interrupted === true
  let content = entry.content
  if (source.kind === "messages") out.modelMessages(source.messages)
  else if (source.kind === "parts") {
    if (out.uiParts(source.parts)) content = ""
  } else out.missingSteps(source.reason, source.runtime)
  out.reply(content, interrupted)
  if (interrupted) out.notice(options.t("interrupted"), { tone: "interrupted" })
  out.endTurn(interrupted ? "cancelled" : "done")
}

export function transcriptToCells(
  entries: Iterable<TranscriptEntry>,
  options: TranscriptReplayOptions
): Cell[] {
  const replay = replayTranscriptBatches([entries], options)
  let step = replay.next()
  while (!step.done) step = replay.next()
  return step.value
}

export function* replayTranscriptBatches(
  batches: Iterable<Iterable<TranscriptEntry>>,
  options: TranscriptReplayOptions,
  times?: number[]
): Generator<void, Cell[]> {
  const out = new ReplayCells(options)
  let pending: PendingRow[] = []
  let row = 0
  let users = 0
  // Accepts any iterable so resume can stream `iterStoredTranscript` straight
  // into cells without an intermediate entries array duplicating the history.
  // Each reply decodes only its own stored messages (a delta row's
  // `addedMessages`), so no snapshot is ever expanded; only the rows since the
  // last reply wait, for the reply that closes their turn.
  for (const entries of batches) {
    for (const entry of entries) {
      times?.push(entry.ts)
      const index = row++
      if (entry.role === "assistant") {
        yield* replayReply(out, options, index, entry, pending)
        pending = []
      } else if (entry.role === "user") pending.push({ row: index, entry, turn: users++ })
      else pending.push({ row: index, entry })
    }
    yield
  }
  for (let i = 0; i < pending.length; i++) {
    if (i > 0 && i % 128 === 0) yield
    emitRow(out, pending[i]!)
  }
  return out.cells
}
