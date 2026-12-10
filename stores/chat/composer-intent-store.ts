"use client"

import { create } from "zustand"
import { mergeComposerIntentPrompt } from "@/lib/chat/merge-composer-intent"
import { mergeContextRefs } from "@/lib/chat/mentions/merge-refs"
import type { ContextRef } from "@/lib/chat/mentions/types"

export interface PendingComposerIntent {
  candidateId: string
  /** `null` means focus the Composer without inserting a stock instruction. */
  prompt: string | null
  mode?: "append" | "replace"
  images?: Array<{ data: string; mimeType: string }>
  /** Source links travel with returned text, including deferred recovery. */
  citations?: readonly ContextRef[]
  /** Reject a delayed runtime edit if the conversation now points elsewhere. */
  externalSession?: { agentId: string; sessionId: string }
  /**
   * Send the staged text immediately instead of leaving it for the user to
   * edit. Used by the tray quick panel's "delegate" action — the whole point
   * of that surface is to hand off work without opening the app first.
   *
   * The selection toolbar never sets it: its prompts are starting points the
   * user is expected to adjust before sending.
   */
  autoSend?: boolean
  /** Keep failed handoffs recoverable without replacing follow-up typing. */
  waitForEmpty?: boolean
}

interface ComposerIntentState {
  pendingBySession: Record<string, PendingComposerIntent>
  queuedBySession: Record<string, PendingComposerIntent[]>
  claimedEffects: Record<string, string[]>
  claimEffect: (scope: string, id: string) => boolean
  stage: (sessionId: string, intent: PendingComposerIntent) => void
  consume: (sessionId: string, candidateId: string) => PendingComposerIntent | null
}

export const useComposerIntentStore = create<ComposerIntentState>((set, get) => ({
  pendingBySession: {},
  queuedBySession: {},
  claimedEffects: {},
  claimEffect: (scope, id) => {
    if (get().claimedEffects[scope]?.includes(id)) return false
    set((state) => ({
      claimedEffects: {
        ...state.claimedEffects,
        [scope]: [...(state.claimedEffects[scope] ?? []).slice(-63), id],
      },
    }))
    return true
  },
  stage: (sessionId, intent) =>
    set((state) => {
      const pending = state.pendingBySession[sessionId]
      if (pending && intent.prompt === null && !intent.images?.length && !intent.citations?.length)
        return state
      // Never merge an auto-sending intent with a normal draft intent (or with
      // another auto-send) unless one of them is a deferred failed-handoff
      // recovery (`waitForEmpty`). Queue it separately so an immediate send
      // cannot absorb staged selection text/chips or overwrite a pending draft.
      if (
        pending &&
        !pending.waitForEmpty &&
        !intent.waitForEmpty &&
        (Boolean(pending.autoSend) !== Boolean(intent.autoSend) ||
          (pending.autoSend && intent.autoSend))
      ) {
        return {
          queuedBySession: {
            ...state.queuedBySession,
            [sessionId]: [...(state.queuedBySession[sessionId] ?? []), intent],
          },
        }
      }
      const sameRuntime =
        (!pending?.externalSession && !intent.externalSession) ||
        (pending?.externalSession &&
          intent.externalSession &&
          pending.externalSession.agentId === intent.externalSession.agentId &&
          pending.externalSession.sessionId === intent.externalSession.sessionId)
      // Preserve returned quotes, cancelled queue text, and sequential
      // selection-toolbar prompts when another intent arrives before the
      // composer mounts or consumes the pending draft.
      const shouldMerge =
        Boolean(pending && sameRuntime) &&
        (pending.mode === "append" ||
          intent.mode === "append" ||
          (pending.mode !== "replace" && intent.mode !== "replace"))
      const combined =
        shouldMerge && pending
          ? {
              ...intent,
              mode:
                pending.mode === "replace" || intent.mode === "replace"
                  ? ("replace" as const)
                  : ("append" as const),
              prompt:
                intent.mode === "replace"
                  ? mergeComposerIntentPrompt(intent.prompt ?? "", pending.prompt ?? "")
                  : mergeComposerIntentPrompt(pending.prompt ?? "", intent.prompt ?? ""),
              images: [...(pending.images ?? []), ...(intent.images ?? [])],
              citations: mergeContextRefs(pending.citations ?? [], intent.citations ?? []),
              ...(pending.waitForEmpty || intent.waitForEmpty
                ? { waitForEmpty: true, autoSend: false }
                : {}),
            }
          : intent
      return { pendingBySession: { ...state.pendingBySession, [sessionId]: combined } }
    }),
  consume: (sessionId, candidateId) => {
    const intent = get().pendingBySession[sessionId]
    if (!intent || intent.candidateId !== candidateId) return null
    set((state) => {
      const pendingBySession = { ...state.pendingBySession }
      const queued = state.queuedBySession[sessionId]
      if (queued && queued.length > 0) {
        const [next, ...rest] = queued
        pendingBySession[sessionId] = next!
        const queuedBySession = { ...state.queuedBySession }
        if (rest.length > 0) queuedBySession[sessionId] = rest
        else delete queuedBySession[sessionId]
        return { pendingBySession, queuedBySession }
      }
      delete pendingBySession[sessionId]
      return { pendingBySession }
    })
    return intent
  },
}))
