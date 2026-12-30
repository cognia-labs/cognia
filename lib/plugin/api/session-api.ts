/**
 * Plugin Session API Implementation
 *
 * Provides session management capabilities to plugins.
 */

import { bindPersonalMessageEgressSource } from "@/lib/execution/personal-marks"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import { useChatStore } from "@/stores/chat/chat-store"
import { useSessionStore } from "@/stores/chat/session-store"
import { db, messageRepository } from "./message-repository"

/**
 * Coerce a possibly-Date / possibly-number value into a millisecond
 * timestamp suitable for arithmetic comparison. Returns `null` when the
 * value is something else (e.g., a string title) so the caller can fall
 * back to lexical sort.
 */
function toComparableTime(value: unknown): number | null {
  if (value instanceof Date) return value.getTime()
  if (typeof value === "number") return value
  return null
}
import type {
  PluginSessionAPI,
  SessionFilter,
  MessageQueryOptions,
  SendMessageOptions,
} from "@cognia/plugin-contract/types/plugin/plugin"
import type {
  PluginMessageAttachment,
  Session,
  UIMessage,
} from "@cognia/plugin-contract/types/plugin/_compat"
import { createPluginSystemLogger } from "../core/logger"
import { nanoid } from "nanoid"
import { automatedTurnMetadata } from "@cognia/agent-config-types/automated-turn"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import { filterExposedSessions, isSessionExposed } from "@/lib/chat/session-exposure"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { startSeededSession } from "./session-seed"

/**
 * Create the Session API for a plugin
 */
