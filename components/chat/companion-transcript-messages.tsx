"use client"

import { useMemo, useRef } from "react"
import { useTranslations } from "next-intl"
import type { UIMessage } from "ai"
import type { Character } from "@cognia/agent-config-types"

import { SessionMediaProvider } from "@/hooks/chat/session-media-provider"
import { useTranscriptController } from "@/hooks/chat/use-transcript-controller"
import { useTranscriptLiveTurn } from "@/hooks/chat/use-transcript-live-turn"
import { withLiveTurn } from "@/lib/chat/transcript/live-turn-view"
import { useRefusedHostMessages } from "@/hooks/chat/use-refused-host-messages"
import { withoutRefusedHostMessages } from "@/lib/chat/refused-host-message"
import { useStableCharacterById } from "@/hooks/data/use-stable-character-by-id"
import { createRemoteTranscriptSource } from "@/lib/chat/transcript/source"
import { useCharacters } from "@/lib/data-hooks/context"
import { onTransportChange, transport } from "@/lib/tauri/transport-instance"
import { MessageRenderProvider } from "@/components/chat/message-render-context"
import type { MessageRenderContextValue } from "@/lib/chat/message-render-context"
import { TranscriptTimelineSurface } from "./transcript-timeline-surface"
import { RefusedHostMessages } from "./refused-host-messages"
import { MessageSelectionToolbar } from "./message-selection-toolbar"
import { useSessionAsideIdentity } from "@/hooks/chat/use-session-aside-identity"
import type { RewindFilesResult } from "@/lib/ai/agent/execution/sidecar-client"
import { useMessageDisplay } from "@/hooks/chat/use-message-display"
import type { MessageDisplayPreferences } from "@cognia/plugin-contract/types/appearance/index"

type ChatStatus = "idle" | "streaming" | "awaiting_approval" | "error"

// Resolved per call: a browser that pairs after this module loaded swaps the
// transport, and a captured instance would keep reading the pre-pairing stub.
const companionTranscriptSource = createRemoteTranscriptSource(() => transport, {
  onTransportChange,
})

/** Keep only the unfinished tail beside folded, host-projected history. */
export function selectActiveTurnMessages(messages: UIMessage[], status: ChatStatus): UIMessage[] {
  if (status !== "streaming" && status !== "awaiting_approval") return []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") return messages.slice(index)
  }
  const last = messages.at(-1)
  return last ? [last] : []
}

export interface CompanionTranscriptMessagesProps {
  sessionId: string
  messages: UIMessage[]
  status: ChatStatus
  messageDisplayOverride?: MessageDisplayPreferences
  directCharacter?: Character | null
  projectRoot?: string | null
  onCopy: () => void
  onRegenerate?: (
    options?: import("@/hooks/chat/agent-chat-edit-regenerate").RegenerateOptions
  ) => void | Promise<void>
  onEditResend?: (messageId: string, newText: string) => void | Promise<void>
  onRewindFiles?: (
    sessionId: string,
    checkpointId: string,
    dryRun: boolean
  ) => Promise<RewindFilesResult>
}

/**
 * Main-chat surface for a browser attached to a transcript-capable companion.
 * History stays on the host as folded pages; Zustand retains only the recent
 * sync tail needed to render the active turn.
 *
 * Selecting text works here as in the local list: the selection capsule
 * references, asks about, summarizes, explains or translates a passage, and
 * an excerpt's check reads the host. Ticking whole messages does not, because
 * a reference to several of them is built from their bodies, and a folded
 * page of history has none on this device; the host has no read that returns
 * them yet. The rows offer no "Select messages" here, since no list provides
 * the selection mode it would start.
 */
