"use client"

/**
 * Virtualized chat transcript list component rendering messages, compaction and
 * notice markers, unread dividers, search highlights, jump-to-message controls,
 * and multi-message transcript selection across desktop and touch viewports.
 */

import { ChatThinkingIndicator } from "@/components/chat/thinking-indicator"
import type { UIMessage } from "ai"
import { MessageRenderer } from "./message-renderer"
import { TranscriptSessionProvider } from "./transcript-session-context"
import {
  CompactBoundaryMarker,
  isCompactBoundaryMessage,
} from "./message-parts/compact-boundary-part"
import { SessionNoticeMarker, isSessionNoticeMessage } from "./message-parts/session-notice-part"
import { HookNoticeMarker, isHookNoticeMessage } from "./message-parts/hook-notice-part"
import { LongPress } from "@/components/interactions/long-press"
import { MessageActionSheet } from "@/components/mobile/chat/message-action-sheet"
import { MessageRenderProvider } from "@/components/chat/message-render-context"
import type { MessageRenderContextValue } from "@/lib/chat/message-render-context"
import { selectionFeedback } from "@/lib/capacitor/haptics"
import { isHostUnavailableError } from "@/lib/companion/host-unavailable"
import { deleteOneMessage } from "@/lib/chat/delete-messages"
import { withoutRemoved } from "@/lib/chat/thread-removal"
import { useChatStore, useSessionMessages } from "@/stores/chat"
import { useSessionAsideIdentity } from "@/hooks/chat/use-session-aside-identity"
import { useSettingsStore } from "@/stores/settings"
import { useUIStore } from "@/stores/ui/ui-store"
import { ConversationTimeline } from "./minimap/conversation-timeline"
import { shouldMountTimeline } from "./minimap/timeline-visibility"
import { ActiveTurnPublisher } from "./active-turn-publisher"
import { useChatViewportStore, type JumpToMessage } from "@/stores/chat/chat-viewport-store"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { MessageSearchBar } from "./message-search-bar"
import type { MessageSearchHit } from "@/lib/chat/message-search"
import { useMessageSearchHighlight } from "@/hooks/chat/use-message-search-highlight"
import { findMessageAnchor, type JumpAlign } from "@/lib/chat/message-anchor"
import { FALLBACK_ROW_PX, estimateMessageHeight } from "@/lib/chat/row-height-estimate"
import { VIRTUALIZE_THRESHOLD, shouldVirtualizeMessages } from "@/lib/chat/virtualization-threshold"
import { revealedWindowStart, windowStartFor } from "@/lib/chat/render-window"
import { useJumpFlash } from "@/hooks/chat/use-jump-flash"
import { useJumpHistory } from "@/hooks/chat/use-jump-history"
import { JumpFlash } from "./jump-flash"
import { UnreadDivider } from "./unread-divider"
import { SharedRoomCatchUpCard } from "./shared-room-catch-up-card"
import { firstUnreadMessageId } from "@/lib/chat/unread-marker"
import { useUnreadMarker } from "@/stores/chat/unread-marker-store"
import { ConversationJumpPill, resolveJumpPillMode } from "./conversation-jump-pill"
import { MessageSelectionToolbar } from "./message-selection-toolbar"
import { TranscriptSelectionBar } from "./transcript-selection-bar"
import { Checkbox } from "@/components/ui/checkbox"
import {
  TranscriptSelectionHostContext,
  useTranscriptSelection,
  type TranscriptSelectionHost,
} from "@/hooks/chat/use-transcript-selection"
import { selectedInTranscriptOrder } from "@/lib/chat/selection/transcript-selection"
import { useAppShortcut } from "@/hooks/shortcuts/use-app-shortcut"
import { usePlatform } from "@/hooks/use-platform"
import { useTouchShell } from "@/hooks/ui/use-pointer"
import { useElementWidth } from "@/hooks/use-element-width"
import { useTranslations } from "next-intl"
import { InfoIcon, Loader2Icon } from "lucide-react"
import { toast } from "sonner"
import { useCharacters } from "@/lib/data-hooks/context"
import { useStableCharacterById } from "@/hooks/data/use-stable-character-by-id"
import { useChatAutoPlayTTS } from "@/hooks/chat/use-chat-auto-play-tts"
import { useCompactionToast } from "@/hooks/chat/use-compaction-toast"
import { useMessageDisplay } from "@/hooks/chat/use-message-display"
import { useStickToBottom } from "@/hooks/chat/use-stick-to-bottom"
import { useIsomorphicLayoutEffect } from "@/hooks/use-isomorphic-layout-effect"
import { densitySurfaceProps } from "@/lib/appearance/density-applier"
import type { MessageDisplayPreferences } from "@cognia/plugin-contract/types/appearance/index"
import type { Character } from "@cognia/agent-config-types"
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { chatTurnPerformance } from "@/lib/perf/chat-turn-performance"
import { AnimatePresence } from "motion/react"
import { useBackDismiss } from "@/hooks/ui/use-back-dismiss"
import { cn } from "@/lib/utils"
import { useVirtualizer } from "@tanstack/react-virtual"
import { PerfBoundary } from "@/lib/perf"
import type { RewindFilesResult } from "@/lib/ai/agent/execution/sidecar-client"
import { transcriptHasMultipleAgents } from "@/lib/chat/transcript-agents"
import { refusedHostPlaceholderRows } from "@/lib/chat/refused-host-message"
import { transcriptChange } from "@/lib/chat/transcript-change"
import { useTranscriptShape } from "@/hooks/chat/use-transcript-shape"
import { useReadingPlace } from "@/hooks/chat/use-reading-place"
import { useCollabSelf } from "@/hooks/issues/use-collab-self"
import { activeReplyIndex, isTranscriptMarker } from "./active-reply"
import { TranscriptAnnouncer } from "./transcript-announcer"
import { TranscriptAgentsProvider } from "@/components/chat/transcript-agents-context"

// Lists at or below this length render in normal document flow (no
// virtualization): the per-row ResizeObserver churn and the scroll-time
// remounting of heavy rows (markdown / Tool cards / mermaid) cost more than
// windowing saves when there are only a handful of messages. ~40 covers the
// overwhelming majority of sessions while keeping flow-render cost bounded;
// longer histories still take the virtualized path. ADR-0127 §3 adds a second,
// independent trigger — total part text > 256 KB — so a short session made of
// huge fences virtualizes too; both live in `lib/chat/virtualization-threshold`.
export { VIRTUALIZE_THRESHOLD }

// Below this many messages the conversation is short enough to scan by
// scrolling, so the right-edge timeline minimap stays unmounted. Mounting is
// also gated on the measured PANE width (see `shouldMountTimeline`) so a
// CSS-hidden timeline cannot retain thousands of off-screen nodes.
//
// 8 messages is ~4 user turns — the point where the first turn has usually
// scrolled out of view, so anchors start earning their keep. This was 20,
// which combined with the old `lg` breakpoint meant most users never saw the
// rail at all and had no way to learn it existed.
export const TIMELINE_THRESHOLD = 8

// How long after a jump the list stops reading scroll events as the user's own.
// Covers the smooth scroll plus the virtualizer's re-target passes, which are
// what make a jump emit scroll events for several frames after the call.
const PROGRAMMATIC_SCROLL_MS = 700

