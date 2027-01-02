/**
 * Plugin Agent SDK — persistent multi-turn sessions (Package D).
 *
 * Wraps a durable `ChatSession` so a plugin can hold a conversation across
 * turns. Each `send` runs through `executeAgent` in persistent-session mode
 * (no create/delete; the SDK session id is persisted for resume) and adds the
 * user + assistant turn to Dexie so `history()` survives reload. On the text
 * channel (no sidecar) prior turns are replayed into the model so the
 * conversation still has memory — degraded but functional.
 *
 * The session row holds the budget and what was spent of it, so every handle on
 * the session, resumed ones included, counts against the same limit.
 *
 * Permission-agnostic: gating (session:read / session:write) lives in
 * `context.ts`. Heavy deps are lazy-imported.
 */

import type { UIMessage } from "ai"
import type { ChatSession } from "@cognia/agent-config-types"
import { automatedTurnMetadata } from "@cognia/agent-config-types/automated-turn"
import { createMutex, type Mutex } from "@cognia/primitives"
import { createPluginBudget } from "./budget"
import { getDb } from "@/lib/db/schema"
import { preparePluginHistory } from "@/lib/execution/personal-visibility"
import { bindPersonalEgressOptions } from "@/lib/execution/personal-egress"
import { personalOperationSources } from "@/lib/execution/personal-operation"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import type {
  PluginAgentSession,
  PluginCreateSessionOptions,
  PluginSessionMessage,
  PluginSessionSendOptions,
  PluginSessionSendResult,
} from "@cognia/plugin-contract/types/plugin/plugin-agent-session"

function newMessageId(): string {
  return `pm_${crypto.randomUUID()}`
}

/** Flatten a UIMessage's text parts into a single string. */
function uiMessageText(message: UIMessage): string {
  const parts = (message.parts ?? []) as Array<{ type?: string; text?: string }>
  return parts
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("")
}

function toSessionMessage(message: UIMessage): PluginSessionMessage {
  const role = message.role === "assistant" || message.role === "system" ? message.role : "user"
  return { role, content: uiMessageText(message) }
}

/** A turn the model has answered and the database does not hold yet. */
interface UnsavedTurn {
  messages: UIMessage[]
  tokens: number
}

interface SessionTurns {
  unsaved: UnsavedTurn[]
  saving: Mutex
  lastMessageAt: number
}

/** By database and session id: one entry for all handles on a session. */
const sessionTurns = new Map<string, SessionTurns>()

const sessionKey = (id: string): string => `${getDb().name}:${id}`

function turnsOf(key: string): SessionTurns {
  let turns = sessionTurns.get(key)
  if (!turns) {
    turns = { unsaved: [], saving: createMutex(), lastMessageAt: 0 }
    sessionTurns.set(key, turns)
  }
  return turns
}

function sessionGone(id: string): DOMException {
  return new DOMException(`Agent session "${id}" no longer exists`, "NotFoundError")
}

async function readSession(id: string): Promise<ChatSession> {
  const row = await getDb().sessions.get(id)
  if (!row) throw sessionGone(id)
  return row
}

/** Write what is left unsaved, oldest first. What was written is not written again. */
async function saveTurns(key: string, id: string): Promise<void> {
  const turns = sessionTurns.get(key)
  if (!turns?.unsaved.length) return
  await turns.saving.runExclusive(async () => {
    const { commitMessageDelta, stampSessionLastMessage } = await import("@/lib/db/messages")
    for (let turn = turns.unsaved[0]; turn; turn = turns.unsaved[0]) {
      const db = getDb()
      const { tokens, messages } = turn
      // Spending first: forgetting it would let the next turn run over the limit.
      const found = await db.sessions
        .where("id")
        .equals(id)
        .modify((row) => {
          if (row.agentBudget && tokens) row.agentBudget.usedTokens += tokens
        })
      if (!found) {
        turns.unsaved.length = 0
        throw sessionGone(id)
      }
      turn.tokens = 0
      await commitMessageDelta(id, { upserts: messages, requireSession: true })
      turns.unsaved.shift()
      const last = messages.at(-1)!
      await stampSessionLastMessage(id, {
        parts: last.parts,
        createdAt: (last.metadata as { createdAt: number }).createdAt,
      })
    }
  })
}

