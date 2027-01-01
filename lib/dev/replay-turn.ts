/**
 * Plays one scripted assistant turn through the path a real one takes: engine
 * frames into the per-session event queue, the SDK adapter, the frame
 * coalescer, the message table and the turn's completion. The script is fixed,
 * so what lands can be compared with what was sent, byte for byte.
 *
 * Dev/E2E only, reached through `expose-test-globals.tsx`.
 */

import type { UIMessage } from "ai"
import type { ClaudeEvent } from "@cognia/agent-config-types"

import { toolCallPart } from "./chat-perf-fixtures"

/** Characters a streamed token carries on average. */
const CHARS_PER_TOKEN = 4
/** How long a call runs, and how long a request waits for its answer, in tokens. */
const TOOL_TOKENS = 20
const ANSWER_TOKENS = 100

export interface ReplayStep {
  /** When it arrives, in tokens since the turn began. */
  at: number
  /** An engine frame, or the person's answer to the request on screen. */
  frame: ClaudeEvent | { type: "answer"; requestId: string }
}

export interface ReplayScript {
  steps: ReplayStep[]
  /** The text every assistant message of the turn must end up with, in order. */
  replies: Array<{ id: string; text: string }>
}

export interface ReplayScriptInput {
  sessionId: string
  /** Ids derive from it: a turn's messages are `${turnId}-0`, `${turnId}-1`, … */
  turnId: string
  /** The whole reply. With tool calls it is cut, at blank lines, around them. */
  text: string
  toolCalls?: number
  toolOutputLines?: number
}

/** `text` in `count` pieces cut at blank lines. With fewer blocks some are empty, never the last. */
function sectionsOf(text: string, count: number): string[] {
  const blocks = text.split("\n\n")
  return Array.from({ length: count }, (_, piece) =>
    blocks
      .slice(
        Math.floor((piece * blocks.length) / count),
        Math.floor(((piece + 1) * blocks.length) / count)
      )
      .join("\n\n")
  )
}

/** The deltas `text` streams in. A delta never splits a character. */
function tokensOf(text: string): string[] {
  const characters = Array.from(text)
  const tokens: string[] = []
  for (let at = 0; at < characters.length; at += CHARS_PER_TOKEN) {
    tokens.push(characters.slice(at, at + CHARS_PER_TOKEN).join(""))
  }
  return tokens
}

export function scriptTurn({
  sessionId,
  turnId,
  text,
  toolCalls = 0,
  toolOutputLines = 200,
}: ReplayScriptInput): ReplayScript {
  const steps: ReplayStep[] = []
  let at = 0
  let sequence = 0
  const push = (frame: Record<string, unknown>) =>
    steps.push({ at, frame: { sessionId, ...frame } as unknown as ReplayStep["frame"] })
  const engine = (event: Record<string, unknown>) =>
    push({
      type: "event",
      event: {
        session_id: turnId,
        uuid: `${turnId}-frame-${sequence++}`,
        parent_tool_use_id: null,
        ...event,
      },
    })
  const stream = (event: Record<string, unknown>) => engine({ type: "stream_event", event })

  const sections = sectionsOf(text, toolCalls + 1)
  const replies = sections.map((section, index) => ({ id: `${turnId}-${index}`, text: section }))

  replies.forEach(({ id, text: section }, index) => {
    const content: Array<Record<string, unknown>> = []
    const block = (
      start: Record<string, unknown>,
      deltas: Array<Record<string, unknown>>,
      whole: Record<string, unknown>
    ) => {
      const position = { index: content.length }
      stream({ type: "content_block_start", ...position, content_block: start })
      for (const delta of deltas) {
        at += 1
        stream({ type: "content_block_delta", ...position, delta })
      }
      stream({ type: "content_block_stop", ...position })
      content.push(whole)
    }
    stream({ type: "message_start", message: { id, role: "assistant" } })
    if (section) {
      block(
        { type: "text", text: "" },
        tokensOf(section).map((token) => ({ type: "text_delta", text: token })),
        { type: "text", text: section }
      )
    }

    // The last message answers; every one before it calls a tool.
    const part = index < replies.length - 1 ? toolCallPart(index, toolOutputLines) : null
    const toolUseId = `${turnId}-tool-${index}`
    const name = part ? String(part.type).slice("tool-".length) : ""
    if (part) {
      const call = { type: "tool_use", id: toolUseId, name }
      block(
        { ...call, input: {} },
        tokensOf(JSON.stringify(part.input)).map((token) => ({
          type: "input_json_delta",
          partial_json: token,
        })),
        { ...call, input: part.input }
      )
    }
    engine({ type: "assistant", message: { id, role: "assistant", content } })
    if (!part) return

    // A call that changes something asks first.
    if (name === "Edit" || (name === "Bash" && part.state === "output-error")) {
      const requestId = `${turnId}-ask-${index}`
      push({
        type: "permission_request",
        requestId,
        toolUseID: toolUseId,
        toolName: name,
        input: part.input,
      })
      at += ANSWER_TOKENS
      push({ type: "answer", requestId })
    }
    at += TOOL_TOKENS
    engine({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: toolUseId,
            content: part.output ?? part.errorText,
            ...(part.state === "output-error" ? { is_error: true } : {}),
          },
        ],
      },
    })
  })

  const result = {
    type: "result",
    subtype: "success",
    is_error: false,
    stop_reason: "end_turn",
    result: replies.at(-1)?.text ?? "",
  }
  engine(result)
  push({ type: "session_ended", result })
  return { steps, replies }
}