// The first idle reveal of a short list's earlier rows waits for the opening
// to settle (the switch's settle animation is ~180ms), so it never competes
// with it. Later reveals go at the next idle period.
const REVEAL_SETTLE_MS = 260
// Upper bound on waiting for an idle period, so a busy stream cannot starve it.
const REVEAL_IDLE_TIMEOUT_MS = 600
// A short list's first window must measure at least this many viewports tall.
const MIN_FILLED_SCREENS = 1.5

interface Props {
  messages: UIMessage[]
  status: "idle" | "streaming" | "awaiting_approval" | "error"
  /**
   * The session THIS pane is bound to — which in split view is not necessarily
   * the focused one. Only used to decide whether this instance owns the chat
   * keyboard shortcuts; everything else still keys off the active session.
   */
  paneSessionId?: string | null
  /** Session-bound character in a 1:1 chat — drives read-aloud / auto-play voice. */
  directCharacter?: Character | null
  onCopy?: () => void
  onRegenerate?: (
    options?: import("@/hooks/chat/agent-chat-edit-regenerate").RegenerateOptions
  ) => void | Promise<void>
  onEditResend?: (messageId: string, newText: string) => void | Promise<void>
  onRewindFiles?: (
    sessionId: string,
    checkpointId: string,
    dryRun: boolean
  ) => Promise<RewindFilesResult>
  /** Root used to resolve project-relative links inside rendered messages. */
  projectRoot?: string | null
  /** Per-session presentation preference; omitted sessions inherit global settings. */
  messageDisplayOverride?: MessageDisplayPreferences
  /**
   * Set while `messages` is only the newest slice of a longer history
   * (`lib/chat/history-preview.ts`): how many messages the full history has.
   * The list sizes itself for the full history (it virtualizes from the
   * start, so the hand-over is a prepend, not a layout change) and says it is
   * still loading when the reader reaches the top.
   */
  historyTotal?: number
}

