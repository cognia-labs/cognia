/**
 * Continue an agent's own (native) session as a Cognia conversation.
 *
 * The External Agents dialog lists the sessions an agent keeps on its side —
 * Codex threads, Pi sessions, ACP `session/list` entries. Resuming one inside
 * the dialog used to change nothing the user could see: the session went live
 * on the agent, and no conversation pointed at it. This is the step that was
 * missing. It makes the session live, gives it a conversation, and binds the
 * two the same way a turn does, so the conversation's next message continues
 * the agent's context instead of opening a fresh session.
 *
 * The binding goes on the row as well, so a first message sent after a restart
 * still continues the session. Earlier turns stay in the agent; the conversation
 * starts with the agent's last reply at most.
 *
 * Nothing here moves the UI. The caller goes to the conversation through a
 * session link, which also switches to its workspace.
 */

import type { UIMessage } from "ai"
import type { ChatSession } from "@cognia/agent-config-types"
import type { ExternalSessionLink } from "@/stores/agent/agent-runtime-store"

/** One row of the agent's session list, as `listSessions` returns it. */
export interface NativeSessionEntry {
  sessionId: string
  title?: string
  cwd?: string
  additionalDirectories?: string[]
  /** Workspace a new conversation belongs to; the active one when absent. */
  projectId?: string
  /** What the agent last said, to open a new conversation with. */
  lastReply?: string
}

export interface OpenNativeSessionInChatDeps {
  /** True when the agent already holds this session open in this process. */
  isLive: (agentId: string, nativeSessionId: string) => boolean
  /**
   * Make the session live on the agent. The caller's own resume, so whatever
   * view drives it (the dialog's active session) follows along.
   */
  resume: (
    nativeSessionId: string,
    options?: { cwd: string; additionalDirectories?: string[] }
  ) => Promise<{ id: string }>
  /** Conversation that already continues this session, if any. */
  findChat: (agentId: string, nativeSessionId: string) => Promise<string | null>
  startChat: (seed: {
    title?: string
    workingDir?: string
    projectId?: string
  }) => Promise<{ id: string }>
  /** Write the agent's last reply as the first message of a new conversation. */
  addReply: (chatSessionId: string, text: string) => Promise<void>
  /**
   * Take back a conversation `startChat` made for this session alone. One
   * somebody already wrote in stays.
   */
  discardChat: (chatSessionId: string) => Promise<void>
  /** Pin the conversation's runtime lane to this agent. */
  setRuntime: (chatSessionId: string, agentId: string) => Promise<void> | void
  /** Point the conversation at the session, on the row and in this process. */
  setLink: (chatSessionId: string, link: ExternalSessionLink) => Promise<void> | void
  /** Stamp the manager's conversation marker on the live session. */
  bind: (agentId: string, nativeSessionId: string, chatSessionId: string) => boolean
}

export interface OpenNativeSessionInChatResult {
  chatSessionId: string
  /** The session id the agent answered with; a resume may mint a new one. */
  nativeSessionId: string
  /** An existing conversation was focused instead of creating one. */
  reused: boolean
}

export class NativeSessionBindError extends Error {
  constructor(readonly nativeSessionId: string) {
    super(`Native session "${nativeSessionId}" is not live on the agent after resume`)
    this.name = "NativeSessionBindError"
  }
}

export async function openNativeSessionInChat(
  agentId: string,
  entry: NativeSessionEntry,
  deps: OpenNativeSessionInChatDeps
): Promise<OpenNativeSessionInChatResult> {
  // Resume before any conversation exists: a resume the agent refuses must not
  // leave an empty conversation behind in the list.
  const nativeSessionId = deps.isLive(agentId, entry.sessionId)
    ? entry.sessionId
    : (
        await deps.resume(
          entry.sessionId,
          entry.cwd
            ? { cwd: entry.cwd, additionalDirectories: entry.additionalDirectories }
            : undefined
        )
      ).id

  if (!deps.isLive(agentId, nativeSessionId)) throw new NativeSessionBindError(nativeSessionId)

  const existing =
    (await deps.findChat(agentId, nativeSessionId)) ??
    (nativeSessionId !== entry.sessionId ? await deps.findChat(agentId, entry.sessionId) : null)
  const chatSessionId =
    existing ??
    (
      await deps.startChat({
        ...(entry.title?.trim() ? { title: entry.title.trim() } : {}),
        ...(entry.cwd ? { workingDir: entry.cwd } : {}),
        ...(entry.projectId ? { projectId: entry.projectId } : {}),
      })
    ).id

  try {
    // The marker first: it is the only step the agent can refuse, and a refusal
    // must leave a conversation that already existed on the lane it had.
    if (!deps.bind(agentId, nativeSessionId, chatSessionId)) {
      throw new NativeSessionBindError(nativeSessionId)
    }
    // Lane before link: the store refuses a link that does not match the lane
    // the conversation runs on, which for a brand-new one is the default.
    await deps.setRuntime(chatSessionId, agentId)
    await deps.setLink(chatSessionId, { agentId, sessionId: nativeSessionId })
    // Last: a conversation with a message in it is never taken back.
    const reply = existing ? undefined : entry.lastReply?.trim()
    if (reply) await deps.addReply(chatSessionId, reply)
  } catch (error) {
    // The failure the caller reports is the one above, not a failed cleanup.
    if (!existing) await deps.discardChat(chatSessionId).catch(() => undefined)
    throw error
  }
  return { chatSessionId, nativeSessionId, reused: existing !== null }
}