export interface ReplayResult {
  /** Engine frames played. */
  events: number
  /** Animation frames the turn spanned. */
  frames: number
  /** Times the newest message changed in the store: what the stream committed. */
  storeCommits: number
  /** The most of them in one animation frame, while the reply was streaming. */
  maxStoreCommitsPerFrame: number
  durationMs: number
  /** What was sent, and what the store holds under the same ids. */
  replies: ReplayScript["replies"]
  landed: ReplayScript["replies"]
}

const textOf = (message: UIMessage | undefined) =>
  (message?.parts ?? []).map((part) => (part.type === "text" ? part.text : "")).join("")

/** Play `script` into the open conversation `sessionId` at `tokensPerSecond`. */
export async function playTurn(
  sessionId: string,
  script: ReplayScript,
  tokensPerSecond: number
): Promise<ReplayResult> {
  const [
    { useChatStore },
    { enqueueAgentChatEvent },
    { createAgentChatCoalescing },
    { createTranscriptRuntimeFence },
    { makeUserMessage },
    { persistMessages },
    { acquireChatLease, releaseChatLease },
  ] = await Promise.all([
    import("@/stores/chat"),
    import("@/hooks/chat/agent-chat-event-queue"),
    import("@/hooks/chat/agent-chat-coalescing"),
    import("@/lib/chat/transcript/revision-events"),
    import("@/lib/chat/sdk-message-adapter"),
    import("@/lib/db/messages"),
    import("@/lib/execution/chat-lease"),
  ])
  const messagesNow = () => useChatStore.getState().sessions[sessionId]?.messages ?? []
  // A turn on an unloaded conversation would stream into an empty transcript.
  if (messagesNow().length === 0) throw new Error(`Session ${sessionId} has no loaded messages`)

  const question: UIMessage = {
    ...makeUserMessage("Carry on with the work", `question-${script.replies[0]?.id}`),
    metadata: { createdAt: Date.now() },
  }
  useChatStore.getState().appendSessionMessage(sessionId, question)
  await persistMessages(sessionId, messagesNow())
  // Without it the turn is a phantom run (`phantom-run-reconciler.ts`), which the
  // app settles seconds in, while the reply is still streaming.
  await acquireChatLease({ sessionId, label: "Replayed turn" })
  useChatStore.getState().setSessionStatus(sessionId, "streaming", { turnMessageId: question.id })

  const registry = createAgentChatCoalescing(250)
  const mirror = new Map<string, UIMessage[]>()
  const fence = createTranscriptRuntimeFence((id) => {
    registry.release(id)
    mirror.delete(id)
  })
  const context: Parameters<typeof enqueueAgentChatEvent>[0] = {
    activeRef: { current: sessionId },
    messagesMirrorRef: { current: mirror },
    allowListRef: { current: [] },
    asideContextDispatchRef: { current: new Map() },
    pendingBranchTagRef: { current: new Map() },
    pendingBranchOwnerRef: { current: new Map() },
    sendRef: { current: null },
    continueFromLeaseRef: { current: null },
    eventQueuesRef: { current: new Map() },
    getExecutionHandle: () => undefined,
    registry,
    transcriptFenceRef: { current: fence },
    silenceWatchdogRef: { current: null },
  }

  let frames = 0
  let storeCommits = 0
  let commitsThisFrame = 0
  let maxStoreCommitsPerFrame = 0
  let streaming = true
  let held = messagesNow().at(-1)
  const unsubscribe = useChatStore.subscribe(() => {
    const newest = messagesNow().at(-1)
    if (newest === held) return
    held = newest
    storeCommits += 1
    commitsThisFrame += 1
    if (streaming) maxStoreCommitsPerFrame = Math.max(maxStoreCommitsPerFrame, commitsThisFrame)
  })
  const countFrame = () => {
    frames += 1
    commitsThisFrame = 0
    frame = requestAnimationFrame(countFrame)
  }
  let frame = requestAnimationFrame(countFrame)

  const started = performance.now()
  let events = 0
  let drained: Promise<void> = Promise.resolve()
  try {
    for (const { at, frame: step } of script.steps) {
      const due = started + (at / tokensPerSecond) * 1000
      const early = due - performance.now()
      if (early > 0) await new Promise((resolve) => setTimeout(resolve, early))
      if (step.type === "answer") {
        // The request is on screen once the queue has drawn it.
        await drained
        useChatStore.getState().clearApproval(step.requestId, sessionId)
        continue
      }
      if (step.type === "event" && step.event.type === "result") {
        await drained
        // Completion commits the last partial at once, outside the frame clock.
        streaming = false
      }
      events += 1
      drained = enqueueAgentChatEvent(context, step)
    }
    await drained
  } finally {
    cancelAnimationFrame(frame)
    unsubscribe()
    fence.dispose()
    registry.clear()
    releaseChatLease(sessionId)
  }

  const byId = new Map(messagesNow().map((message) => [message.id, message]))
  return {
    events,
    frames,
    storeCommits,
    maxStoreCommitsPerFrame,
    durationMs: Math.round(performance.now() - started),
    replies: script.replies,
    landed: script.replies.map(({ id }) => ({ id, text: textOf(byId.get(id)) })),
  }
}
