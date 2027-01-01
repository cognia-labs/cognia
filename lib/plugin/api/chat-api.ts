/**
 * Plugin Chat API — middleware registration, plus the composer write surface.
 *
 * Lets a plugin register an around-style middleware via `ctx.chat.use(...)`.
 * Each middleware can inspect/transform the outgoing chat request, short-
 * circuit it, and post-process the response. Safety net (timeout, error
 * isolation, 3-strike circuit breaker) is enforced by the runner in
 * `lib/plugin/messaging/chat-middleware/runner.ts`.
 *
 * Auto-cleanup on plugin disable is wired through
 * `clearChatMiddlewaresForPlugin(pluginId)` from the registry module.
 *
 * ADR-0026 §4 §A.
 */

import { bindPersonalMessageEgressSource } from "@/lib/execution/personal-marks"
import {
  markPluginSynchronousRenderer,
  pluginExecutionContext,
} from "@/lib/plugin/core/invocation-identity"
import { nanoid } from "nanoid"
import { createPluginSystemLogger } from "../core/logger"
import {
  registerChatMiddleware,
  unregisterChatMiddleware,
  type ChatMiddlewareRegistration as _Reg,
} from "@cognia/plugin-contract/lib/claude/chat-middleware/registry"
// The composer's window-event seam, not the composer: `lib/chat/composer-append`
// is outside the component so this context can dispatch it synchronously and
// read whether a mounted composer took the text, without pulling the composer
// (and everything it renders) into every graph that builds a plugin context.
import { dispatchComposerAppend } from "@/lib/chat/composer-append"
import { useChatStore } from "@/stores/chat"
import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"
import type { PluginSelectionRef } from "@cognia/plugin-contract/types/artifact/artifact"
import { registerLinkMatcher } from "./link-matchers"
import type { PluginChatAPI } from "@cognia/plugin-contract/lib/plugin/api/chat-api"
export type {
  PluginChatAPI,
  PluginChatSelectionInput,
  PluginComposerIntentOptions,
} from "@cognia/plugin-contract/lib/plugin/api/chat-api"

const ownedByPlugin = new Map<string, Set<string>>()