export function CompanionTranscriptMessages({
  sessionId,
  messages,
  status,
  messageDisplayOverride,
  directCharacter,
  projectRoot,
  onCopy,
  onRegenerate,
  onEditResend,
  onRewindFiles,
}: CompanionTranscriptMessagesProps) {
  const t = useTranslations("chat.transcript")
  // What the selection capsule reads a selection against: every row the
  // timeline draws, and nothing outside it (the composer, the refusals).
  const selectionContainerRef = useRef<HTMLDivElement>(null)
  const selectionAllowsAside = !useSessionAsideIdentity(sessionId)
  const transcript = useTranscriptController(sessionId, companionTranscriptSource)
  const refused = useRefusedHostMessages(sessionId)
  const refusedMessages = refused.messages
  const characterById = useStableCharacterById(useCharacters())
  const messageDisplay = useMessageDisplay(messageDisplayOverride)
  // A member agent's reply arrives live from the person brain, never
  // through this store: draw it in place of the timeline's older copy.
  const liveReply = useTranscriptLiveTurn(
    sessionId,
    companionTranscriptSource,
    transcript.snapshot.revision
  )
  const drawnReply =
    liveReply &&
    (liveReply.state === "settled" || status === "streaming" || status === "awaiting_approval")
      ? liveReply
      : null
  const view = useMemo(
    () =>
      withLiveTurn({
        items: withoutRefusedHostMessages(transcript.snapshot.items, refused.hiddenIds),
        tail: selectActiveTurnMessages(messages, drawnReply ? "streaming" : status),
        live: drawnReply,
      }),
    [transcript.snapshot.items, messages, status, drawnReply, refused.hiddenIds]
  )
  const liveMessages = view.liveMessages
  const mutableMessageIds = useMemo(
    () => new Set(messages.map((message) => message.id)),
    [messages]
  )
  // Only rows in this device's writable window (the synced tail) may change.
  const renderContext = useMemo<MessageRenderContextValue>(
    () => ({
      characterById,
      directCharacter,
      onCopy,
      onRegenerate,
      onEditResend,
      onRewindFiles,
      projectRoot,
      messageDisplay,
      canMutate: (messageId) => mutableMessageIds.has(messageId),
    }),
    [
      characterById,
      directCharacter,
      onCopy,
      onRegenerate,
      onEditResend,
      onRewindFiles,
      projectRoot,
      messageDisplay,
      mutableMessageIds,
    ]
  )

  return (
    <SessionMediaProvider sessionId={sessionId} transport={transport}>
      <MessageRenderProvider value={renderContext}>
        <div
          ref={selectionContainerRef}
          className="relative flex min-h-0 flex-1 flex-col"
          data-slot="companion-transcript"
        >
          <TranscriptTimelineSurface
            sessionId={sessionId}
            items={view.items}
            expandedTurnKeys={transcript.snapshot.expandedTurnKeys}
            getDetail={transcript.getDetail}
            onPageTurn={(turnKey, direction) => void transcript.pageTurn(turnKey, direction)}
            loadingTurnKeys={transcript.snapshot.loadingTurnKeys}
            onExpand={(turnKey, revision, detailRevision) => {
              void transcript.expandTurn(turnKey, revision, detailRevision)
            }}
            onCollapse={transcript.collapseTurn}
            onLoadOlder={() => void transcript.loadOlder()}
            onLocateMessage={transcript.locateMessage}
            onRetry={() => void transcript.retry()}
            hasMore={transcript.snapshot.hasMore}
            loading={transcript.snapshot.loading}
            loadingOlder={transcript.snapshot.loadingOlder}
            error={transcript.snapshot.error}
            liveMessages={liveMessages}
            liveStatus={status}
            labels={{
              expand: t("expandTurn"),
              collapse: t("collapseTurn"),
              loadingOlder: t("loadingOlder"),
              loading: t("loading"),
              retry: t("retry"),
            }}
          />
          <MessageSelectionToolbar
            sessionId={sessionId}
            containerRef={selectionContainerRef}
            allowAside={selectionAllowsAside}
          />
        </div>
        <RefusedHostMessages messages={refusedMessages} />
      </MessageRenderProvider>
    </SessionMediaProvider>
  )
}