export function MessageList({
  messages: inputMessages,
  status,
  paneSessionId,
  directCharacter,
  onCopy,
  onRegenerate,
  onEditResend,
  onRewindFiles,
  projectRoot,
  messageDisplayOverride,
  historyTotal,
}: Props) {
  // `messages` is new on every streamed frame and is what gets drawn. What is
  // worked out from the whole history hangs off `ids` and `structure`, which
  // stay as they are while a reply only grows, so a frame costs the same
  // however long the conversation is.
  const { messages, ids, structure } = useTranscriptShape(inputMessages, refusedHostPlaceholderRows)
  const lastIndex = messages.length - 1
  const sessionId = useChatStore((s) => s.activeSessionId)
  // The conversation a selection here belongs to. Prefer the messages' own
  // session over the focused one so a split pane references into, and opens
  // asides on, ITS thread. An aside cannot own an aside, so a transcript that is
  // one gets every selection action except that.
  const messageSessionId = (messages[0] as { metadata?: { sessionId?: string } } | undefined)
    ?.metadata?.sessionId
  const selectionSessionId = messageSessionId ?? sessionId
  const selectionAllowsAside = !useSessionAsideIdentity(selectionSessionId)

  // Split view mounts one MessageList per pane, and the shortcut runtime keys
  // its registry by id (last mount wins) — so without this gate the split pane
  // would silently swallow Ctrl+F and the anchor chords from the focused one.
  // It also keeps `when: chat.hasMessages` honest: that key is derived from the
  // ACTIVE projection, so only the active pane may rely on it.
  const ownsShortcuts = paneSessionId == null || paneSessionId === sessionId
  const platform = usePlatform()
  const isMobile = platform === "mobile"
  // Touch interactions follow the input, not the runtime: a phone browser
  // long-presses into the same sheet the app does; a mouse keeps hover actions.
  const touchShell = useTouchShell()
  // Pane width, not viewport width: this list is hosted at 56% of the window in
  // the Inbox detail pane and at ~50% in split view, and the timeline is
  // positioned against the pane. See `timeline-visibility.ts`.
  const paneRef = useRef<HTMLDivElement | null>(null)
  const sidebarCollapsed = useUIStore((s) => s.sidebarCollapsed)
  const paneWidth = useElementWidth(paneRef, sidebarCollapsed)
  const tActions = useTranslations("mobile.messageActions")
  const tJump = useTranslations("chat.jump")
  const tSelect = useTranslations("chat.transcriptSelection")
  const tTimeline = useTranslations("chat.timeline")
  const tHistory = useTranslations("chat.history")
  const scrollTargetId = useId()
  // Long-press opens the action sheet on mobile, but there's no hover hint to
  // advertise it. Surface a one-line nudge early in the conversation; it
  // self-retires once the thread grows past a couple of messages, so it never
  // becomes persistent chrome and needs no dismissal state.
  const showLongPressHint = touchShell && messages.length > 0 && messages.length <= 2
  const [actionMessage, setActionMessage] = useState<UIMessage | null>(null)
  const messageDisplay = useMessageDisplay(messageDisplayOverride)
  // ADR-0127: the message list is the `chat` density surface (see
  // `densitySurfaceProps`); the reading column and row rhythm read the
  // `--density-*` tokens the surface resolves.
  const density = useSettingsStore((s) => s.settings?.density)
  const scrollParentRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  // `useCharacters()` (useLiveQuery) hands back a fresh array reference on
  // every Dexie write even when the character set is unchanged. Building the
  // map with a naive `useMemo([charactersList])` would therefore rebuild it on
  // unrelated writes and bust the `MessageRenderer` memo for EVERY row. The
  // stable hook only rebuilds when the id-set actually changes.
  const charactersList = useCharacters()
  const characterById = useStableCharacterById(charactersList)

  // Auto-play the latest assistant reply aloud when the turn finishes (gated on
  // ttsEnabled + ttsAutoPlay inside the hook).
  useChatAutoPlayTTS({ messages, status, characterById, directCharacter })

  // Toast on each new compaction boundary (gated on showCompressionNotification).
  useCompactionToast(messages)

  // Right-edge conversation-timeline minimap: long conversations only,
  // desktop only, and not disabled in settings.
  const timelineEnabled = useSettingsStore((s) => s.settings?.conversationTimeline?.enabled)
  // Stick-to-bottom auto-scroll while streaming. Defaults ON (`!== false`).
  const autoScrollOnStream = useSettingsStore(
    (s) => s.settings?.composerBehavior?.autoScrollOnStream
  )

  // ADR-0138 — the single owner of this list's `scrollTop`. Every pin runs in
  // the layout phase (or from a ResizeObserver, which is already pre-paint), so
  // a growth and its scroll correction land in the same frame instead of the
  // browser painting the jump and the next frame undoing it.
  const {
    atBottom: isAtBottom,
    handleScroll: trackScrollPosition,
    cancelLanding,
    handleContentClick,
    pinNow,
    resetToBottom,
    scrollToBottom,
    release: releaseFollow,
    holdPlaceForPrepend,
    restorePlaceAfterPrepend,
    shiftPlace,
  } = useStickToBottom({
    scrollRef: scrollParentRef,
    controlsRef: paneRef,
    contentRef,
    enabled: autoScrollOnStream !== false,
    active: status === "streaming" || status === "awaiting_approval",
    pinKey: messages,
  })

  // Where "new messages" starts for this visit (ADR-0177). The shell
  // captured the read pointer before it marked the session read, so the line
  // sits above the first message newer than that, and stays until a send or
  // a switch away drops the marker.
  const unreadMarker = useUnreadMarker(paneSessionId)
  const firstUnreadId = useMemo(
    () => firstUnreadMessageId(structure, unreadMarker),
    [structure, unreadMarker]
  )
  const catchUpSessionId = paneSessionId ?? sessionId

  // ADR-0218: the speaker line shows on every assistant turn once more than
  // one agent has answered in this transcript.
  const multiAgent = useMemo(() => transcriptHasMultipleAgents(structure), [structure])
  const lastAssistantId = useMemo(
    () => structure.findLast((message) => message.role === "assistant")?.id ?? null,
    [structure]
  )

  // Per-message delete, from the long-press sheet. A row leaves the screen once
  // it is deleted where the conversation lives: taken out earlier, one the host
  // refused to delete would come back with the next sync. A failure reaches the
  // sheet, which says so.
  const handleDeleteMessage = useCallback(
    async (message: UIMessage) => {
      const owner = (message.metadata as { sessionId?: unknown } | undefined)?.sessionId
      const sid = paneSessionId ?? (typeof owner === "string" ? owner : sessionId)
      if (!sid) return
      const plan = await deleteOneMessage(sid, message.id).catch((error: unknown) => {
        throw isHostUnavailableError(error) ? new Error(tActions("hostUnavailable")) : error
      })
      // Read again: messages that arrived, changed or went meanwhile must
      // survive this removal.
      const latest = useChatStore.getState()
      const current =
        latest.sessions[sid]?.messages ??
        (sid === latest.activeSessionId ? latest.messages : undefined)
      if (current) latest.setSessionMessages(sid, withoutRemoved(current, plan))
    },
    [paneSessionId, sessionId, tActions]
  )

  const thinking = thinkingMode(messages, status)
  const showThinking = thinking !== null
  // Short, light lists skip virtualization entirely (count OR total-text
  // trigger — see `lib/chat/virtualization-threshold`). The virtualizer hook +
  // measure effects below stay unconditional (Rules of Hooks); the flow branch
  // simply never attaches its measureElement ref, so no ResizeObservers spin
  // up there. The count check short-circuits long histories; short histories
  // stop counting text as soon as the weight threshold is reached.
  const virtualize = useMemo(
    () =>
      shouldVirtualizeMessages(messages, showThinking ? 1 : 0) ||
      (historyTotal ?? 0) > VIRTUALIZE_THRESHOLD,
    [messages, showThinking, historyTotal]
  )
  useIsomorphicLayoutEffect(() => {
    if (virtualize) cancelLanding()
  }, [cancelLanding, virtualize])
  // The tail preview of a long history is not the whole conversation yet.
  const historyPartial = historyTotal !== undefined && historyTotal > messages.length

  // ── The render window (document-flow lists only) ───────────────────────
  // A short conversation used to mount every row in the commit that opened
  // it, on the frames the switch animation needed. It now opens with about
  // two screens of rows from the foot and reveals the rest above them in idle
  // time, as the reader scrolls up, or at once for a jump (`render-window.ts`).
  // Keyed by message id, so the window survives messages arriving or leaving.
  // The virtualized branch already mounts only what is on screen.
  const [windowStartId, setWindowStartId] = useState<string | null>(() => {
    if (virtualize) return null
    const start = windowStartFor(messages, typeof window === "undefined" ? 0 : window.innerHeight)
    return start > 0 ? (messages[start]?.id ?? null) : null
  })
  const windowIndex =
    windowStartId === null ? 0 : messages.findIndex((message) => message.id === windowStartId)
  // An unknown id (the row was deleted, compacted away) falls back to the
  // whole list, which in flow mode is short by definition.
  const floor = virtualize ? 0 : Math.max(0, windowIndex)
  // Stable across streamed frames: it reads the latest messages when called.
  // Rebuilt per frame, it re-armed the idle reveal below on every token, so
  // the earlier rows never revealed while a reply was streaming.
  const revealEarlier = useStableCallback((toIndex?: number) => {
    if (floor <= 0) return
    const next =
      toIndex ?? revealedWindowStart(messages, floor, scrollParentRef.current?.clientHeight ?? 0)
    holdPlaceForPrepend()
    setWindowStartId(next <= 0 ? null : (messages[next]?.id ?? null))
  })
  // Rows were inserted above: keep the reader on what they were reading,
  // before the insertion is painted. Then land a jump that had to reveal its
  // target first (see `jumpToMessage`).
  const pendingJumpRef = useRef<{ messageId: string; align: JumpAlign } | null>(null)
  useIsomorphicLayoutEffect(() => {
    restorePlaceAfterPrepend()
    const jump = pendingJumpRef.current
    if (!jump) return
    pendingJumpRef.current = null
    const element = findMessageAnchor(scrollParentRef.current, jump.messageId)
    if (!element) return
    if (!virtualize) releaseFollow({ element, align: jump.align })
    element.scrollIntoView({ behavior: "smooth", block: jump.align })
  }, [floor, releaseFollow, restorePlaceAfterPrepend, virtualize])
  // The window is sized from estimates, which over-count short messages. If
  // what mounted does not reach well past the viewport, reveal more now —
  // before paint — so a short window never shows its rows sliding down as
  // earlier ones arrive above a list that cannot scroll yet.
  useIsomorphicLayoutEffect(() => {
    if (floor <= 0) return
    const el = scrollParentRef.current
    const content = contentRef.current
    if (!el || !content || el.clientHeight <= 0) return
    if (content.offsetHeight < el.clientHeight * MIN_FILLED_SCREENS) revealEarlier()
  }, [floor, revealEarlier])
  // Reveal the rest in idle time once the opening has settled, a screenful
  // per idle period, so no single frame mounts the whole history.
  const revealedOnceRef = useRef(false)
  useEffect(() => {
    if (floor <= 0) return
    const delay = revealedOnceRef.current ? 0 : REVEAL_SETTLE_MS
    let idleHandle: number | null = null
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null
    const reveal = () => {
      revealedOnceRef.current = true
      revealEarlier()
    }
    const settleTimer = setTimeout(() => {
      if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
        idleHandle = window.requestIdleCallback(reveal, { timeout: REVEAL_IDLE_TIMEOUT_MS })
      } else {
        fallbackTimer = setTimeout(reveal, 0)
      }
    }, delay)
    return () => {
      clearTimeout(settleTimer)
      if (fallbackTimer !== null) clearTimeout(fallbackTimer)
      if (idleHandle !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleHandle)
      }
    }
  }, [floor, revealEarlier])

  // ── The live tail (ADR-0138) ────────────────────────────────────────────
  // The row currently being streamed into. It is the one row whose height
  // changes many times per second, and windowing has nothing to offer it: it is
  // always on screen, and it is always last, so no row below it can shift.
  //
  // It used to sit inside the virtual list with `measureElement` deliberately
  // withheld (measuring per token pumps the observer), which meant its slot was
  // sized by a `220 + chars × 0.55` projection while the real text grew in
  // ~22px line steps. Everything downstream of `getTotalSize()` — including the
  // `scrollHeight` the auto-scroll pins against — therefore tracked a number
  // that was never the rendered height, and the gap under the caret breathed.
  //
  // So it leaves the virtual list entirely and renders in normal document flow
  // beneath it, together with the thinking indicator. Real height, real
  // `scrollHeight`, no projection. When the turn seals it rejoins the virtual
  // list: the row mounts carrying `measureElement`, which measures during the
  // same commit, and since it is the last row nothing below it can be pushed —
  // so the handoff needs no seeded measurement, only the re-pin below.
  //
  // Which row is the reply being written is a separate question: a follow-up
  // typed mid-reply, or a notice, can land below it. That row is still
  // streaming — not selectable, drawn as streaming — but only a reply that is
  // last can leave the virtual list, since the rows below it must stay below.
  const streamingIndex = activeReplyIndex(messages, status)
  const liveTailIndex = streamingIndex === lastIndex ? streamingIndex : -1
  const hasLiveTail = liveTailIndex >= 0

  // ── Selection mode ──────────────────────────────────────────────────────
  // Every row that is a message someone sent, in transcript order. Markers
  // (compaction, notices) are not messages, and the reply still being written
  // is not finished enough to reference. Materialize the index only when
  // entering selection mode, never on a normal streamed render.
  const selectableIds = useCallback(
    () =>
      messages
        .filter((m, index) => index !== streamingIndex && !isTranscriptMarker(m))
        .map((m) => m.id),
    [messages, streamingIndex]
  )
  const selection = useTranscriptSelection({ sessionId: selectionSessionId, selectableIds })
  const selectedMessages = useMemo(
    () => (selection.active ? selectedInTranscriptOrder(messages, selection.selected) : []),
    [messages, selection.active, selection.selected]
  )
  // One identity for the life of the list: every message row reads it, and a
  // value that followed the transcript would re-render all of them per frame.
  const selectionStartRef = useRef(selection.start)
  useEffect(() => {
    selectionStartRef.current = selection.start
  }, [selection.start])
  const selectionHost = useMemo<TranscriptSelectionHost>(
    () => ({ start: (messageId) => selectionStartRef.current(messageId) }),
    []
  )
  const { active: selecting, isSelectable, toggle: toggleSelected } = selection
  // A phone's back gesture leaves the mode before it leaves the conversation.
  useBackDismiss(touchShell && selecting, selection.exit)
  // In the mode, a click on a message ticks it — unless it landed on something
  // that has its own job (a link, a button, a field) or ended a text selection,
  // which the transcript's selection capsule is there to act on.
  const handleRowClick = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (!selecting || event.defaultPrevented) return
      const id = event.currentTarget.dataset.msgId
      if (!id || !isSelectable(id)) return
      if ((event.target as HTMLElement).closest?.(ROW_INTERACTIVE_SELECTOR)) return
      const textSelection = window.getSelection?.()
      if (
        textSelection &&
        !textSelection.isCollapsed &&
        event.currentTarget.contains(textSelection.anchorNode)
      ) {
        return
      }
      toggleSelected(id, { shiftKey: event.shiftKey })
    },
    [isSelectable, selecting, toggleSelected]
  )
  // Shift-click extends the tick range; without this it also drags a text
  // selection from wherever the caret was.
  const handleRowMouseDown = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (!selecting || !event.shiftKey) return
      if ((event.target as HTMLElement).closest?.(ROW_INTERACTIVE_SELECTOR)) return
      event.preventDefault()
    },
    [selecting]
  )
  const rowSelectionProps = (m: UIMessage) => {
    const selectable = selecting && isSelectable(m.id)
    const checked = selecting && selection.selected.has(m.id)
    return {
      rowClassName: cn(
        // In the mode a row is one thing to tick: its own controls step back
        // (kept in layout, so no row changes height and the list holds still),
        // and a long press selects no text.
        selecting &&
          "rounded-lg select-none [-webkit-touch-callout:none] [&_[data-message-actions]]:invisible",
        // The tick fits the row's own padding from `sm` up, so text does not
        // move when the mode starts; a phone's 12px gutter needs room made.
        selecting && selectable && "cursor-pointer max-sm:pl-10",
        checked && "bg-primary/[0.06]"
      ),
      rowProps: {
        onClick: handleRowClick,
        onMouseDown: handleRowMouseDown,
        "data-selected": selecting && selectable ? (checked ? "true" : "false") : undefined,
      },
      control: selectable ? (
        <RowSelectControl
          checked={checked}
          active={selecting}
          label={tSelect("selectMessage")}
          onToggle={(shiftKey) => toggleSelected(m.id, { shiftKey })}
        />
      ) : null,
    }
  }
  /** Rows the virtualizer owns — everything except the live tail. */
  const virtualCount = messages.length - (hasLiveTail ? 1 : 0)
  // The tail region's rendered height. Read on demand (never on the render
  // path) by the minimap, whose geometry is normalised against the scroller's
  // full extent and would otherwise under-report by exactly this box.
  const liveTailRef = useRef<HTMLDivElement | null>(null)
  const liveMessageRef = useRef<HTMLDivElement | null>(null)
  const getTailSize = useCallback(
    () => (liveTailRef.current?.offsetHeight ?? 0) + (liveMessageRef.current?.offsetHeight ?? 0),
    []
  )

  // A new function here makes the virtualizer key and size every row again, so
  // it follows the order of the rows and nothing else.
  const getItemKey = useCallback(
    (index: number) => `${paneSessionId ?? sessionId}:${ids[index] ?? index}`,
    [ids, paneSessionId, sessionId]
  )

  // TanStack Virtual's useVirtualizer returns non-memoizable functions; the
  // React Compiler correctly skips it. Nothing to fix on our side.
  // eslint-disable-next-line react-hooks/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: virtualCount,
    getItemKey,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: (index) => estimateRowSize(index, messages),
    overscan: 5,
    // A conversation opens at its latest message, so the very first render
    // already draws the rows at the foot instead of the top ones (the list is
    // keyed per conversation, so this is every open).
    initialOffset: () => Number.MAX_SAFE_INTEGER,
    // Rows inserted above the viewport — the full history arriving under a
    // tail preview, a message removed above — keep the reader's place: the
    // virtualizer corrects the offset in the same render that computes the
    // new range, so the visible rows never blank for a frame.
    anchorTo: "end",
    // Round to whole pixels. Feeding fractional getBoundingClientRect heights
    // back into the virtualizer (which positions rows via transform) lets
    // sub-pixel deltas retrigger the ResizeObserver → re-measure → re-publish
    // loop, which spins the list even when nothing is happening.
    measureElement: (el) => Math.round(el?.getBoundingClientRect().height ?? 0),
  })

  // The new View Transition image stays live. Waiting for row observers after
  // a sidebar resize lets stale offsets correct themselves during the motion.
  // Measure only mounted history rows in the layout phase; keep cached heights
  // for off-screen history and let the existing scroll owner preserve the foot.
  useIsomorphicLayoutEffect(() => {
    if (!virtualize) return
    const rows = contentRef.current?.querySelectorAll<HTMLElement>(
      ':scope > div > [data-msg-id][data-index]:not([data-index="-1"])'
    )
    rows?.forEach((row) => {
      // measureElement deliberately skips some reads while scrolling. This
      // explicit layout change must settle even if a recent pin is scrolling.
      rowVirtualizer.resizeItem(
        Number(row.dataset.index),
        Math.round(row.getBoundingClientRect().height)
      )
    })
    pinNow()
  }, [sidebarCollapsed, paneWidth, rowVirtualizer, virtualize, pinNow])

  // Hand the live tail back to the virtual list when the turn seals.
  //
  // No blanket `rowVirtualizer.measure()` here any more: that threw away every
  // row's measurement to fix one row's projection, and the live tail no longer
  // HAS a projection — it rejoins carrying `measureElement`, which measures it
  // during this very commit. All that is left to do is re-pin, in the layout
  // phase, so a reader parked at the foot never sees the total size settle.
  useIsomorphicLayoutEffect(() => {
    if (hasLiveTail) return
    pinNow()
  }, [hasLiveTail, pinNow])

  // Switching sessions invalidates every cached row height — left over
  // measurements from the prior session leave gaps / overlaps in the
  // virtual list. It also invalidates the scroll state: a freshly opened
  // conversation starts at its latest message, and carrying the previous
  // session's `atBottom=false` over would disarm stick-to-bottom for the
  // whole new thread (short lists never emit a scroll event to correct it).
  //
  // Keyed on THIS list's conversation, not the focused one. A list bound to
  // its own pane — a split pane, or the conversation a pane keeps on screen
  // while the next one's row is read — did not switch when focus moved, and
  // throwing its measurements away shoved it up from the foot mid-read.
  const listSessionId = paneSessionId ?? sessionId
  useLayoutEffect(() => {
    if (!listSessionId) return
    return chatTurnPerformance.registerPane(listSessionId, () => {
      const node = scrollParentRef.current
      if (!node || node.closest('[aria-hidden="true"], [inert]')) return false
      const rect = node.getBoundingClientRect()
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        rect.right > 0 &&
        rect.bottom > 0 &&
        rect.left < window.innerWidth &&
        rect.top < window.innerHeight &&
        getComputedStyle(node).visibility === "visible"
      )
    })
  }, [listSessionId])
  const hasMessages = messages.length > 0
  useIsomorphicLayoutEffect(() => {
    rowVirtualizer.measure()
    resetToBottom()
  }, [listSessionId, hasMessages, rowVirtualizer, resetToBottom])

  // Why the rows changed decides where the reader goes. Their own message: to
  // the foot, following again, in the layout phase so the sent bubble is never
  // painted off-screen first. Another version of a question: nowhere, what they
  // were reading stays where it was. Anything else leaves them alone: someone
  // else's message is not theirs, and a delete or a rewind is tidying.
  const { probe: readingPlaceProbe, holdAcrossSwitch } = useReadingPlace({
    scrollRef: scrollParentRef,
    ids,
    shift: shiftPlace,
  })
  const ownAuthorId = useOwnAuthorId(structure)
  const stored = useSessionMessages(listSessionId)
  const drawnRef = useRef({ ids, structure, stored })
  useIsomorphicLayoutEffect(() => {
    const previous = drawnRef.current
    drawnRef.current = { ids, structure, stored }
    if (previous.ids === ids) return
    const change = transcriptChange(previous.structure, structure, {
      ownAuthorId,
      wasStored: (id) => previous.stored.some((message) => message.id === id),
    })
    if (change === "own-send") resetToBottom()
    else if (change === "branch-switch") holdAcrossSwitch(previous.ids)
  }, [ids, structure, stored, ownAuthorId, holdAcrossSwitch, resetToBottom])

  // Layout and disclosure changes can alter every row's geometry at once.
  // Drop cached measurements without moving a reader who is inspecting older
  // content; the existing resize-follow logic only re-pins when already at the
  // bottom.
  useEffect(() => {
    rowVirtualizer.measure()
  }, [messageDisplay, rowVirtualizer])

  const virtualItems = rowVirtualizer.getVirtualItems()
  const totalSize = rowVirtualizer.getTotalSize()
  // Keep every message under the same parent across live/settled and
  // flow/virtual transitions, so disclosure state and keyboard focus survive.
  const rows = virtualize
    ? virtualItems.map((item) => ({ index: item.index, start: item.start as number | undefined }))
    : messages
        .slice(floor)
        .map((_, offset) => ({ index: floor + offset, start: undefined as number | undefined }))
  if (virtualize && hasLiveTail) rows.push({ index: liveTailIndex, start: undefined })

  // The minimap and the active-turn publisher locate turns among the rendered
  // rows (DOM anchors in flow mode), so they see the rendered window; earlier
  // turns join them as they are revealed. They read questions, metadata and
  // counts, never the text of a reply, so a streamed frame passes them by.
  const windowedTimelineMessages = useMemo(
    () => (floor > 0 ? structure.slice(floor) : structure),
    [floor, structure]
  )

  // ── The one floating offer at the foot of the pane ──────────────────────
  const {
    canReturn,
    remember: rememberReturn,
    takeReturn,
    forget: forgetReturn,
  } = useJumpHistory(listSessionId)
  // A jump's own scrolling is indistinguishable from the user's at the event
  // level, so it is fenced off by time instead. Overshooting the settle just
  // keeps the offer a moment longer than needed; undershooting drops it, which
  // is the safe direction (the offer disappears, nothing goes wrong).
  const programmaticScrollUntilRef = useRef(0)

  // Within a screen of the top: where earlier history is revealed (flow) or
  // announced as still loading (a tail preview).
  const [nearTop, setNearTop] = useState(false)
  const handleScroll = useCallback(() => {
    const adjusted = trackScrollPosition()
    const el = scrollParentRef.current
    if (el) {
      const top = el.scrollTop < el.clientHeight
      setNearTop((previous) => (previous === top ? previous : top))
      // Reading up into the unrevealed part of a short history: reveal the
      // next screenful now rather than at the next idle period.
      if (top && floor > 0) revealEarlier()
    }
    // Scrolling by hand IS choosing a new place to be, which retires the offer
    // to go back to the old one. Guarded inside the hook so this costs no
    // re-render on the frames where nothing is on offer.
    if (adjusted || Date.now() < programmaticScrollUntilRef.current) return
    forgetReturn()
  }, [floor, forgetReturn, revealEarlier, trackScrollPosition])

  // New replies that landed while the user was reading further up. Reset the
  // moment they return to the bottom — they have seen them.
  // Counted below the row that was last when they left, so older history
  // arriving above is not taken for new messages.
  const [newSinceScrollUp, setNewSinceScrollUp] = useState(0)
  const lastSeenIdRef = useRef<string | null>(null)
  useEffect(() => {
    const seen =
      isAtBottom || lastSeenIdRef.current === null ? -1 : ids.lastIndexOf(lastSeenIdRef.current)
    if (seen === -1) lastSeenIdRef.current = isAtBottom ? null : (ids.at(-1) ?? null)
    setNewSinceScrollUp(seen === -1 ? 0 : ids.length - 1 - seen)
  }, [isAtBottom, ids])

  // The pill's "back to the latest" re-arms following as it scrolls, so a
  // stream that keeps growing during the smooth scroll is followed to its foot.
  const jumpToLatest = useCallback(() => scrollToBottom("smooth"), [scrollToBottom])

  const returnToPreviousPosition = useCallback(() => {
    const offset = takeReturn()
    if (offset == null) return
    releaseFollow()
    scrollParentRef.current?.scrollTo({ top: offset, behavior: "smooth" })
  }, [releaseFollow, takeReturn])

  // One-shot "you landed here" mark. Distinct from the find bar's `activeHitId`
  // ring, which persists until the user steps to the next match — both can be
  // on the same row.
  const { flashId, flashNonce, holdMs: flashHoldMs, flash } = useJumpFlash()

  // ── Jump to a message ───────────────────────────────────────────────────
  // The list owns this because jumping needs the scroll container and the
  // virtualizer. It had been written twice — once here for the find bar, once
  // in the timeline minimap — and exposed nowhere, so "go to the message that
  // produced this artifact" had nothing to call. One implementation now, and
  // it is published on `chatViewportStore` for surfaces outside the list.
  //
  // No landing-position correction loop here on purpose: `virtual-core`
  // (3.17.6, pulled in by react-virtual 3.14.8) already runs its own
  // `scheduleScrollReconcile` rAF loop that re-targets every frame until the
  // offset is stable. A second corrector would read the library's in-flight
  // scroll as drift and fight it.
  // One identity for the list's lifetime: it reads the latest rows when
  // called. Rebuilt per streamed frame, it re-registered with the viewport
  // store (two unregister/register pairs a frame), re-rendering every
  // subscriber of `jumpToMessage` and `sessionJumps` while a reply streamed.
  const jumpToMessage: JumpToMessage = useStableCallback<Parameters<JumpToMessage>, boolean>(
    (messageId, index, opts) => {
      const align = opts?.align ?? "center"
      const resolvedIndex = indexOfMessage(ids, messageId, index)
      const from = scrollParentRef.current?.scrollTop ?? 0

      // Everything the jump then does emits scroll events. `handleScroll` reads
      // those as the user choosing a new place and drops the return offer we
      // are about to make, so suppress that for the settle window.
      const arriveFrom = (element?: HTMLElement) => {
        // A jump is a reader choosing a place: stop following first, or the
        // next streamed pin would drag the view back before it lands.
        releaseFollow(element && !virtualize ? { element, align } : undefined)
        programmaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_MS
        rememberReturn(from)
        flash(messageId)
      }

      // A target above the render window is not in the DOM yet: reveal down
      // to it, and land once it has mounted (the window's layout effect).
      if (!virtualize && resolvedIndex >= 0 && resolvedIndex < floor) {
        arriveFrom()
        pendingJumpRef.current = { messageId, align }
        revealEarlier(resolvedIndex)
        return true
      }
      // `resolvedIndex < virtualCount` matters: the live tail is a real DOM row
      // BELOW the virtual container, not row `virtualCount` inside it, so
      // asking the virtualizer to scroll to it would land on empty space. It
      // carries `data-msg-id` like every other row, so the anchor path below
      // handles it — and a search hit on the streaming reply is exactly the
      // case that reaches here.
      if (virtualize && resolvedIndex >= 0 && resolvedIndex < virtualCount) {
        arriveFrom()
        rowVirtualizer.scrollToIndex(resolvedIndex, { align })
        return true
      }
      // Document-flow lists, the live tail, and the virtualized case where the
      // id resolved to no row at all (compacted away / another session's).
      const node = findMessageAnchor(scrollParentRef.current, messageId)
      if (!node) return false
      arriveFrom(node)
      node.scrollIntoView({ behavior: "smooth", block: align })
      return true
    }
  )

  // Only the primary list publishes: the dock hosts its own per-resource chat
  // pane, and letting that register would point every jump at the wrong list.
  const registerJumpToMessage = useChatViewportStore((s) => s.registerJumpToMessage)
  const registerSessionJump = useChatViewportStore((s) => s.registerSessionJump)
  useEffect(() => {
    if (!listSessionId) return
    return registerSessionJump(listSessionId, jumpToMessage)
  }, [jumpToMessage, listSessionId, registerSessionJump])
  useEffect(() => {
    if (!ownsShortcuts) return
    registerJumpToMessage(jumpToMessage)
    return () => registerJumpToMessage(null)
  }, [jumpToMessage, ownsShortcuts, registerJumpToMessage])

  // ── Find-in-conversation ────────────────────────────────────────────────
  const [searchOpen, setSearchOpen] = useState(false)
  const [activeHit, setActiveHit] = useState<MessageSearchHit | null>(null)
  const activeHitId = activeHit?.id ?? null
  const landOnHit = useMessageSearchHighlight({
    scrollRef: scrollParentRef,
    hit: activeHit,
    message: activeHit ? messages[indexOfMessage(ids, activeHit.id, activeHit.index)] : undefined,
    shift: useStableCallback((delta: number) => {
      // The virtualizer may still be steering to the middle of the row.
      rowVirtualizer.cancelScroll()
      programmaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_MS
      shiftPlace(delta)
    }),
  })

  // Bring the message in, then the occurrence itself: a message can hold many
  // and be taller than the viewport. Stepping within the message on screen is
  // not a jump to somewhere else, so it leaves no mark and no way back.
  // A hit comes from the rendered set so it normally resolves, but the message
  // can go between the search and the click (a compaction), and the store's
  // contract is that callers surface `false`.
  const jumpToHit = useCallback(
    (hit: MessageSearchHit) => {
      const within =
        hit.id === activeHitId && findMessageAnchor(scrollParentRef.current, hit.id) !== null
      if (!within && !jumpToMessage(hit.id, hit.index, { align: "center" })) {
        toast.error(tJump("notFound"))
        return
      }
      releaseFollow()
      landOnHit(hit)
    },
    [activeHitId, jumpToMessage, landOnHit, releaseFollow, tJump]
  )

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    setActiveHit(null)
  }, [])

  // Toggle rather than re-open: pressing the chord while the bar is up should
  // dismiss it, matching every other find bar.
  useAppShortcut("chat.search.toggle", () => setSearchOpen((v) => !v), {
    enabled: ownsShortcuts,
    preventDefault: true,
    allowInEditable: true,
    editorSelectors: [".monaco-editor"],
  })

  // An unfocused pane must not keep a find bar open behind the user's back.
  useEffect(() => {
    if (!ownsShortcuts) {
      setSearchOpen(false)
      setActiveHit(null)
    }
  }, [ownsShortcuts])

  // What every row reads the same way, supplied once.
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
    ]
  )

  // Shared row body for both the virtualized and the document-flow branch so
  // the MessageRenderer props (and the mobile LongPress wrapper) stay
  // identical regardless of which path renders the row.
  const renderRow = (m: UIMessage, isStreaming: boolean) =>
    isCompactBoundaryMessage(m) ? (
      <CompactBoundaryMarker message={m} />
    ) : isSessionNoticeMessage(m) ? (
      <SessionNoticeMarker message={m} />
    ) : isHookNoticeMessage(m) ? (
      <HookNoticeMarker message={m} />
    ) : touchShell ? (
      <LongPress
        // A long press opens the message's sheet, so it must not also select a
        // word and raise the system's copy menu over it: part of a message is
        // chosen from the sheet's "Select text" instead.
        className="select-none [-webkit-touch-callout:none]"
        onLongPress={() => {
          // In selection mode a tap ticks; a press held a little long is the
          // same intent, not a request for the sheet.
          if (selecting) return
          void selectionFeedback()
          setActionMessage(m)
        }}
      >
        <MessageRenderer
          message={m}
          isStreaming={isStreaming}
          isLastAssistant={m.id === lastAssistantId}
          actionSheetHost
        />
      </LongPress>
    ) : (
      <MessageRenderer
        message={m}
        isStreaming={isStreaming}
        isLastAssistant={m.id === lastAssistantId}
      />
    )

  const view = (
    <PerfBoundary id="chat:list">
      {/* `@container/message-list` scopes the timeline's CSS gate to this pane.
          Safe as a container: the box is already `position: relative`, its
          inline size comes from the parent's stretch rather than its content,
          and every overlay inside it portals to `body`. */}
      <div
        ref={paneRef}
        className="@container/message-list relative flex flex-1 flex-col overflow-hidden"
        {...densitySurfaceProps("chat", density)}
      >
        {searchOpen ? (
          <div data-computer-use-pip-obstacle>
            <MessageSearchBar
              messages={messages}
              onJump={jumpToHit}
              onActiveHitChange={setActiveHit}
              onClose={closeSearch}
            />
          </div>
        ) : null}
        <div className="relative flex flex-1 overflow-hidden" data-chat-scroll-surface>
          {showLongPressHint ? (
            // An overlay, not a row: it takes no layout, so the transcript does
            // not jump when it retires at the third message. It ignores
            // the pointer, so a tap or long-press under it reaches the message.
            <div
              className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center px-4"
              data-testid="long-press-hint"
            >
              <span className="flex items-center gap-1.5 rounded-pill border border-border bg-background/90 px-3 py-1 text-xs text-muted-foreground shadow-(--elevation-1) backdrop-blur-sm">
                <InfoIcon className="size-3 shrink-0" aria-hidden />
                <span>{tActions("longPressHint")}</span>
              </span>
            </div>
          ) : null}
          {/* The message lane. The timeline rail is a sibling of THIS, not of
              the scroller, so the jump pill centres over the reading column
              rather than over the column plus a 256px expanded panel. */}
          <div className="relative flex min-w-0 flex-1" data-chat-message-lane>
            <div
              ref={scrollParentRef}
              id={scrollTargetId}
              className="conversation-scroll relative min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain"
              role="log"
              // A log is a live region by default, and rows mounting under a
              // scroll are not news. `TranscriptAnnouncer` says what is.
              aria-live="off"
              aria-label={tTimeline("scrollConversation")}
              tabIndex={0}
              onScroll={handleScroll}
            >
              {readingPlaceProbe}
              <div
                ref={contentRef}
                onClickCapture={handleContentClick}
                className={cn(
                  "mx-auto w-full max-w-[52rem] pt-[calc(1.25rem*var(--density-spacing,1))] sm:pt-[calc(1.75rem*var(--density-spacing,1))]",
                  // Tight at the foot: the last row's own rhythm padding and the
                  // composer's top padding already separate the newest message
                  // from the input. The 20-28px this used to add on top read as
                  // an empty band between the reply and the composer. The jump
                  // pill needs no room here — it is hidden at the foot.
                  "pb-[calc(0.25rem*var(--density-spacing,1))] sm:pb-[calc(0.5rem*var(--density-spacing,1))]",
                  // Room under the last message for the floating bar, which is
                  // a card in a narrow pane and a pill in a wide one.
                  selecting && "pb-36 sm:pb-36 @xl/message-list:pb-20 @xl/message-list:sm:pb-20"
                )}
                data-slot="conversation-reading-column"
                data-selecting={selecting ? "" : undefined}
              >
                <div
                  style={{ paddingTop: virtualize ? totalSize : undefined, position: "relative" }}
                >
                  {rows.map(({ index, start }) => {
                    const m = messages[index]!
                    const rowSelection = rowSelectionProps(m)
                    // A retained row can still receive a queued virtualizer observer
                    // callback after moving to flow. -1 makes that callback a no-op.
                    const measured = start !== undefined
                    return (
                      <div
                        key={m.id}
                        {...rowSelection.rowProps}
                        data-index={measured ? index : -1}
                        data-msg-id={m.id}
                        data-msg-streaming={index === streamingIndex ? "true" : undefined}
                        data-search-hit={m.id === activeHitId ? "" : undefined}
                        data-slot={
                          virtualize && index === liveTailIndex
                            ? "conversation-live-message"
                            : undefined
                        }
                        ref={
                          measured
                            ? rowVirtualizer.measureElement
                            : virtualize && index === liveTailIndex
                              ? liveMessageRef
                              : undefined
                        }
                        className={cn(
                          "relative px-3 sm:px-5",
                          rowSelection.rowClassName,
                          m.id === activeHitId &&
                            "rounded-md ring-2 ring-primary/60 ring-offset-2 ring-offset-background"
                        )}
                        style={
                          measured
                            ? {
                                position: "absolute",
                                top: 0,
                                left: 0,
                                width: "100%",
                                transform: `translateY(${start}px)`,
                              }
                            : undefined
                        }
                      >
                        {m.id === firstUnreadId && catchUpSessionId ? (
                          // A shared room offers a summary of what was
                          // missed; the card draws nothing anywhere else.
                          <SharedRoomCatchUpCard
                            sessionId={catchUpSessionId}
                            messages={messages}
                            firstUnreadId={firstUnreadId}
                          />
                        ) : null}
                        {m.id === firstUnreadId && <UnreadDivider />}
                        {m.id === flashId && <JumpFlash nonce={flashNonce} holdMs={flashHoldMs} />}
                        {rowSelection.control}
                        {renderRow(m, index === streamingIndex)}
                      </div>
                    )
                  })}
                </div>
                {/* Thinking remains in real flow. The live message above shares
                    its parent with settled rows but contributes to getTailSize. */}
                <div ref={liveTailRef} data-slot="conversation-live-tail">
                  {showThinking ? (
                    <div className="px-3 sm:px-5">
                      <ChatThinkingIndicator
                        directCharacter={directCharacter}
                        compact={thinking === "compact"}
                      />
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
            <TranscriptAnnouncer messages={messages} status={status} ownAuthorId={ownAuthorId} />
            {/* Selecting text in the transcript and acting on THAT: reference
                it, ask in an aside, summarize, explain, translate. Scoped to
                `contentRef` so a selection that runs into the composer or the
                timeline rail is not treated as being about a message.
                Self-hides with no selection. */}
            {selectionSessionId ? (
              <MessageSelectionToolbar
                sessionId={selectionSessionId}
                containerRef={contentRef}
                allowAside={selectionAllowsAside}
              />
            ) : null}
            {/* Same foot of the pane as the jump pill, and it takes the pill's
                place while it is up: a pane that is often half the window has
                room for one floating control, not two. */}
            <AnimatePresence>
              {selecting && selectionSessionId ? (
                <TranscriptSelectionBar
                  key="transcript-selection-bar"
                  sessionId={selectionSessionId}
                  messages={selectedMessages}
                  selectableCount={selection.selectableCount}
                  onSelectAll={selection.selectAll}
                  onClear={selection.clear}
                  onRetain={selection.retain}
                  onExit={selection.exit}
                />
              ) : null}
            </AnimatePresence>
            {/* The full history is still loading under a tail preview and the
                reader has reached the top of what is here. Floating, so its
                arrival and departure move nothing in the transcript. */}
            {historyPartial && nearTop ? (
              <div
                className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center"
                data-testid="history-loading-earlier"
              >
                <span
                  role="status"
                  className="flex items-center gap-1.5 rounded-full border border-border/70 bg-background/90 px-3 py-1 text-xs text-muted-foreground shadow-(--elevation-1) backdrop-blur-sm"
                >
                  <Loader2Icon className="size-3 animate-spin" aria-hidden />
                  {tHistory("loadingEarlier")}
                </span>
              </div>
            ) : null}
            {/* Outside the scroller on purpose — see ConversationJumpPill. */}
            <ConversationJumpPill
              mode={
                selecting
                  ? null
                  : resolveJumpPillMode({
                      atBottom: isAtBottom,
                      canReturn,
                      newMessageCount: newSinceScrollUp,
                    })
              }
              newMessageCount={newSinceScrollUp}
              onReturn={returnToPreviousPosition}
              onToBottom={jumpToLatest}
            />
          </div>
          {/* Renders nothing — it exists to absorb the per-frame scroll sync
              and publish only the turn changes. Unconditional (unlike the
              minimap): the artifact dock's tab highlight is not a desktop-only
              or long-conversation-only feature. */}
          {ownsShortcuts && (
            <ActiveTurnPublisher
              messages={windowedTimelineMessages}
              scrollRef={scrollParentRef}
              virtualizer={rowVirtualizer}
              virtualize={virtualize}
              getTailSize={getTailSize}
            />
          )}
          {shouldMountTimeline({
            paneWidth,
            isMobile,
            enabled: timelineEnabled,
            messageCount: messages.length,
            threshold: TIMELINE_THRESHOLD,
          }) && (
            <ConversationTimeline
              messages={windowedTimelineMessages}
              scrollRef={scrollParentRef}
              scrollTargetId={scrollTargetId}
              virtualizer={rowVirtualizer}
              virtualize={virtualize}
              getTailSize={getTailSize}
              onJump={jumpToMessage}
              shortcutsEnabled={ownsShortcuts}
            />
          )}
        </div>

        {touchShell ? (
          <MessageActionSheet
            message={actionMessage}
            messageMotion={messageDisplay.motion}
            // Same speaker resolution as message-renderer: team sender first,
            // then the session's 1:1 character — drives the Read-aloud voice.
            character={(() => {
              const senderId = (actionMessage as { metadata?: { senderId?: string } } | null)
                ?.metadata?.senderId
              return (senderId ? characterById?.get(senderId) : null) ?? directCharacter ?? null
            })()}
            onOpenChange={(next) => {
              if (!next) setActionMessage(null)
            }}
            // The sheet a long press opens is the phone's only way into
            // selection mode: there is no hover to reveal a row's tick.
            onSelect={(msg) => selection.start(msg.id)}
            // Regenerate only makes sense for the last assistant reply and
            // while no turn is in flight — mirrors the hover footer's gate in
            // message-renderer (which is unreachable on touch).
            onRegenerate={
              onRegenerate &&
              actionMessage &&
              actionMessage.id === lastAssistantId &&
              (status === "idle" || status === "error")
                ? onRegenerate
                : undefined
            }
            onDelete={status === "idle" || status === "error" ? handleDeleteMessage : undefined}
            // Touch path for the hover-only pencil: user's own messages,
            // no turn in flight (mirrors message-renderer's gate).
            onEditResend={
              onEditResend &&
              actionMessage?.role === "user" &&
              (status === "idle" || status === "error")
                ? (msg, newText) => onEditResend(msg.id, newText)
                : undefined
            }
          />
        ) : null}
      </div>
    </PerfBoundary>
  )
  // Every message row can open selection mode from its menu, so the host wraps
  // the whole list rather than one branch of it.
  return (
    <TranscriptSelectionHostContext.Provider value={selectionHost}>
      <TranscriptAgentsProvider multiAgent={multiAgent}>
        <TranscriptSessionProvider sessionId={paneSessionId ?? sessionId}>
          <MessageRenderProvider value={renderContext}>{view}</MessageRenderProvider>
        </TranscriptSessionProvider>
      </TranscriptAgentsProvider>
    </TranscriptSelectionHostContext.Provider>
  )
}

/**
 * What a click in selection mode leaves alone: controls inside a message that
 * have a job of their own.
 */
const ROW_INTERACTIVE_SELECTOR =
  "a,button,input,textarea,select,summary,label,[role=button],[role=link],[role=menuitem],[role=checkbox],[contenteditable=true],[data-row-select]"

/**
 * The tick beside a message, rendered only inside selection mode.
 *
 * Entering the mode is a deliberate act on every surface — the message menu's
 * "Select" for pointer and keyboard alike, the long-press sheet's "Select" on
 * touch. A checkbox that floated in on row hover did both jobs badly: it was
 * visual noise on every settled message and a click landed on it more often
 * than intent did.
 *
 * It sits in the row's own padding from `sm` up so no text moves when the
 * mode starts; a phone's 12px gutter makes room with `max-sm:pl-10` on the row.
 */
function RowSelectControl({
  checked,
  active,
  label,
  onToggle,
}: {
  checked: boolean
  active: boolean
  label: string
  onToggle: (shiftKey: boolean) => void
}) {
  if (!active) return null
  return (
    <div
      data-row-select=""
      className="absolute left-3 top-3 z-10 flex duration-150 animate-in fade-in-0 zoom-in-75 sm:left-0.5"
    >
      <Checkbox
        checked={checked}
        aria-label={label}
        tabIndex={0}
        data-testid="transcript-row-select"
        className="bg-background"
        onClick={(event) => {
          event.stopPropagation()
          onToggle(event.shiftKey)
        }}
      />
    </div>
  )
}

/**
 * Where a message is now, or -1. The id is the address. `hint` is where the
 * caller last saw it, which a prepend, a deletion or a windowed slice turns
 * into another message's index, so it only saves the lookup.
 */
function indexOfMessage(ids: readonly string[], messageId: string, hint?: number): number {
  return hint !== undefined && ids[hint] === messageId ? hint : ids.indexOf(messageId)
}

const nobody = async () => null

/**
 * Who the person using this device is in this conversation, when its rows are
 * signed. Only a shared room signs them, so nothing is looked up elsewhere.
 */
function useOwnAuthorId(rows: readonly UIMessage[]): string | null {
  const signed = useMemo(
    () =>
      rows.some(
        (message) =>
          (message as { metadata?: { collaboration?: unknown } }).metadata?.collaboration !==
          undefined
      ),
    [rows]
  )
  return useCollabSelf(signed ? undefined : nobody)?.userId ?? null
}

/**
 * Estimate a row's height for the TanStack virtualizer.
 *
 * Rows are estimated from their content (`estimateMessageHeight`, memoized per
 * parts array) until their ref-attached measureElement runs. They used to take
 * a flat 200px, which is roughly right for prose and badly wrong for anything
 * carrying images, diagrams or a long fence — the shortfall shows up as the
 * scroll position lurching as each row scrolls in and corrects itself.
 *
 * Every virtual row is now a SETTLED message: the row being streamed into left
 * the virtual list for the live-tail region (ADR-0138), which is what let the
 * old `220 + chars × 0.55` monotonic projection — and the measure skip it
 * existed to compensate for — be deleted outright.
 */
function estimateRowSize(index: number, messages: UIMessage[]): number {
  const m = messages[index]
  if (!m) return FALLBACK_ROW_PX
  return estimateMessageHeight(m)
}

/**
 * How to render the thinking indicator for the current turn, or `null` to hide
 * it. We show it for the WHOLE streaming turn — an agentic turn is mostly tool
 * calls, and going static the moment the first tool block lands left minutes of
 * a live run with no sign of life (the run bar's timer is a thin, easily-missed
 * strip). Claude Code keeps its spinner up for the entire turn; so do we.
 *
 *   "full"     nothing visible from the assistant yet → pulse + label + dots,
 *              then the skeleton placeholder and tips as the wait grows.
 *   "compact"  content is already on screen (text / tool block / file) and the
 *              turn is still running → same live label, no skeleton.
 *
 * Intentionally excludes `awaiting_approval` since the approval dialog itself
 * is the user feedback for that state.
 */
export function thinkingMode(
  messages: UIMessage[],
  status: "idle" | "streaming" | "awaiting_approval" | "error"
): "full" | "compact" | null {
  if (status !== "streaming") return null
  const reply = messages[activeReplyIndex(messages, status)]
  if (!reply) return "full"
  // Any non-empty text or finished part means content is already visible.
  for (const part of reply.parts) {
    const type = (part as { type?: string }).type
    if (!type) continue
    if (type === "text") {
      const text = (part as { text?: string }).text ?? ""
      if (text.trim().length > 0) return "compact"
    } else if (type === "reasoning") {
      const text = (part as { text?: string }).text ?? ""
      if (text.trim().length > 0) return "compact"
    } else if (typeof type === "string" && type.startsWith("tool-")) {
      return "compact"
    } else if (type === "file") {
      return "compact"
    }
  }
  return "full"
}