export function createChatAPI(
  pluginId: string,
  hasPermission: (permission: string) => boolean = () => false
): PluginChatAPI {
  const logger = createPluginSystemLogger(pluginId)
  const requirePermission = (permission: string) => {
    if (!hasPermission(permission)) {
      throw new Error(`Permission denied: ${permission} is required`)
    }
  }
  return {
    registerLinkMatcher(def) {
      requirePermission("extension:ui")
      return registerLinkMatcher(pluginId, {
        ...def,
        component: markPluginSynchronousRenderer(
          pluginId,
          def.component,
          `link matcher "${def.id}"`
        ),
      })
    },

    use(fn, options) {
      requirePermission("hooks:chat-intercept")
      const middlewareId = options?.id ?? `m_${nanoid(8)}`
      const owned = ownedByPlugin.get(pluginId) ?? new Set<string>()
      const fullId = `${pluginId}:${middlewareId}`
      if (owned.has(fullId)) {
        throw new Error(
          `[chat-api] plugin ${pluginId} already registered middleware "${middlewareId}"`
        )
      }
      const dispose = registerChatMiddleware({
        pluginId,
        middlewareId,
        fn,
        priority: options?.priority,
        timeoutMs: options?.timeoutMs,
      })
      owned.add(fullId)
      ownedByPlugin.set(pluginId, owned)
      logger.info(`[chat] registered middleware "${fullId}"`)
      return () => {
        if (!owned.has(fullId)) return
        dispose()
        owned.delete(fullId)
        if (owned.size === 0) ownedByPlugin.delete(pluginId)
        logger.info(`[chat] unregistered middleware "${fullId}"`)
      }
    },

    addContextSelection(selection) {
      requirePermission("session:write")
      const ref: PluginSelectionRef = {
        kind: "plugin",
        pluginId,
        title: selection.title,
        snapshot: selection.snapshot,
        comment: selection.comment ?? "",
        sourceLabel: selection.sourceLabel,
        ...(selection.ref ? { ref: selection.ref } : {}),
        ...(selection.citations?.length ? { citations: selection.citations } : {}),
      }
      useChatStore.getState().addContextSelection(ref)
      logger.info(`[chat] staged a ${selection.sourceLabel} selection`)
    },

    appendToComposer(text, options) {
      requirePermission("session:write")
      if (!text) return
      const sessionId = options?.sessionId ?? useChatStore.getState().activeSessionId ?? undefined
      if (dispatchComposerAppend({ text, ...(sessionId ? { sessionId } : {}) })) return
      // No composer for that conversation is mounted: the user switched away,
      // or it sits in a background pane. Keep the text for its draft, which the
      // composer takes when the conversation opens. Dropping it while the
      // plugin told the user "inserted" was the bug.
      if (!sessionId) {
        throw new Error("[chat-api] appendToComposer: no conversation is open to take the text")
      }
      useComposerIntentStore.getState().stage(sessionId, {
        candidateId: `plugin_${pluginId}_${nanoid(8)}`,
        prompt: text,
        mode: "append",
      })
      logger.info(`[chat] kept appended text for the draft of session ${sessionId}`)
    },

    stageIntent(prompt, options) {
      requirePermission("session:write")
      const sessionId = options?.sessionId ?? useChatStore.getState().activeSessionId
      if (!sessionId) {
        throw new Error("[chat-api] no session to stage an intent for")
      }
      const candidateId = `plugin_${pluginId}_${nanoid(8)}`
      useComposerIntentStore.getState().stage(sessionId, {
        candidateId,
        prompt,
        ...(options?.autoSend ? { autoSend: true } : {}),
      })
      logger.info(`[chat] staged an intent for session ${sessionId}`)
      return candidateId
    },

    appendMessagePart(part, options) {
      requirePermission("session:write")
      const state = useChatStore.getState()
      const sessionId = options?.sessionId ?? state.activeSessionId
      if (!sessionId) {
        logger.warn("[chat] appendMessagePart: no session to append to")
        return null
      }
      // The target has to EXIST. `appendMessageToSession` routes an unknown id
      // through `sliceForId`, which seeds an empty slice rather than failing —
      // so a typo would quietly create a phantom conversation holding the
      // plugin's message, and the plugin would get an id back as if it had
      // landed somewhere real.
      if (sessionId !== state.activeSessionId && !state.sessions[sessionId]) {
        logger.warn(`[chat] appendMessagePart: unknown session ${sessionId}`)
        return null
      }
      const id = `plugin-${pluginId}-${nanoid(8)}`
      bindPersonalMessageEgressSource(id, pluginExecutionContext(pluginId))
      // Addressed write. The previous call was `state.appendMessage(msg)`, which
      // ignores `sessionId` entirely and always writes to whichever session has
      // focus — so a plugin appending to a background session landed its message
      // in the one the user was reading. Switching the active session to make
      // the write land would be worse still: it moves the user's view as a side
      // effect of a plugin's write.
      state.appendMessageToSession(sessionId, {
        id,
        role: "system",
        parts: [part],
      } as never)
      logger.info(`[chat] appended a message part to session ${sessionId}`)
      return id
    },
  }
}

/** Plugin-disable hook — drop every middleware the plugin owns. */
export function clearChatMiddlewaresForPluginContext(pluginId: string): void {
  const owned = ownedByPlugin.get(pluginId)
  if (!owned) return
  for (const fullId of owned) {
    unregisterChatMiddleware(fullId)
  }
  ownedByPlugin.delete(pluginId)
}

/** Test-only. */
export function __resetChatApiForTesting(): void {
  ownedByPlugin.clear()
}