/**
 * Production wiring. `resume` stays the caller's, because the hook that owns
 * the dialog's active session has to see the resume happen.
 */
export async function createOpenNativeSessionInChatDeps(
  resume: OpenNativeSessionInChatDeps["resume"]
): Promise<OpenNativeSessionInChatDeps> {
  const [
    { getExternalAgentManager },
    { useAgentRuntimeStore },
    { startNewSession },
    { getSession, updateEngineSession },
    { getDb },
    { persistMessages },
    { chooseSessionRuntimeRef, sessionRuntimeRef },
    { externalPanelLink, withExternalConversation },
    { deleteSessionsRouted },
  ] = await Promise.all([
    import("@/lib/ai/agent/external/manager"),
    import("@/stores/agent/agent-runtime-store"),
    import("@/lib/chat/start-session"),
    import("@/lib/db/sessions"),
    import("@/lib/db/schema"),
    import("@/lib/db/messages"),
    import("@/lib/agent/session-runtime-choice"),
    import("@/lib/chat/engine-session"),
    import("@/lib/chat/session-archive-writes"),
  ])
  const manager = getExternalAgentManager()

  /**
   * Whether `chat` still runs on this native session. The manager's marker says
   * only that it once did: a conversation that moved to a fork of the thread, or
   * to another agent, stays named on the thread it left.
   */
  const continues = (chat: ChatSession, agentId: string, nativeSessionId: string): boolean => {
    const live = useAgentRuntimeStore.getState().sessionExternalLinks[chat.id]
    const link = live ?? externalPanelLink(chat.engineSession)
    if (link) {
      return !live?.host && link.agentId === agentId && link.sessionId === nativeSessionId
    }
    // The first turn stamps the marker before it writes either pointer.
    const lane = sessionRuntimeRef(chat)
    return !chat.engineSession && lane.kind === "external" && lane.agentId === agentId
  }

  /** Whether the row says so, whatever this process knows. */
  const storedOn = (chat: ChatSession, agentId: string, nativeSessionId: string): boolean => {
    const link = externalPanelLink(chat.engineSession)
    return link?.agentId === agentId && link.sessionId === nativeSessionId
  }

  return {
    isLive: (agentId, nativeSessionId) =>
      manager.liveSessions(agentId).some((session) => session.id === nativeSessionId),
    resume,
    findChat: async (agentId, nativeSessionId) => {
      const candidates: string[] = []
      const marker = manager.getSession(agentId, nativeSessionId)?.metadata?.cogniaSessionId
      if (typeof marker === "string") candidates.push(marker)
      for (const [chatId, link] of Object.entries(
        useAgentRuntimeStore.getState().sessionExternalLinks
      )) {
        if (!link.host && link.agentId === agentId && link.sessionId === nativeSessionId)
          candidates.push(chatId)
      }
      for (const chatId of candidates) {
        const chat = await getSession(chatId)
        if (chat && continues(chat, agentId, nativeSessionId)) return chatId
      }
      // After a restart only the rows still know the conversation.
      const stored = await getDb()
        .sessions.filter((chat) => storedOn(chat, agentId, nativeSessionId))
        .toArray()
      return stored.find((chat) => continues(chat, agentId, nativeSessionId))?.id ?? null
    },
    startChat: (seed) => startNewSession({ ...seed, activate: false }),
    addReply: (chatSessionId, text) =>
      persistMessages(chatSessionId, [
        { id: crypto.randomUUID(), role: "assistant", parts: [{ type: "text", text }] },
      ] satisfies UIMessage[]),
    discardChat: async (chatSessionId) => {
      const written = await getDb().messages.where("sessionId").equals(chatSessionId).count()
      if (written === 0) await deleteSessionsRouted([chatSessionId])
    },
    setRuntime: (chatSessionId, agentId) =>
      chooseSessionRuntimeRef(chatSessionId, { kind: "external", agentId }),
    setLink: async (chatSessionId, link) => {
      await updateEngineSession(chatSessionId, (current, row) =>
        storedOn(row, link.agentId, link.sessionId)
          ? current
          : withExternalConversation(
              current,
              { agentId: link.agentId, nativeId: link.sessionId },
              current?.retained ?? []
            )
      )
      useAgentRuntimeStore.getState().setSessionExternalLink(chatSessionId, link)
    },
    bind: (agentId, nativeSessionId, chatSessionId) =>
      manager.bindSessionToConversation(agentId, nativeSessionId, chatSessionId),
  }
}
