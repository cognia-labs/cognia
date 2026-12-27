"use client"

import { create } from "zustand"
import { mergeComposerIntentPrompt } from "@/lib/chat/merge-composer-intent"
import { mergeContextRefs } from "@/lib/chat/mentions/merge-refs"
import type { ContextRef } from "@/lib/chat/mentions/types"
import type { ContextSelectionRef } from "@cognia/plugin-contract/types/artifact/artifact"

export interface PendingComposerIntent {
  candidateId: string
  /** `null` means focus the Composer without inserting a stock instruction. */
  prompt: string | null
  mode?: "append" | "replace"
  images?: Array<{ data: string; mimeType: string }>
  /** Source links travel with returned text, including deferred recovery. */
  citations?: readonly ContextRef[]
  /** References to stage as chips once the composer takes the intent. */
  contextSelections?: readonly ContextSelectionRef[]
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

/** Keyed by conversation id, or `HOME_COMPOSER_DRAFT_KEY` for the new-chat page. */
interface ComposerIntentState {
  pendingBySession: Record<string, PendingComposerIntent>
  queuedBySession: Record<string, PendingComposerIntent[]>
  claimedEffects: Record<string, string[]>
  claimEffect: (scope: string, id: string) => boolean
  stage: (sessionId: string, intent: PendingComposerIntent) => void
  consume: (sessionId: string, candidateId: string) => PendingComposerIntent | null
}

function canMergeIntents(pending: PendingComposerIntent, intent: PendingComposerIntent): boolean {
  const sameRuntime =
    (!pending.externalSession && !intent.externalSession) ||
    Boolean(
      pending.externalSession &&
      intent.externalSession &&
      pending.externalSession.agentId === intent.externalSession.agentId &&
      pending.externalSession.sessionId === intent.externalSession.sessionId
    )
  return (
    sameRuntime &&
    (pending.mode === "append" ||
      intent.mode === "append" ||
      (pending.mode !== "replace" && intent.mode !== "replace"))
  )
}

function mergePendingIntents(
  pending: PendingComposerIntent,
  intent: PendingComposerIntent
): PendingComposerIntent {
  return {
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
    contextSelections: [...(pending.contextSelections ?? []), ...(intent.contextSelections ?? [])],
    ...(pending.waitForEmpty || intent.waitForEmpty ? { waitForEmpty: true, autoSend: false } : {}),
  }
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
      if (
        pending &&
        intent.prompt === null &&
        !intent.images?.length &&
        !intent.citations?.length &&
        !intent.contextSelections?.length
      )
        return state
      // Never merge an auto-sending intent with a normal draft intent (or with
      // another auto-send), except when an already-pending failed-handoff
      // recovery (`pending.waitForEmpty`) absorbs a follow-up intent and
      // suppresses `autoSend` (pinned by test). Queue separately otherwise (#03).
      if (
        pending &&
        !pending.waitForEmpty &&
        (Boolean(pending.autoSend) !== Boolean(intent.autoSend) ||
          (pending.autoSend && intent.autoSend))
      ) {
        const queue = [...(state.queuedBySession[sessionId] ?? [])]
        const tail = queue.at(-1)
        // Merge compatible consecutive non-autoSend drafts waiting behind an autoSend (#03).
        if (tail && !tail.autoSend && !intent.autoSend && canMergeIntents(tail, intent)) {
          queue[queue.length - 1] = mergePendingIntents(tail, intent)
        } else {
          queue.push(intent)
        }
        return {
          queuedBySession: {
            ...state.queuedBySession,
            [sessionId]: queue,
          },
        }
      }
      // Preserve returned quotes, cancelled queue text, and sequential
      // selection-toolbar prompts when another intent arrives before the
      // composer mounts or consumes the pending draft.
      const combined =
        pending && canMergeIntents(pending, intent) ? mergePendingIntents(pending, intent) : intent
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
