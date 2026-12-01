"use client"

/**
 * useStreamingArtifact — the artifact the assistant is part-way through
 * writing, or null.
 *
 * Artifacts are only created once a turn seals (`autoCreateFromContent` in the
 * turn-complete handler), and the detector only matches closed fences, so
 * nothing exists in the artifact store while the model is mid-block. That is
 * why a finished artifact appears to pop into the dock from nowhere. This hook
 * reads the still-open fence out of the in-flight assistant message so the UI
 * can show a placeholder in the spot the artifact is about to land.
 */

import { useCallback, useMemo } from "react"
import type { UIMessage } from "ai"
import { useChatStore } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import {
  DEFAULT_DETECTION_CONFIG,
  detectStreamingArtifact,
  type StreamingArtifact,
} from "@/lib/ai/generation/artifact-detector"

/**
 * Plain assistant text out of a UIMessage's parts.
 *
 * Deliberately re-stated here rather than imported from `use-agent-chat`:
 * that module is the whole chat engine, and pulling it into a panel component
 * would drag the engine and its side effects along. `lib/inbox`'s
 * `extractPlainText` is not usable either — it collapses whitespace, which
 * destroys the newlines this detector counts.
 */
function assistantText(message: UIMessage | undefined): string {
  if (!message || message.role !== "assistant") return ""
  let text = ""
  for (const part of message.parts) {
    const candidate = part as { type?: string; text?: string }
    if (candidate.type === "text" && typeof candidate.text === "string" && candidate.text) {
      text = text ? `${text}\n${candidate.text}` : candidate.text
    }
  }
  return text
}

/** O(1) trailing scan — avoids copying and reversing the entire message list every frame. */
function findLastAssistantMessage(messages: readonly UIMessage[]): UIMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") return messages[i]
  }
  return undefined
}

/**
 * @param sessionId Which conversation to detect for. Omitted means the focused
 * one.
 *
 * This used to bail out entirely for any session that was not focused, on the
 * grounds that "the chat store only holds the active session's messages". That
 * stopped being true when the store grew per-session slices, and the guard
 * outlived it: a background pane streaming a long code block showed no
 * artifact placeholder at all, then produced one on turn-complete out of
 * nowhere. Reads the named session's own slice instead — with the projection
 * preferred for the focused one, whose slice is materialised lazily and can
 * still be missing while `messages` is live.
 *
 * Selects a primitive identity key (`type\0language\0title`) from the chat store
 * so subsequent streamed tokens inside the same open fence do not re-render
 * subscribers (e.g. `ArtifactList`) at 60fps.
 */
export function useStreamingArtifact(sessionId?: string): StreamingArtifact | null {
  const artifacts = useSettingsStore((state) => state.settings?.artifacts)
  const autoCreate = artifacts?.autoCreate
  const agentAuthoring = artifacts?.agentAuthoring
  const minLines = artifacts?.minLines
  const enabledTypes = artifacts?.enabledTypes

  const detectionConfig = useMemo(
    () => ({
      ...DEFAULT_DETECTION_CONFIG,
      autoCreate: true,
      minLines: minLines ?? DEFAULT_DETECTION_CONFIG.minLines,
      enabledTypes: enabledTypes ?? DEFAULT_DETECTION_CONFIG.enabledTypes,
    }),
    [enabledTypes, minLines]
  )

  const detectFromState = useCallback(
    (state: ReturnType<typeof useChatStore.getState>): StreamingArtifact | null => {
      if (autoCreate === false || agentAuthoring === false) return null
      const isFocused = !sessionId || sessionId === state.activeSessionId
      const status = isFocused ? state.status : (state.sessions[sessionId]?.status ?? "idle")
      if (status !== "streaming") return null
      const messages = isFocused ? state.messages : state.sessions[sessionId]?.messages
      if (!messages || messages.length === 0) return null
      const lastAssistant = findLastAssistantMessage(messages)
      const text = assistantText(lastAssistant)
      if (!text || !text.includes("```")) return null
      return detectStreamingArtifact(text, detectionConfig)
    },
    [agentAuthoring, autoCreate, detectionConfig, sessionId]
  )

  const identityKey = useChatStore((state) => {
    const detected = detectFromState(state)
    return detected ? `${detected.type}\0${detected.language ?? ""}\0${detected.title}` : null
  })

  return useMemo(() => {
    if (!identityKey) return null
    return detectFromState(useChatStore.getState())
  }, [detectFromState, identityKey])
}