function buildSession(
  id: string,
  base: { characterId?: string; cwd?: string },
  pluginId?: string
): PluginAgentSession {
  const key = sessionKey(id)
  const send = async (
    prompt: string,
    options: PluginSessionSendOptions = {}
  ): Promise<PluginSessionSendResult> => {
    const host = pluginId ? pluginExecutionContext(pluginId) : undefined
    const { authorityParentRunId } = await import("@/lib/execution/acting-authority")
    const parentRunId = await authorityParentRunId(host)
    if (host && !host.executionRunId && personalOperationSources(host)?.length) {
      const { assertPersonalEgress } = await import("@/lib/execution/personal-egress")
      await assertPersonalEgress(host)
    }
    if (typeof prompt !== "string" || !prompt) {
      throw new Error("session.send requires a non-empty prompt")
    }
    // A turn that could not be saved is part of the context and of the spending:
    // the next one runs only once it is stored.
    await saveTurns(key, id)
    const { agentBudget } = await readSession(id)
    if (agentBudget) createPluginBudget(agentBudget).assertWithin()
    // ADR-0090: unified authority (surface "plugin") behind the flag.
    const [{ executeAgentTurnFromRenderer }, messagesDb] = await Promise.all([
      import("@/lib/ai/agent/execution/agent-execution-service"),
      import("@/lib/db/messages"),
    ])

    const existing = await messagesDb.listMessages(id)
    // Prior turns for the text-channel fallback (ignored on the sidecar, where
    // native resume carries the conversation).
    const projection = await preparePluginHistory(
      id,
      existing.map((message) => ({ ...message, sessionId: id }))
    )
    const priorMessages = projection.messages
      .map((message) => ({
        ...toSessionMessage(message),
        ...(message.metadata ? { metadata: message.metadata as Record<string, unknown> } : {}),
      }))
      .filter((m): m is { role: "user" | "assistant"; content: string } => m.role !== "system")

    const bindCompletion = <T extends object>(config: T): T =>
      host && (host.executionRunId || host.personalEgressBlocked || personalOperationSources(host))
        ? bindPersonalEgressOptions(config, host)
        : config
    const result = await executeAgentTurnFromRenderer(
      prompt,
      bindCompletion({
        sessionId: id,
        ...(parentRunId ? { parentRunId } : {}),
        toolsEnabled: options.toolsEnabled ?? true,
        ...(base.characterId ? { characterId: base.characterId } : {}),
        ...(base.cwd ? { cwd: base.cwd } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.appendSystem ? { appendSystem: options.appendSystem } : {}),
        ...(options.allowedTools ? { allowedTools: options.allowedTools } : {}),
        ...(options.outputFormat ? { outputFormat: options.outputFormat } : {}),
        ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
        ...(priorMessages.length > 0 ? { priorMessages } : {}),
      }),
      { surface: "plugin" }
    )

    // Added to what is stored, never written over it: another send, or the person,
    // may have written to this conversation while the model answered.
    const turns = turnsOf(key)
    const askedAt = Math.max(Date.now(), turns.lastMessageAt + 1)
    turns.lastMessageAt = askedAt + 1
    turns.unsaved.push({
      tokens: result.usage?.totalTokens ?? 0,
      messages: [
        {
          id: newMessageId(),
          role: "user",
          parts: [{ type: "text", text: prompt }],
          // The plugin's prompt, not the person's (ADR-0239).
          metadata: { ...automatedTurnMetadata("plugin"), createdAt: askedAt },
        },
        {
          id: newMessageId(),
          role: "assistant",
          parts: [{ type: "text", text: result.text }],
          metadata: { ...result.messageMetadata, createdAt: askedAt + 1 },
        },
      ],
    })
    // The model has answered and was paid for: a failed save must not look like a
    // turn to run again.
    const historyError = await saveTurns(key, id).then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    )

    return {
      text: result.text,
      channel: result.channel,
      toolsAvailable: result.toolsAvailable,
      ...(result.object !== undefined ? { object: result.object } : {}),
      ...(result.parseError ? { parseError: result.parseError } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
      ...(result.runtime ? { runtime: result.runtime } : {}),
      ...(result.routeKind ? { routeKind: result.routeKind } : {}),
      ...(result.degradedReason ? { degradedReason: result.degradedReason } : {}),
      ...(historyError !== undefined ? { historyError } : {}),
    }
  }

  const history = async (): Promise<PluginSessionMessage[]> => {
    await saveTurns(key, id)
    const messagesDb = await import("@/lib/db/messages")
    const rows = await messagesDb.listMessages(id)
    const projection = await preparePluginHistory(
      id,
      rows.map((message) => ({ ...message, sessionId: id }))
    )
    return projection.messages.map(toSessionMessage)
  }

  return { id, send, history, end: () => endPluginAgentSession(id) }
}

/** Delete a plugin agent session by id. One that is already gone is no error. */
export async function endPluginAgentSession(sessionId: string): Promise<void> {
  const key = sessionKey(sessionId)
  const sessionsDb = await import("@/lib/db/sessions")
  await sessionsDb.deleteSession(sessionId)
  sessionTurns.delete(key)
}

/** Create a new durable plugin agent session. */
export async function createPluginAgentSession(
  options: PluginCreateSessionOptions = {},
  pluginId?: string
): Promise<PluginAgentSession> {
  const sessionsDb = await import("@/lib/db/sessions")
  const session = await sessionsDb.createSession({
    title: options.title ?? "Plugin Agent Session",
    programmaticCreator: "plugin-agent-sdk",
    ...(options.characterId ? { characterId: options.characterId } : {}),
    ...(options.cwd ? { workingDir: options.cwd } : {}),
    ...(options.maxTokens || options.maxBudgetUsd
      ? {
          agentBudget: {
            ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}),
            ...(options.maxBudgetUsd ? { maxBudgetUsd: options.maxBudgetUsd } : {}),
            usedTokens: 0,
          },
        }
      : {}),
  })
  return buildSession(
    session.id,
    {
      ...(options.characterId ? { characterId: options.characterId } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
    },
    pluginId
  )
}

/** Resume an existing plugin agent session by id. */
export async function resumePluginAgentSession(
  sessionId: string,
  pluginId?: string
): Promise<PluginAgentSession> {
  const sessionsDb = await import("@/lib/db/sessions")
  const row = await sessionsDb.getSession(sessionId)
  if (!row) {
    throw new Error(`resumeSession: session "${sessionId}" not found`)
  }
  return buildSession(
    row.id,
    {
      ...(row.characterId ? { characterId: row.characterId } : {}),
      ...(row.workingDir ? { cwd: row.workingDir } : {}),
    },
    pluginId
  )
}