export function createSessionAPI(pluginId: string): PluginSessionAPI {
  // Store unsubscribe functions for cleanup
  const subscriptions = new Map<string, () => void>()
  const logger = createPluginSystemLogger(pluginId)

  /**
   * The session store mirrors the chat store's active pointer, but ONLY after
   * its `load()` has run — and nothing in the app ever called it. That left
   * `getCurrentSession()` / `getCurrentSessionId()` answering `null` for every
   * plugin, forever, which is why plugins that needed the active session
   * reached into `@/stores/chat/chat-store` themselves.
   *
   * So: read the id from the chat store, which is the pointer everything else
   * in the app treats as authoritative, and kick the session store's load once
   * so the row lookup below has something to find (and so the mirror's
   * subscription is live for anything else reading it). `load()` guards on its
   * own `loaded` flag, so repeated construction is free.
   */
  void useSessionStore.getState().load?.()

  const activeId = (): string | null => useChatStore.getState().activeSessionId

  const api: PluginSessionAPI = {
    getCurrentSession: () => {
      const id = activeId()
      if (!id) return null
      return useSessionStore.getState().sessions.find((s) => s.id === id) || null
    },

    getCurrentSessionId: activeId,

    getSession: async (id: string) => {
      const store = useSessionStore.getState()
      const exposed = filterExposedSessions(store.sessions, "plugin-enumeration")
      return exposed.find((s) => s.id === id) || null
    },

    createSession: async (options = {}) => {
      const { createSession } = await import("@/lib/db/sessions")
      const row = await createSession({
        title: options.title,
        characterId: options.characterId,
        teamId: options.teamId,
        projectId: options.projectId,
        programmaticCreator: `plugin:${pluginId}`,
      })
      const session: Session = { ...row, mode: options.mode ?? "chat", branches: [] }
      useSessionStore.setState((state) => ({ sessions: [session, ...state.sessions] }))
      logger.info(`Created session: ${session.id}`)
      return session
    },

    startSeededSession: (input) => startSeededSession(input, pluginId),

    updateSession: async (id: string, updates) => {
      const store = useSessionStore.getState()
      try {
        // Awaited, so a rejected Dexie write reaches the plugin instead of being
        // swallowed behind a resolved promise. A plugin that shows a "saved"
        // toast has nothing else to key it on.
        await store.updateSession(id, updates)
      } catch (error) {
        // Logged before it leaves, like every other write on this API. The
        // store used to `console.warn` its own failure; now that the rejection
        // is the plugin's answer, this is the only host-side record of it, and
        // without it a plugin that forgets to catch produces an unattributable
        // unhandled rejection.
        logger.error(`Failed to update session ${id}:`, error)
        throw error
      }
      logger.info(`Updated session: ${id}`)
    },

    switchSession: async (id: string) => {
      const scope = captureDatabaseScope()
      const session = await getDb().sessions.get(id)
      scope.assertActive()
      if (!session || !isSessionExposed(session, "plugin-enumeration")) {
        throw new DOMException("Session is no longer available", "NotFoundError")
      }
      useSessionStore.getState().setActiveSession(id)
      logger.info(`Switched to session: ${id}`)
    },

    deleteSession: async (id: string) => {
      try {
        await useSessionStore.getState().deleteSession(id)
      } catch (error) {
        logger.error(`Failed to delete session ${id}:`, error)
        throw error
      }
      logger.info(`Deleted session: ${id}`)
    },

    listSessions: async (filter?: SessionFilter) => {
      const store = useSessionStore.getState()
      let sessions = filterExposedSessions(store.sessions, "plugin-enumeration")

      if (filter) {
        // Apply filters
        if (filter.projectId) {
          sessions = sessions.filter((s) => s.projectId === filter.projectId)
        }
        if (filter.mode) {
          sessions = sessions.filter((s) => s.mode === filter.mode)
        }
        if (filter.createdAfter) {
          sessions = sessions.filter((s) => new Date(s.createdAt) > filter.createdAfter!)
        }
        if (filter.createdBefore) {
          sessions = sessions.filter((s) => new Date(s.createdAt) < filter.createdBefore!)
        }

        // Sort
        if (filter.sortBy) {
          const sortKey = filter.sortBy
          sessions.sort((a, b) => {
            const aVal = a[sortKey] as unknown
            const bVal = b[sortKey] as unknown
            const aTime = toComparableTime(aVal)
            const bTime = toComparableTime(bVal)
            if (aTime !== null && bTime !== null) {
              return filter.sortOrder === "desc" ? bTime - aTime : aTime - bTime
            }
            if (typeof aVal === "string" && typeof bVal === "string") {
              return filter.sortOrder === "desc"
                ? bVal.localeCompare(aVal)
                : aVal.localeCompare(bVal)
            }
            return 0
          })
        }

        // Pagination
        if (filter.offset) {
          sessions = sessions.slice(filter.offset)
        }
        if (filter.limit) {
          sessions = sessions.slice(0, filter.limit)
        }
      }

      return sessions
    },

    getMessages: async (sessionId: string, options?: MessageQueryOptions) => {
      try {
        return await messageRepository.getBySessionId(sessionId, options)
      } catch (error) {
        logger.error("Failed to get messages:", error)
        throw error
      }
    },

    addMessage: async (sessionId: string, content: string, options?: SendMessageOptions) => {
      const newMessage: UIMessage = {
        id: nanoid(),
        role: options?.role || "user",
        content,
        createdAt: new Date(),
        metadata: {
          // Apart from the Host's own keys, which steer how a message is shown,
          // synced and sent to a model.
          ...(options?.metadata ? { pluginData: { [pluginId]: options.metadata } } : {}),
          // A plugin wrote it, not the person (ADR-0239).
          ...automatedTurnMetadata("plugin"),
        },
        attachments: options?.attachments?.map(
          ({ type, name, content, url, mimeType, size }): PluginMessageAttachment => ({
            id: nanoid(),
            type,
            name,
            ...(content !== undefined ? { content } : {}),
            ...(url !== undefined ? { url } : {}),
            ...(mimeType !== undefined ? { mimeType } : {}),
            ...(size !== undefined ? { size } : {}),
          })
        ),
      }

      try {
        bindPersonalMessageEgressSource(newMessage.id, pluginExecutionContext(pluginId))
        await messageRepository.create(sessionId, newMessage)
        logger.info(`Added message to session: ${sessionId}`)
        return newMessage
      } catch (error) {
        logger.error("Failed to add message:", error)
        throw error
      }
    },

    updateMessage: async (sessionId: string, messageId: string, updates: Partial<UIMessage>) => {
      try {
        const existing = await db.messages?.get?.(messageId)
        if (existing && existing.sessionId !== sessionId) {
          throw new Error(`Message "${messageId}" does not belong to session "${sessionId}"`)
        }
        bindPersonalMessageEgressSource(messageId, pluginExecutionContext(pluginId))
        await messageRepository.update(messageId, updates)
        logger.info(`Updated message: ${messageId}`)
      } catch (error) {
        logger.error("Failed to update message:", error)
        throw error
      }
    },

    deleteMessage: async (sessionId: string, messageId: string) => {
      try {
        const existing = await db.messages?.get?.(messageId)
        if (existing && existing.sessionId !== sessionId) {
          throw new Error(`Message "${messageId}" does not belong to session "${sessionId}"`)
        }
        await messageRepository.delete(messageId)

        logger.info(`Deleted message: ${messageId}`)
      } catch (error) {
        logger.error("Failed to delete message:", error)
        throw error
      }
    },

    onSessionChange: (handler: (session: Session | null) => void) => {
      const unsubscribe = useSessionStore.subscribe((state) => {
        const session = state.activeSessionId
          ? state.sessions.find((s) => s.id === state.activeSessionId) || null
          : null
        handler(session)
      })

      const subId = nanoid()
      subscriptions.set(subId, unsubscribe)

      return () => {
        unsubscribe()
        subscriptions.delete(subId)
      }
    },

    onMessagesChange: (sessionId: string, handler: (messages: UIMessage[]) => void) => {
      let active = true
      const table = db.messages

      const emitMessages = async () => {
        if (!active) return

        try {
          const messages = await messageRepository.getBySessionId(sessionId)
          handler(messages)
        } catch (error) {
          logger.error("Error checking messages:", error)
        }
      }

      const handleCreate = (_primaryKey: string, obj: { sessionId?: string }) => {
        if (!active) return
        if (obj.sessionId === sessionId) {
          void emitMessages()
        }
      }

      const handleUpdate = (_mods: unknown, _primaryKey: string, obj: { sessionId?: string }) => {
        if (!active) return
        if (obj?.sessionId === sessionId) {
          void emitMessages()
        }
      }

      const handleDelete = (_primaryKey: string, obj: { sessionId?: string }) => {
        if (!active) return
        if (obj?.sessionId === sessionId) {
          void emitMessages()
        }
      }

      void emitMessages()
      table.hook("creating", handleCreate)
      table.hook("updating", handleUpdate)
      table.hook("deleting", handleDelete)

      return () => {
        active = false
        table.hook("creating").unsubscribe(handleCreate)
        table.hook("updating").unsubscribe(handleUpdate)
        table.hook("deleting").unsubscribe(handleDelete)
      }
    },

    getSessionStats: async (sessionId: string) => {
      try {
        const messages = await messageRepository.getBySessionId(sessionId)
        const store = useSessionStore.getState()
        const session = store.sessions.find((s) => s.id === sessionId)

        const userMessages = messages.filter((m) => m.role === "user")
        const assistantMessages = messages.filter((m) => m.role === "assistant")

        let totalTokens = 0
        let totalResponseTime = 0
        let responseCount = 0

        for (let i = 0; i < messages.length; i += 1) {
          const msg = messages[i]
          if (msg.role !== "assistant") continue
          if (msg.tokens) {
            totalTokens += msg.tokens.total || 0
          }
          const meta = msg.metadata as
            { durationMs?: unknown; latencyMs?: unknown; responseTimeMs?: unknown } | undefined
          const recorded =
            typeof meta?.responseTimeMs === "number"
              ? meta.responseTimeMs
              : typeof meta?.latencyMs === "number"
                ? meta.latencyMs
                : typeof meta?.durationMs === "number"
                  ? meta.durationMs
                  : null
          if (recorded !== null && recorded >= 0) {
            totalResponseTime += recorded
            responseCount += 1
          } else {
            // Fall back to elapsed ms from the immediately preceding user turn.
            const prev = messages[i - 1]
            const prevTime = prev?.role === "user" ? toComparableTime(prev.createdAt) : null
            const currTime = toComparableTime(msg.createdAt)
            if (prevTime !== null && currTime !== null) {
              const delta = currTime - prevTime
              if (delta >= 0 && delta <= 3_600_000) {
                totalResponseTime += delta
                responseCount += 1
              }
            }
          }
        }

        const attachmentCount = messages.reduce((count, msg) => {
          return count + (msg.attachments?.length || 0)
        }, 0)

        return {
          messageCount: messages.length,
          userMessageCount: userMessages.length,
          assistantMessageCount: assistantMessages.length,
          totalTokens,
          averageResponseTime: responseCount > 0 ? totalResponseTime / responseCount : 0,
          branchCount: session?.branches?.length || 0,
          attachmentCount,
        }
      } catch (error) {
        logger.error("Failed to get session stats:", error)
        return {
          messageCount: 0,
          userMessageCount: 0,
          assistantMessageCount: 0,
          totalTokens: 0,
          averageResponseTime: 0,
          branchCount: 0,
          attachmentCount: 0,
        }
      }
    },
  }

  return createGuardedAPI(
    pluginId,
    api,
    {
      getCurrentSession: "session:read",
      getCurrentSessionId: "session:read",
      getSession: "session:read",
      listSessions: "session:read",
      getMessages: "session:read",
      onSessionChange: "session:read",
      onMessagesChange: "session:read",
      getSessionStats: "session:read",
      createSession: "session:write",
      startSeededSession: "session:write",
      updateSession: "session:write",
      switchSession: "session:write",
      deleteSession: "session:delete",
      addMessage: "session:write",
      updateMessage: "session:write",
      deleteMessage: "session:delete",
    },
    {
      // Synchronous by contract, and read by React through `useSyncExternalStore`
      // in at least one first-party plugin. Without this, raising `session:read`
      // to the "confirm" tier swaps them for the async consent path: the snapshot
      // getter starts handing React a fresh Promise per call (infinite render
      // loop) and the subscribe call returns a Promise where an unsubscribe
      // function is expected. Exempt methods still REQUIRE the granted
      // permission; they only skip the per-call prompt.
      consentExempt: [
        "getCurrentSession",
        "getCurrentSessionId",
        "onSessionChange",
        "onMessagesChange",
      ],
    }
  )
}
