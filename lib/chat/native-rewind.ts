/**
 * Lossless conversation rewind (ADR-0268 P2.5).
 *
 * An edit or a regenerate takes a thread back to before one user message. The
 * engine that ran the earlier turns still holds them in its own conversation,
 * tool calls and results included. Where that conversation can be cut right
 * after the last kept reply, the next turn continues it from there instead of
 * being handed the earlier turns as text:
 *
 * - Claude Code resumes the conversation that wrote the last kept reply as a
 *   fork, at that reply's last chain entry (`resumeSessionAt`).
 * - Codex forks the thread through the last kept turn (`thread/fork`).
 *
 * Two records make that safe. Every reply carries where its engine wrote it
 * (`metadata.engineEntry`), and the thread's pointer lists the conversations
 * that held exactly the thread's transcript at each of their replies
 * (`EngineSession.rewindable`: begun on an empty thread or as such a cut,
 * forgotten on any destructive edit). A rewind is native only when every reply
 * it keeps came from one of those. Otherwise, and on every engine that cannot
 * cut its own conversation, the kept turns are rebuilt from the saved messages
 * (Cognia's own loop) or handed over as text (`ConversationRewind`).
 */

import type { UIMessage } from "ai"
import type { EngineSession } from "@cognia/agent-config-types"

import { externalLink, rewindableConversations } from "@/lib/chat/engine-session"

/** Where an engine wrote one reply in its own conversation. */
export interface EngineEntry {
  /** The engine's conversation: a Claude Code session id, a Codex thread id. */
  sessionId: string
  /**
   * The last entry the reply's turn wrote there so far: a Claude Code chain
   * uuid (an assistant message or a tool result), a Codex turn id.
   */
  entryId: string
  /** The external agent that wrote it; absent for the sidecar's rails. */
  agentId?: string
}

/**
 * How a rewind gives the thread's engine the turns it keeps. Labelled on the
 * "Restore to here" dialog.
 *
 * - `native`: the engine cuts its own conversation after the last kept reply;
 *   nothing it knew about those turns is lost.
 * - `rebuild`: the engine is rebuilt from the saved messages, tool calls and
 *   results included (Cognia's own loop).
 * - `transcript`: the engine starts over with the kept turns as text, a
 *   transcript or a summary. Every engine without a native cut, and Claude
 *   Code or Codex when a kept reply did not come from a rewindable
 *   conversation (a text hand-over, another engine, a destructive edit).
 */
export type ConversationRewind = "native" | "rebuild" | "transcript"

/**
 * Where a Claude Agent SDK message sits in its conversation, when it is an
 * entry of the main chain. A subagent's entries live on its own side chain
 * (`parent_tool_use_id`) and a replayed prompt is an old entry: neither is
 * where the main conversation stands.
 */
export function mainChainEntryOf(message: unknown): EngineEntry | undefined {
  const chain = message as {
    uuid?: unknown
    session_id?: unknown
    parent_tool_use_id?: unknown
    isReplay?: unknown
  }
  if (
    typeof chain.uuid !== "string" ||
    !chain.uuid ||
    typeof chain.session_id !== "string" ||
    !chain.session_id ||
    chain.parent_tool_use_id ||
    chain.isReplay === true
  ) {
    return undefined
  }
  return { sessionId: chain.session_id, entryId: chain.uuid }
}

/** The reply's recorded entry, when its engine recorded one. */
export function engineEntryOf(message: Pick<UIMessage, "metadata">): EngineEntry | undefined {
  const entry = (message.metadata as { engineEntry?: unknown } | undefined)?.engineEntry
  if (!entry || typeof entry !== "object") return undefined
  const { sessionId, entryId, agentId } = entry as Record<string, unknown>
  if (typeof sessionId !== "string" || !sessionId || typeof entryId !== "string" || !entryId) {
    return undefined
  }
  return { sessionId, entryId, ...(typeof agentId === "string" && agentId ? { agentId } : {}) }
}

/**
 * Stamp `entry` on the turn's reply: the last assistant message after the last
 * user message. Each later entry of the same turn replaces it, so a finished
 * turn ends on its last one. No reply yet, nothing to stamp.
 */
export function withEngineEntry(messages: UIMessage[], entry: EngineEntry): UIMessage[] {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === "user") return messages
    if (message.role !== "assistant") continue
    const current = engineEntryOf(message)
    if (
      current?.sessionId === entry.sessionId &&
      current.entryId === entry.entryId &&
      current.agentId === entry.agentId
    ) {
      return messages
    }
    const next = messages.slice()
    next[index] = {
      ...message,
      metadata: { ...((message.metadata as Record<string, unknown>) ?? {}), engineEntry: entry },
    } as UIMessage
    return next
  }
  return messages
}

/**
 * Where a rewind that keeps `kept` (the visible transcript before the message
 * it rewinds to) can cut the engine's own conversation: the last kept reply's
 * entry, when every reply kept came from a rewindable conversation of this
 * engine (`agentId` for an external agent, absent for the sidecar). `null`
 * otherwise, including when nothing is kept: the turn then starts afresh.
 */
export function planNativeRewind(
  kept: readonly UIMessage[],
  rewindable: readonly string[],
  engine: { agentId?: string } = {}
): EngineEntry | null {
  if (rewindable.length === 0) return null
  const allowed = new Set(rewindable)
  let last: EngineEntry | null = null
  for (const message of kept) {
    if (message.role === "system") continue
    if (message.role !== "assistant") {
      // A user message after the last reply is one the engine never answered
      // there; cutting after that reply would drop it.
      last = null
      continue
    }
    const entry = engineEntryOf(message)
    if (!entry || entry.agentId !== engine.agentId || !allowed.has(entry.sessionId)) return null
    last = entry
  }
  return last
}

/**
 * How a rewind to before the message that follows `kept` would reach the
 * thread's engine. `undefined` while the thread has no engine conversation:
 * its next turn starts from the saved transcript whatever happens.
 * `nativeCut` says whether the thread's external agent can fork at a turn.
 */
export function conversationRewindOf(
  engineSession: EngineSession | undefined,
  kept: readonly UIMessage[],
  options: { nativeCut?: boolean } = {}
): ConversationRewind | undefined {
  const engine = engineSession?.engine
  if (!engine) return undefined
  if (engine === "ai-sdk") return "rebuild"
  const rewindable = rewindableConversations(engineSession)
  if (engine === "claude-agent-sdk") {
    return kept.length === 0 || planNativeRewind(kept, rewindable) ? "native" : "transcript"
  }
  const link = externalLink(engineSession)
  if (!link || options.nativeCut !== true) return "transcript"
  return kept.length === 0 || planNativeRewind(kept, rewindable, { agentId: link.agentId })
    ? "native"
    : "transcript"
}

/**
 * Turns whose new conversation will hold exactly the thread's transcript: a
 * start on an empty thread, or a rewind's cut. Armed while the send is
 * prepared, taken when the engine reports the conversation's id, keyed by
 * thread and turn so a later turn's id is never mistaken for it.
 */
const armedStarts = new Map<string, string>()

export function armRewindableStart(sessionId: string, turnId: string | undefined): void {
  if (!turnId) return
  armedStarts.set(sessionId, turnId)
  // One live turn per thread; bound a renderer that never hears back.
  while (armedStarts.size > 256) armedStarts.delete(armedStarts.keys().next().value!)
}

/** Whether `turnId` was armed for `sessionId`; consumes the arm either way it matches. */
export function takeRewindableStart(sessionId: string, turnId: string | undefined): boolean {
  const armed = armedStarts.get(sessionId)
  if (!armed || !turnId || armed !== turnId) return false
  armedStarts.delete(sessionId)
  return true
}

/** A send that is not such a start disarms an earlier, unreported one. */
export function disarmRewindableStart(sessionId: string): void {
  armedStarts.delete(sessionId)
}
