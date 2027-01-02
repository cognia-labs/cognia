"use client"

import dynamic from "next/dynamic"
import { useRouter } from "next/navigation"
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
} from "react"
import { useTranslations } from "next-intl"
import { useShallow } from "zustand/react/shallow"
import { AlertTriangle, MessageCircleMore } from "lucide-react"
import { Composer, type ComposerHandle } from "./composer"
import { type ComposerTurnMetadata } from "../../lib/chat/turn-metadata"
import type { ComposerMoreItem } from "./composer/bottom-toolbar"
import type { ComposerWorkflowMention } from "./composer-trigger"
import { usePlatform } from "@/hooks/use-platform"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"
import type { AttachmentManifestEntry } from "@/lib/chat/attachments/dispatch"
import { dropUnreadMarker } from "@/lib/chat/unread-marker"
import { externalPanelLink } from "@/lib/chat/engine-session"
import { withLiveReply } from "@/lib/chat/transcript/live-turn-view"
import { useSharedLiveReply } from "@/hooks/chat/use-shared-live-reply"
import { ChatHeader } from "./chat-header"
import { CollapsedListControls } from "@/components/shell/collapsed-list-controls"
import { ChatSessionGates } from "./chat-session-gates"
import {
  SessionDecisionDock,
  useClaimSessionAskDock,
  useSessionHasPendingDecision,
} from "./decisions/session-decision-dock"
import { useChatPaneRuntime } from "@/hooks/chat/use-chat-pane-runtime"
import { PlatformConversationContext } from "@/components/inbox/platform-conversation-context"
import { ChatColumn } from "./chat-column"
import { CharacterMissingBanner } from "./character-missing-banner"
import { WorkSubmissionNotice } from "./work-submission-notice"
import { ProjectPausedBanner } from "@/components/project-coordinator/project-paused-banner"
import { ArchivedConversationBanner } from "./archived-conversation-banner"
import { HandedOffBanner } from "@/components/thread-handoff/handed-off-banner"
import { useUnarchiveOnUserTurn } from "@/hooks/chat/use-unarchive-on-user-turn"
import {
  EmptyChatState,
  type WelcomeStyle,
  type EmptyStateOverride,
  type WelcomeSection,
  type WelcomeSummaryPart,
} from "./empty-state"
import { useTeamMembers } from "@/hooks/use-team-members"
import { WelcomeRoomScope } from "./welcome-room-scope"
import { useWelcomeStarters, welcomeStarterSettingPaths } from "./welcome/welcome-starters"
import { WelcomeNoticeChoiceCards } from "./welcome/welcome-notice-choices"
import { ModuleWelcomeNoticeSources } from "./welcome/welcome-notice-sources"
import { WelcomeNoticeStripSlot } from "./welcome/welcome-notice-strip"
import { useCurrentWelcomeNotice } from "@/hooks/chat/use-welcome-notice"
import { useWelcomeQuotaNotice } from "@/hooks/chat/use-welcome-quota-notice"
import { DiagnosticCard, InlineError } from "@/components/error/diagnostic-card"
import type { SettingsSectionId } from "@/components/settings/settings-nav-config"
import { PROVIDER_SETTINGS_PARAM } from "@/lib/settings/deep-link"
import { MessageList } from "./message-list"
import { CompanionTranscriptMessages } from "./companion-transcript-messages"
import { RunStatusBar } from "./run-status-bar"
import { RouterFusionProgressCard } from "@/components/router-fusion/router-fusion-progress-card"
import { PlanApprovalDock } from "@/components/agent/plan/plan-approval-dock"
import { PlanHaltDock } from "@/components/agent/plan/plan-halt-dock"
import { useRunRecordPersistence } from "@/hooks/chat/use-run-record-persistence"
import { useHeldPaneSession } from "@/hooks/chat/use-held-pane-session"
import { chatSwitchPerformance } from "@/lib/perf/chat-switch-performance"
import { useHistoryPreview } from "@/hooks/chat/use-history-preview"
import { getHistoryPreview, whenFullHistory } from "@/lib/chat/history-preview"
import { settingReadsOff } from "@/lib/chat/welcome-starters"
import { HistoryWaitStrip, PaneSwitchingIndicator } from "./pending-history-feedback"
import { useComposerCharacterId } from "@/hooks/chat/use-composer-character-id"
import { useDeferredLoading } from "@/hooks/ui/use-deferred-loading"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { useStarterSuggestions } from "@/hooks/chat/use-starter-suggestions"
import { Button } from "@/components/ui/button"
import { ExternalAgentSessionPanel } from "@/components/agent/external-agent/session-panel"
import {
  useChatStore,
  useSessionHasMessages,
  useSessionStatus,
  useSessionVisibleMessages,
  useSessionErrorMessage,
  useSessionErrorDiagnostic,
  useSessionMessagesLoading,
  useSessionMessagesLoadError,
  useIsAtStreamCap,
} from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import { useCharacter } from "@/lib/data-hooks/context"
import type { Character, ChatSession, SendContent } from "@cognia/agent-config-types"
import type { RewindFilesResult } from "@/lib/ai/agent/execution/sidecar-client"
import { ChatScopeProvider } from "@/components/chat/chat-scope-provider"
import { SessionSummaryStageHost } from "@/components/context-workbench/session-summary-card/session-summary-trigger"
import { useTitleBarProjectionScope } from "@/components/shell/title-bar-outlets"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { isHarnessFailure } from "@/lib/harness/failure-offer"
import { PluginExtensionSlot } from "@/components/plugins/plugin-extension-slot"
import { AnimatePresence, motion } from "motion/react"
import { MOBILE_DURATION, MOBILE_EASE, mobileTransition } from "@/lib/ui/motion"
import { useIsMobile } from "@/hooks/ui/use-mobile"
import { useEffectiveCwd } from "@/hooks/chat/use-effective-cwd"
import { useCapability } from "@/hooks/use-host-profile"
import { ComputerUsePictureInPicture } from "./computer-use-picture-in-picture"
import { acknowledgePendingChatPrompt, peekPendingChatPrompt } from "@/lib/chat/pending-prompt"
import {
  beginOnboardingRequestAttempt,
  failOnboardingRequest,
  hasPersistedInitialOnboardingPrompt,
  hasPersistedPromptMessage,
  readOnboardingRequest,
  reconcileOnboardingRequestMessages,
  type OnboardingRequestRecord,
} from "@/lib/onboarding/request"
import { listMessages } from "@/lib/db/messages"
import type { ChatTemplateRun } from "@/lib/chat/template/run"
import { hasNoLeakingPii } from "@cognia/redact"
import {
  CHAT_SETTLE_TARGET_ATTRIBUTE,
  ChatSurfaceTransition,
} from "./motion/chat-surface-transition"
import { useFlowMotion } from "./motion/motion-reveal"
import { isSupportAgentId } from "@/lib/support-agent/context"
import { SupportAgentPanel } from "@/components/support/support-agent-panel"
import { PerfBoundary } from "@/lib/perf"
import { isCapacitor, isTauri } from "@/lib/platform/detect"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import {
  getSessionHistoryMode,
  hydrateSessionHistory,
  subscribeSessionHistoryMode,
} from "@/lib/sync/session-history"

/**
 * Attach `node` to a (possibly absent) callback or object ref. Defined at
 * module scope so merging the external composer ref doesn't read as mutating a
 * prop during render (React Compiler `immutability` rule).
 */
/** Curated hero hints (`chat.empty.hints.hN`) that assume a repo to work in. */
const WORKSPACE_HINT_NUMBERS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 6])
/** A stable empty list, so the hero composer's More rows keep their identity. */
const NO_MORE_ITEMS: readonly ComposerMoreItem[] = []

// Loaded only when a turn fails in a way the harness could explain; the chip
// pulls in the run-start dialog, which the common path never needs.
const HarnessFailureOffer = dynamic(
  () => import("@/components/harness/harness-failure-offer").then((m) => m.HarnessFailureOffer),
  { ssr: false }
)

function attachRef<T>(ref: Ref<T> | undefined, node: T | null): void {
  if (typeof ref === "function") ref(node)
  else if (ref) (ref as { current: T | null }).current = node
}

/** Add request-scoped skills to one composer's next send without touching a sibling pane. */
function stageSessionSkillIds(sessionId: string, skillIds: readonly string[]): void {
  if (skillIds.length === 0) return
  const state = useChatStore.getState()
  const current =
    state.sessions?.[sessionId]?.ephemeralSkillIds ??
    (state.activeSessionId === sessionId ? state.ephemeralSkillIds : [])
  const next = Array.from(new Set([...current, ...skillIds]))
  if (next.length === current.length && next.every((id, index) => id === current[index])) return
  state.setEphemeralSkillIds(next, sessionId)
}

/** Project terminal request evidence onto the existing onboarding progress record. */
function settleOnboardingProgress(record: OnboardingRequestRecord | null): void {
  if (record?.state === "succeeded") {
    void useSettingsStore.getState().completeOnboarding()
  } else if (record?.state === "failed") {
    void useSettingsStore.getState().skipOnboarding("task_failed", "first-run")
  }
}

function HistoryLoadingIndicator({ label }: { label: string }) {
  const { reduce, durationScale } = useFlowMotion()

  return (
    <motion.div
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
      initial={reduce ? false : { opacity: 0, y: 6, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={mobileTransition("fast")}
      aria-busy="true"
    >
      <span role="status" aria-live="polite" className="sr-only">
        {label}
      </span>
      <div className="relative grid size-20 place-items-center" aria-hidden>
        <motion.div
          className="absolute inset-1 rounded-full bg-primary/10 blur-xl"
          animate={
            reduce
              ? { opacity: [0.35, 0.65, 0.35] }
              : { opacity: [0.3, 0.7, 0.3], scale: [0.88, 1.08, 0.88] }
          }
          transition={{
            duration: 1.8 * durationScale,
            ease: "easeInOut",
            repeat: Infinity,
          }}
        />
        <div className="absolute inset-3 rounded-full border border-border/70 bg-background/80 shadow-lg shadow-primary/10 backdrop-blur-sm" />
        <motion.div
          className="absolute inset-3 rounded-full border border-primary/15 border-r-primary/35 border-t-primary/70"
          animate={reduce ? { opacity: [0.45, 1, 0.45] } : { rotate: 360 }}
          transition={{
            duration: (reduce ? 1.4 : 1.6) * durationScale,
            ease: reduce ? "easeInOut" : "linear",
            repeat: Infinity,
          }}
        />
        <motion.div
          className="relative grid size-9 place-items-center rounded-2xl bg-primary/10 text-primary"
          animate={reduce ? undefined : { y: [0, -2, 0], scale: [1, 1.04, 1] }}
          transition={{
            duration: 1.4 * durationScale,
            ease: "easeInOut",
            repeat: Infinity,
          }}
        >
          <MessageCircleMore className="size-4.5" strokeWidth={1.8} />
        </motion.div>
      </div>
      <div className="space-y-2">
        <p className="text-sm font-medium text-foreground/80" aria-hidden>
          {label}
        </p>
        <div className="flex items-center justify-center gap-1.5" aria-hidden>
          {[0, 1, 2].map((index) => (
            <motion.span
              key={index}
              className="size-1 rounded-full bg-primary/55"
              animate={
                reduce ? { opacity: [0.3, 1, 0.3] } : { opacity: [0.3, 1, 0.3], y: [0, -2, 0] }
              }
              transition={{
                delay: index * 0.12,
                duration: 0.9 * durationScale,
                ease: "easeInOut",
                repeat: Infinity,
              }}
            />
          ))}
        </div>
      </div>
    </motion.div>
  )
}

export interface ChatPaneProps {
  activeSession: ChatSession | null
  /**
   * Session this pane is bound to. Defaults to `activeSession?.id`. In the
   * multi-pane workspace each pane passes its own id so a background (split /
   * unfocused-tab) pane reads + streams its own slice rather than the focused
   * projection.
   */
  sessionId?: string
  onSend: (
    content: SendContent,
    manifest?: readonly AttachmentManifestEntry[],
    templateRun?: ChatTemplateRun | null,
    turnMetadata?: ComposerTurnMetadata
  ) => Promise<boolean | void>
  onStop: () => Promise<void>
  /** Interrupt the running turn and immediately replay the queued steer. */
  onSteerNow?: () => Promise<void> | void
  /** Replay the queued steer now without a turn boundary (errored/idle queue). */
  onSteerFlush?: () => Promise<void> | void
  onRegenerate: (
    options?: import("@/hooks/chat/agent-chat-edit-regenerate").RegenerateOptions
  ) => Promise<void>
  /**
   * Continue a turn a crash or restart cut off and left parked for a person
   * (`runResumeInterrupted`). Omit where the host's controller cannot: the
   * recovery notice then explains without offering it.
   */
  onResumeInterrupted?: () => Promise<void>
  onEditResend: (messageId: string, newContent: SendContent) => Promise<void>
  onRewindFiles?: (
    sessionId: string,
    checkpointId: string,
    dryRun: boolean
  ) => Promise<RewindFilesResult>
  onCompact?: () => Promise<void>
  onSetModel?: (model: string) => Promise<void>
  onResetRuntime?: () => Promise<void>
  onCreate: () => void
  /**
   * Opens the character picker, whose pick is the character the next
   * conversation starts as (ADR-0270 §7). Distinct from `onCreate` (the pane's
   * new-conversation action): the character-missing banner uses it for its
   * "pick another" button. Defaults to `onCreate`.
   */
  onPickCharacter?: () => void
  /**
   * Open settings on `tab`. `params` are that section's own URL params
   * (`settingsHref`), e.g. `{ provider }` to land on the provider a failure
   * named.
   */
  onOpenSettings: (tab?: string, params?: Readonly<Record<string, string>>) => void
  /** Execution picker rendered on the no-session welcome surface. */
  newChatExecutionControls?: ReactNode
  /**
   * Context bar fused onto the welcome hero composer's top edge — workspace,
   * environment, repository, worktree (`composer/context-bar.tsx`).
   */
  welcomeContextBarSlot?: ReactNode
  /**
   * The shell's rows for the welcome composer's More menu (ADR-0270 §6): the
   * character to start as, IM notify. The hero composer always runs the
   * welcome toolbar, with or without them.
   */
  welcomeComposerMore?: readonly ComposerMoreItem[]
  /**
   * Draw the welcome's notice (ADR-0270 amendment A1): the strip on the
   * composer, or the starter row on a first run, with the send held when the
   * notice says so. On the home and in an empty conversation. The main chat
   * of each shell sets it; the embedded chats (the workflow editor's, the
   * agent builder's, the resource workbench's) leave it off.
   */
  welcomeNotices?: boolean
  /**
   * The group chat the no-session welcome starts in (its team id), when the
   * shell's scope is one. The welcome names it above the composer and hides
   * the engine control (ADR-0270 §5), and its starters become @-mention
   * examples addressed to the members (ADR-0270 §6); an existing room
   * conversation uses its own.
   */
  welcomeRoomTeamId?: string
  /**
   * Dispatch a first turn from the welcome screen's hero composer: create the
   * session, then send into it. Takes full `SendContent` + a manifest, so
   * attachments staged before any session existed survive the transition.
   * Omit to render the welcome screen without a composer. A picked starter
   * fills this composer (or an empty conversation's) and never sends.
   */
  onHeroSend?: (
    content: SendContent,
    manifest?: readonly AttachmentManifestEntry[],
    templateRun?: ChatTemplateRun | null,
    turnMetadata?: ComposerTurnMetadata
  ) => boolean | void | Promise<boolean | void>
  /**
   * Whether the hero composer may address a runtime with a leading `@handle`
   * (`Composer.routing`). The shell knows where `onHeroSend` delivers; pass
   * false when that is a team room. Defaults to on.
   */
  heroRouting?: boolean
  /**
   * Imperative handle on the Composer. Both shells hold it to insert
   * `@CharacterName` mentions on behalf of the workbench's team-members panel
   * (`lib/chat/composer-mention-request.ts`).
   */
  composerRef?: Ref<ComposerHandle>
  /** Keep cached history readable while runtime writes are unavailable. */
  composerDisabled?: boolean
  /** One recovery surface, centered without history and compact beside cached messages. */
  runtimeNotice?: ReactNode
  /**
   * The same report at strip density, docked on the composer's top edge in
   * place of `runtimeNotice` once the conversation has history. Hosts that
   * pass one also pass `runtimeNotice` for the empty conversation.
   */
  runtimeStrip?: ReactNode
  /** Composer placeholder while `composerDisabled` (why sends are off). */
  composerDisabledPlaceholder?: string
  /**
   * Workflow-editor copilot wiring — forwarded to the `<Composer>` so `@`
   * opens a workflow node/edge picker. Only the workflow chat tab passes this.
   */
  workflowMention?: ComposerWorkflowMention
  /**
   * Resume the chat turn after the user approves a plan in the plan-approval
   * dock. Overrides the shared session-bound continuation when the host needs
   * additional context. Omitting this callback never removes the approval UI.
   */
  onResumeAfterPlanApproval?: (
    prompt: string,
    mode: import("@/components/agent/plan/plan-approval-card").PlanResumeMode,
    /** The in-session plan step the resumed turn runs, when it runs one. */
    planStep?: import("@/lib/agent/plan/turn-driver").PlanStepTurn
  ) => void | Promise<void>
  /**
   * "Keep planning" feedback channel: send `feedback` as a normal user turn
   * (session stays in plan mode). Optional — keep-planning works without it.
   */
  onSendPlanFeedback?: (feedback: string) => void | Promise<void>
  /**
   * The bound session's row is still being read (`useSessions().paneSessionsPending`).
   * While it is, `activeSession` being null means "not here yet", not "no
   * conversation": the pane keeps the conversation it was showing instead of
   * flashing the home surface (`useHeldPaneSession`).
   */
  sessionPending?: boolean
  /** Compact split-view entry action rendered in the focused pane header. */
  onSplitView?: () => void
  /** Compact split-view exit action rendered in the secondary pane header. */
  onExitSplit?: () => void
  /**
   * When false, the internal `<ChatHeader>` is omitted. The Inbox detail
   * panel uses this so its own `<ConversationHeader>` (mode + policy +
   * character chip) is the only header, avoiding duplicate chrome.
   * Defaults to true.
   */
  showHeader?: boolean
  /**
   * Surface-specific overrides for the empty/welcome state (heading, subtitle,
   * and starter cards). The workflow-editor chat tab uses this to swap the
   * generic dev-tool starters for workflow-specific flows.
   */
  emptyState?: EmptyStateOverride
  /**
   * What a shell adds to the welcome, since the Glance surfaces are not this
   * kernel's to import (ADR-0270 amendment A3). The mobile shell passes its
   * glance home (the modules pinned to the home screen, ADR-0225 §9) as
   * `quickActions`, drawn on the no-session rich welcome only: on the phone it
   * is what "rich" adds. The desktop shell passes its Glance `overview` and
   * the `summary` after the date, drawn on the rich welcome, the home and an
   * empty conversation alike.
   */
  welcomeExtras?: {
    quickActions?: ReactNode
    header?: ReactNode
    /** Drop the demoted "New chat" ghost under the hero composer. */
    hideNewChatAction?: boolean
    /** The rich desktop welcome's Glance overview. */
    overview?: ReactNode
    /** The rich desktop welcome's summary after the date. */
    summary?: readonly WelcomeSummaryPart[]
  }
}

/**
 * The "main pane" content of the desktop shell — header, message list,
 * composer, error/empty states. Owned by `<DesktopChatWorkspace>`, which
 * provides its layout. Blocking decisions and session-bound runtime actions
 * belong here so an embedded host cannot accidentally omit them.
 */
export function ChatPane(props: ChatPaneProps) {
  // Between a switch and the new row's read, render the conversation the pane
  // was already showing rather than nothing (see `useHeldPaneSession`).
  const held = useHeldPaneSession(
    props.activeSession,
    props.sessionId,
    props.sessionPending === true
  )
  // Said once the hold outlasts a glance (`useDeferredLoading`): a sweeping bar
  // across the top, and the held transcript dimmed so it does not read as the
  // conversation just picked. The dim is `!important` because the switch
  // settle leaves its final opacity inline on the same elements.
  const showSwitching = useDeferredLoading(held.held, { key: props.sessionId ?? null })
  return (
    <div
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 flex-col",
        "data-[pane-switching]:[&_[data-chat-settle-target]]:opacity-55!",
        "[&_[data-chat-settle-target]]:transition-opacity [&_[data-chat-settle-target]]:duration-150"
      )}
      data-pane-switching={held.held && showSwitching ? "" : undefined}
    >
      <ChatPaneContent
        {...(held.held ? heldPaneActions(props) : props)}
        activeSession={held.session}
        sessionId={held.sessionId}
      />
      {showSwitching ? <PaneSwitchingIndicator /> : null}
    </div>
  )
}

const refuseHeldSend = async (): Promise<boolean> => false
const ignoreHeldAction = async (): Promise<void> => {}

/**
 * A held pane draws the conversation it was showing, but the shell's
 * session-bound callbacks take no session id and are already bound to the one
 * being opened. Until that row arrives, a send from the held composer or an
 * action on the held transcript would land in the other conversation (F12).
 * The send is refused, so the composer keeps the draft; the other actions do
 * nothing. Optional callbacks stay absent where the host left them out, so no
 * affordance appears only for the hold.
 */
function heldPaneActions(props: ChatPaneProps): ChatPaneProps {
  const ignoreIfOffered = <T,>(action: T | undefined) =>
    action ? (ignoreHeldAction as unknown as T) : undefined
  return {
    ...props,
    onSend: refuseHeldSend,
    onStop: ignoreHeldAction,
    onRegenerate: ignoreHeldAction,
    onEditResend: ignoreHeldAction,
    onSteerNow: ignoreIfOffered(props.onSteerNow),
    onSteerFlush: ignoreIfOffered(props.onSteerFlush),
    onResumeInterrupted: ignoreIfOffered(props.onResumeInterrupted),
    onCompact: ignoreIfOffered(props.onCompact),
    onSetModel: ignoreIfOffered(props.onSetModel),
    onResetRuntime: ignoreIfOffered(props.onResetRuntime),
    onResumeAfterPlanApproval: ignoreIfOffered(props.onResumeAfterPlanApproval),
    onSendPlanFeedback: ignoreIfOffered(props.onSendPlanFeedback),
  }
}

function ChatPaneContent({
  activeSession,
  sessionId,
  sessionPending,
  onSend,
  onStop,
  onSteerNow,
  onSteerFlush,
  onRegenerate,
  onResumeInterrupted,
  onEditResend,
  onRewindFiles,
  onCompact,
  onSetModel,
  onResetRuntime,
  onCreate,
  onPickCharacter,
  onOpenSettings,
  newChatExecutionControls,
  welcomeContextBarSlot,
  welcomeComposerMore,
  welcomeNotices = false,
  welcomeRoomTeamId,
  composerRef,
  composerDisabled,
  runtimeNotice,
  runtimeStrip,
  composerDisabledPlaceholder,
  onResumeAfterPlanApproval,
  onSendPlanFeedback,
  onSplitView,
  onExitSplit,
  showHeader = true,
  emptyState,
  welcomeExtras,
  onHeroSend,
  heroRouting,
  workflowMention,
}: ChatPaneProps) {
  const tCopy = useTranslations("chat.copy")
  const tHistory = useTranslations("chat.history")
  const tConcurrent = useTranslations("chat.concurrent")
  const tInlineErr = useTranslations("chat.inlineError")
  const tEmpty = useTranslations("chat.empty")
  const tTools = useTranslations("desktop.menu.tools")
  const router = useRouter()
  // The pane is bound to its own session slice (defaulting to the focused
  // session) so a background pane reads + streams its own state independently.
  const boundId = sessionId ?? activeSession?.id ?? null
  // `chat.footer` contributions read which conversation the pane shows.
  const footerSlotContext = useMemo(() => ({ sessionId: boundId }), [boundId])
  const { runtime, ownsDecisions, resumePlan } = useChatPaneRuntime(boundId)
  const directSession = activeSession?.kind !== "team"
  const readOnlyRoom = !directSession && composerDisabled
  const resumeAfterPlanApproval = onResumeAfterPlanApproval ?? resumePlan
  const steerNow =
    onSteerNow ?? (directSession && boundId ? () => runtime.interruptAndSteer(boundId) : undefined)
  const steerFlush =
    onSteerFlush ?? (directSession && boundId ? () => runtime.flushSteer(boundId) : undefined)
  // Subscribe to a boolean, not the whole `messages` array: the empty/chat
  // layout swap and the focus/retry gates only care whether any message
  // exists. Streaming tokens mutate `messages` but not this boolean, so the
  // chrome (header, composer, footer) no longer re-renders per token — only
  // the inner `ChatMessages` subtree does.
  const hasMessages = useSessionHasMessages(boundId)
  const subscribeHistoryMode = useCallback(
    (listener: () => void) =>
      boundId ? subscribeSessionHistoryMode(boundId, listener) : () => undefined,
    [boundId]
  )
  const getHistoryMode = useCallback(() => getSessionHistoryMode(boundId), [boundId])
  const historyMode = useSyncExternalStore(subscribeHistoryMode, getHistoryMode, () => null)
  const isWebCompanionPane = !isTauri() && !isCapacitor() && hasWebCompanionTarget()
  const usesCompanionTranscript = historyMode === "timeline" && isWebCompanionPane
  // A long conversation shows its newest messages while the rest loads
  // (`lib/chat/history-preview.ts`); that already counts as history to show.
  const historyPreview = useHistoryPreview(boundId)
  const hasHistory = hasMessages || usesCompanionTranscript || historyPreview !== null
  // Snapshot each turn into the durable run-records table (Run Panel "second
  // clock") — runs regardless of whether the panel is expanded or rendered.
  useRunRecordPersistence(boundId)
  const status = useSessionStatus(boundId)
  const errorMessage = useSessionErrorMessage(boundId)
  const errorDiagnostic = useSessionErrorDiagnostic(boundId)
  const messagesLoading = useSessionMessagesLoading(boundId)
  const messagesLoadError = useSessionMessagesLoadError(boundId)
  const coldHistoryLoading = !hasHistory && messagesLoading && !messagesLoadError
  const showHistoryLoader = useDeferredLoading(coldHistoryLoading, { key: boundId })
  const showHistorySurface = coldHistoryLoading || showHistoryLoader
  // Gate docked decision rendering on whether `<Composer>` is actually mounted
  // below — when `!hasHistory && (messagesLoadError || showHistorySurface)`,
  // `composerEl` is omitted, so decisions must stay in modal fallback rather
  // than stranding a blocking approval or `ask_user` prompt.
  const composerSlotVisible =
    Boolean(activeSession && activeSession.kind !== "subagent") &&
    (hasHistory || (!messagesLoadError && !showHistorySurface))
  const canDockDecisions = Boolean(boundId && ownsDecisions && composerSlotVisible)
  useClaimSessionAskDock(boundId, canDockDecisions)
  const hasPendingDecision = useSessionHasPendingDecision(boundId)
  const atCapacity = useIsAtStreamCap(boundId)
  // The in-app preference as well as the OS hint: the swap below used to read
  // only the OS one, so turning motion off in Settings left it playing.
  const { reduce, durationScale } = useFlowMotion()
  // The loader / welcome ⇄ transcript swap: opacity with a short rise, on the
  // shared clock and the user's speed preference.
  const swapTransition = { duration: MOBILE_DURATION.fast * durationScale, ease: MOBILE_EASE }
  const isMobile = useIsMobile()
  // Inside the workspace's projection scope the summary opener leaves the
  // title bar and floats on the pane surface (`chat-surface-stage` below);
  // embedded hosts keep it on their own header row, so this stays scoped.
  const inScope = useTitleBarProjectionScope()

  // Split panes, Workflow Chat and Workbench can bind a session without
  // making it the global activeSessionId. Negotiate per mounted pane so those
  // production routes publish their own timeline/local mode. The history
  // module coalesces this with an active-session negotiation already in flight.
  useEffect(() => {
    if (!boundId || !isWebCompanionPane || historyMode !== null) return
    let cancelled = false
    void import("@/lib/tauri/transport-instance")
      .then(({ transport }) => hydrateSessionHistory(transport, boundId))
      .catch((error) => {
        if (cancelled) return
        useChatStore
          .getState()
          .setSessionMessagesLoadError(
            boundId,
            error instanceof Error ? error.message : String(error)
          )
      })
    return () => {
      cancelled = true
    }
  }, [boundId, historyMode, isWebCompanionPane])

  // ADR-0030 — surface the active character's exemplar prompts as quick-start
  // chips on the empty inline state. `useCharacter` resolves Dexie + overlay
  // characters; returns undefined for legacy/unset ids. On the welcome it is
  // the character the draft starts the conversation as (ADR-0270 §7).
  const activeCharacter = useCharacter(useComposerCharacterId(activeSession))
  const projectRoot = useEffectiveCwd(activeSession)
  // The dev-tool starters ("list the working directory", `git diff`, "run the
  // tests") need a directory AND a shell to run in. A phone with no paired host
  // has neither, and offering them there is offering a prompt that must fail.
  const canRunShell = useCapability("shell")
  const workspaceAvailable = projectRoot !== null && canRunShell
  const characterSamples = activeCharacter?.persona?.exemplarPrompts
  // A group chat's welcome offers @-examples addressed to its members: the
  // room the no-session welcome starts in, or this room conversation.
  const roomTeamId = activeSession
    ? activeSession.kind === "team"
      ? (activeSession.teamId ?? null)
      : null
    : (welcomeRoomTeamId ?? null)
  const roomMembers = useTeamMembers(roomTeamId)
  const roomMemberNames = useMemo(() => roomMembers.map((m) => m.name), [roomMembers])

  // The composer remounts when the layout swaps from the centered empty state
  // to the docked chat state (the two motion branches mount it at different
  // tree positions). We hold our own ref to the live instance — forwarding to
  // the optional external `composerRef` too — so we can restore keyboard focus
  // once the new instance has mounted (see `onExitComplete` below). Without
  // this, sending the first message of a session drops focus.
  const internalComposerRef = useRef<ComposerHandle | null>(null)
  const setComposerRef = useCallback(
    (node: ComposerHandle | null) => {
      internalComposerRef.current = node
      attachRef(composerRef, node)
    },
    [composerRef]
  )
  // The home's hero composer, which a picked starter fills.
  const heroComposerRef = useRef<ComposerHandle | null>(null)
  // A picked starter goes into the welcome's composer and is never sent
  // (ADR-0270 §6): the home's hero box, or an empty conversation's own.
  const fillWelcomeComposer = useCallback(
    (text: string) => {
      ;(activeSession ? internalComposerRef : heroComposerRef).current?.fill(text)
    },
    [activeSession]
  )

  // The welcome's notice (ADR-0270 amendment A1), on the home and in an empty
  // conversation of a pane that draws it: the queue's, or this pane's own
  // quota notice when it ranks higher. A first-run notice takes the starter
  // row; any other sits on the composer as a strip.
  const openWelcomeModelPicker = useCallback(() => {
    ;(activeSession ? internalComposerRef : heroComposerRef).current?.openModelPicker()
  }, [activeSession])
  const settingsLoaded = useSettingsStore((s) => s.loaded)
  // An active conversation is showing the empty welcome only after its history
  // read has settled with no messages and no load error; gating notices on this
  // avoids flashing welcome notices during cold Dexie reads.
  const sessionWelcomeReady =
    !hasHistory && !messagesLoadError && !showHistoryLoader && !coldHistoryLoading
  const quotaNotice = useWelcomeQuotaNotice({
    // History only counts inside a conversation: on the home the store can
    // still hold the last conversation's messages. Skip pending cold restores
    // and read-only subagent sessions that render no notice surface.
    enabled:
      welcomeNotices &&
      settingsLoaded &&
      (!activeSession ? !sessionPending : sessionWelcomeReady && activeSession.kind !== "subagent"),
    session: activeSession ?? null,
    // A group chat routes each turn by member (ADR-0270 §5).
    room: activeSession ? activeSession.kind === "team" : welcomeRoomTeamId !== undefined,
    onSwitchModel: openWelcomeModelPicker,
  })
  const queuedNotice = useCurrentWelcomeNotice(quotaNotice)
  const welcomeNotice = welcomeNotices ? queuedNotice : null
  const stripNotice = welcomeNotice && welcomeNotice.placement !== "starters" ? welcomeNotice : null
  const startersNotice =
    welcomeNotice?.placement === "starters" ? (
      // The composer's own column padding, so the cards share its side edges.
      <WelcomeNoticeChoiceCards notice={welcomeNotice} className="px-3 sm:px-5" />
    ) : undefined

  // After a swap that remounts the composer — the centered→docked swap inside
  // a conversation, or arriving in a conversation from home — pull focus back
  // to the new instance. Only when entering the chat layout (messages present),
  // not when returning to the empty welcome. Skip on mobile viewports:
  // programmatic focus opens the virtual keyboard, which is disruptive when
  // switching sessions from the nav sheet (the left drawer on mobile).
  // History can finish loading after the user has opened a summary or focused
  // another control. A delayed autofocus must not dismiss that popover or
  // steal an in-progress interaction.
  const restoreComposerFocus = () => {
    const focused = document.activeElement
    if (hasHistory && !isMobile && (!focused || focused === document.body)) {
      internalComposerRef.current?.focus()
    }
  }

  // Stable-identity wrappers (not plain useCallback): these three cross the
  // `MessageRenderer` memo comparator for EVERY mounted row. The upstream
  // `onRegenerate`/`onEditResend` props are rebuilt whenever the workspace
  // re-renders (each sessions-liveQuery refresh, i.e. several times per
  // agentic turn), and a dep-keyed useCallback would forward that identity
  // churn and re-reconcile the whole visible list at ~11ms/row.
  const handleCopySuccess = useStableCallback(() => {
    toast.success(tCopy("success"))
  })

  // ADR-0213 (D2): a turn the user starts here brings an archived
  // conversation back to the list. Every user-initiated turn this pane hands
  // its host counts, not only the composer: edit-and-resend, regenerate, the
  // error card's retry, plan feedback and a plan approval that resumes the run
  // are all the user writing into this conversation. Background writers (bots,
  // scheduler, connectors, workflow nodes) dispatch without the pane, so their
  // writes leave it archived. Only the row this pane is bound to qualifies: a
  // pane whose `activeSession` is some other row must not restore it.
  const restoreIfArchived = useUnarchiveOnUserTurn(
    activeSession && activeSession.id === boundId ? activeSession : null
  )

  // Every action below writes the transcript. While the pane still shows a
  // tail preview, the store holds no history at all, and a write built on it
  // would persist a transcript missing every older message — so each waits for
  // the full history first. Normally that is already over by the time a click
  // lands (`lib/chat/history-preview.ts`); when it is not, the composer says so
  // (`HistoryWaitStrip`) instead of sitting on the message without a word.
  const [historyWaits, setHistoryWaits] = useState(0)
  const afterFullHistory = useCallback(
    <T, C = undefined>(action: () => T, cancelled?: C) => {
      if (!getHistoryPreview(boundId)) return action()
      setHistoryWaits((count) => count + 1)
      return Promise.resolve(whenFullHistory(boundId, action, cancelled)).finally(() =>
        setHistoryWaits((count) => count - 1)
      )
    },
    [boundId]
  )
  const showHistoryWait = useDeferredLoading(historyWaits > 0, { key: boundId })
  const handleRegenerate = useStableCallback(
    (options?: import("@/hooks/chat/agent-chat-edit-regenerate").RegenerateOptions) => {
      restoreIfArchived()
      void afterFullHistory(() => onRegenerate(options))
    }
  )

  const handleEditResend = useStableCallback((id: string, newText: string) => {
    restoreIfArchived()
    void afterFullHistory(() => onEditResend(id, newText))
  })

  const handleResumeAfterPlanApproval = useStableCallback(
    (...args: Parameters<typeof resumeAfterPlanApproval>) => {
      restoreIfArchived()
      return afterFullHistory(() => resumeAfterPlanApproval(...args))
    }
  )

  const handleSendPlanFeedback = useStableCallback(async (feedback: string) => {
    restoreIfArchived()
    await afterFullHistory(() => (onSendPlanFeedback ?? onSend)(feedback))
  })

  const handleSend = useCallback(
    async (
      content: SendContent,
      manifest?: readonly AttachmentManifestEntry[],
      templateRun?: ChatTemplateRun | null,
      turnMetadata?: ComposerTurnMetadata
    ) => {
      if (readOnlyRoom) return false
      if (boundId) {
        const request = readOnboardingRequest(boundId)
        if (request && request.state !== "succeeded") {
          stageSessionSkillIds(boundId, [request.skillId])
          beginOnboardingRequestAttempt(boundId)
        }
      }
      // Sending here means what came before has been read (ADR-0177 batch 2).
      if (boundId) dropUnreadMarker(boundId)
      // Started, not awaited: the send never waits on (or fails with) the
      // restore, whose failure the archive hook toasts on its own.
      restoreIfArchived()
      try {
        const outcome = await afterFullHistory(
          () => onSend(content, manifest, templateRun, turnMetadata),
          false
        )
        if (outcome === false && boundId) {
          settleOnboardingProgress(failOnboardingRequest(boundId, "onboarding-dispatch-failed"))
        }
        return outcome
      } catch (error) {
        if (boundId) {
          settleOnboardingProgress(
            failOnboardingRequest(
              boundId,
              error instanceof Error ? error.message : "onboarding-dispatch-failed"
            )
          )
        }
        throw error
      }
    },
    [afterFullHistory, boundId, onSend, readOnlyRoom, restoreIfArchived]
  )

  // Stable handlers for the memoized Composer. Inline arrows here gave it new
  // props on every pane render, which re-rendered the whole Composer and its
  // toolbar for a pane change that was none of theirs.
  const composerStartNewSession = useStableCallback(() => onCreate())
  const composerOpenSettings = useStableCallback((...args: Parameters<typeof onOpenSettings>) =>
    onOpenSettings(...args)
  )
  const composerStop = useStableCallback(() => void onStop())
  const runSteerNow = useStableCallback(() => void steerNow?.())
  const runSteerFlush = useStableCallback(() => void steerFlush?.())
  const hasSteerNow = steerNow !== undefined
  const hasSteerFlush = steerFlush !== undefined
  const conversationKey = activeSession?.platformBinding?.conversationKey
  // The live run strip (timer / tool count / steer queue). Docked onto the
  // composer's top edge by the composer itself so it reads as part of the input
  // card; interrupting is the composer's own Stop button (and Esc), not a tap
  // on the strip. Self-hides when idle with no queue and nothing to replay.
  // Memoized with its inputs: an element built in render is a new prop each
  // time, which is all it took to defeat the Composer's memo.
  const composerRunStatus = useMemo(() => {
    const bar = (
      <RunStatusBar
        sessionId={boundId}
        conversationKey={conversationKey}
        onSteerNow={hasSteerNow ? runSteerNow : undefined}
        onSteerFlush={hasSteerFlush ? runSteerFlush : undefined}
      />
    )
    return runtimeStrip || showHistoryWait ? (
      <>
        {runtimeStrip}
        {showHistoryWait ? <HistoryWaitStrip /> : null}
        {bar}
      </>
    ) : (
      bar
    )
  }, [
    boundId,
    conversationKey,
    hasSteerFlush,
    hasSteerNow,
    runSteerFlush,
    runSteerNow,
    runtimeStrip,
    showHistoryWait,
  ])

  const pendingDispatchRef = useRef<string | null>(null)
  useEffect(() => {
    if (
      readOnlyRoom ||
      !boundId ||
      status !== "idle" ||
      messagesLoading ||
      activeSession?.kind === "subagent"
    ) {
      return
    }
    const pendingPrompt = peekPendingChatPrompt(boundId)
    if (!pendingPrompt) return
    if (!hasNoLeakingPii(pendingPrompt.prompt)) {
      acknowledgePendingChatPrompt(boundId, pendingPrompt.id)
      settleOnboardingProgress(failOnboardingRequest(boundId, "pending-prompt-pii-blocked"))
      toast.error(tInlineErr("pendingPromptPiiBlocked"))
      return
    }
    if (pendingDispatchRef.current === pendingPrompt.id) return
    pendingDispatchRef.current = pendingPrompt.id

    // A reload can land between the durable user-message write and clearing
    // the handoff. Check the transcript first so the fixed prompt is never
    // replayed merely because navigation interrupted the acknowledgement.
    void listMessages(boundId)
      .then((persisted) => {
        const request = readOnboardingRequest(boundId)
        // Transcript evidence, not the onboarding record, is what proves the
        // prompt already went out. A non-onboarding handoff has no record, and
        // gating the check on one let a reload between the durable write and
        // the acknowledgement resend the prompt on every launch until the TTL.
        if (hasPersistedPromptMessage(pendingPrompt.prompt, persisted)) {
          acknowledgePendingChatPrompt(boundId, pendingPrompt.id)
          if (request) {
            settleOnboardingProgress(reconcileOnboardingRequestMessages(boundId, persisted))
          }
          return
        }
        stageSessionSkillIds(boundId, pendingPrompt.skillIds)
        return handleSend(pendingPrompt.prompt).then((outcome) => {
          if (outcome === false) {
            if (request) acknowledgePendingChatPrompt(boundId, pendingPrompt.id)
            else pendingDispatchRef.current = null
            return
          }
          // Legacy/non-onboarding handoffs have no transcript state machine;
          // their sender promise remains the dispatch acknowledgement.
          if (!request) acknowledgePendingChatPrompt(boundId, pendingPrompt.id)
        })
      })
      .catch((error) => {
        const request = readOnboardingRequest(boundId)
        if (!request) {
          // A legacy handoff has no terminal request state to surface. Release
          // the in-memory guard so the durable record can be retried after the
          // next relevant idle/loading transition.
          pendingDispatchRef.current = null
          return
        }

        if (request.state !== "failed") {
          settleOnboardingProgress(
            failOnboardingRequest(
              boundId,
              error instanceof Error ? error.message : "onboarding-dispatch-failed"
            )
          )
        }
        // Onboarding failures are terminal and visible in progress state. Do
        // not retain a 24-hour handoff that would resend after the next reload.
        acknowledgePendingChatPrompt(boundId, pendingPrompt.id)
      })
  }, [activeSession?.kind, boundId, handleSend, messagesLoading, readOnlyRoom, status, tInlineErr])

  const handleRetry = useCallback(async () => {
    if (boundId) useChatStore.getState().setSessionError(boundId, null)
    restoreIfArchived()
    await afterFullHistory(() => onRegenerate())
  }, [afterFullHistory, onRegenerate, boundId, restoreIfArchived])

  const handleResumeInterrupted = useMemo(
    () =>
      onResumeInterrupted
        ? async () => {
            restoreIfArchived()
            await afterFullHistory(() => onResumeInterrupted())
          }
        : undefined,
    [afterFullHistory, onResumeInterrupted, restoreIfArchived]
  )

  // Re-trigger the Dexie history load after a load failure.
  const handleRetryLoad = useCallback(() => {
    if (boundId) useChatStore.getState().requestSessionMessagesReload(boundId)
  }, [boundId])

  // Welcome-section dismissals (`AppSettings.welcomeHidden`) — the ✕ on a
  // section header persists the flag; Settings → General → Personalization
  // offers the "restore hidden sections" escape hatch.
  const welcomeHidden = useSettingsStore((s) => s.settings?.welcomeHidden)
  const handleDismissSection = useCallback((section: WelcomeSection) => {
    const { settings, save } = useSettingsStore.getState()
    void save({ welcomeHidden: { ...settings?.welcomeHidden, [section]: true } })
  }, [])

  // Welcome personalization: one stored density on every shell (ADR-0270 §6,
  // §12), minimal unless the reader chose rich, with the two-state switch on
  // the welcome. Rich adds the summary and the Glance overview on the desktop
  // (`welcomeExtras.summary`, `.overview`) and the Glance home on the phone
  // (`welcomeExtras.quickActions`). Whether this is the phone shell is a
  // layout question, not a runtime one: a 375px browser
  // window renders the same `AppShellMobile` (`app/(app)/page.tsx` picks the
  // shell off `useCompactLayout`; see `hooks/ui/use-compact-layout.ts`).
  const compactLayout = useCompactLayout()
  const isMobileShell = usePlatform() === "mobile" || compactLayout
  const storedWelcomeStyle = useSettingsStore((s) => s.settings?.welcomeStyle)
  const userName = useSettingsStore((s) => s.settings?.userName)
  const customHints = useSettingsStore((s) => s.settings?.welcomeHints)
  // The shell activates the new session before it appends the first message.
  // That transient empty transcript must not start another utility turn.
  const [heroSending, setHeroSending] = useState(false)
  const sendHero = useCallback(
    async (...args: Parameters<NonNullable<ChatPaneProps["onHeroSend"]>>) => {
      setHeroSending(true)
      try {
        return await onHeroSend?.(...args)
      } finally {
        setHeroSending(false)
      }
    },
    [onHeroSend]
  )
  const heroSend = !emptyState && onHeroSend ? sendHero : undefined
  const heroComposer = heroSend !== undefined
  const canUseAiStarters = activeSession
    ? activeSession.id === boundId &&
      composerSlotVisible &&
      sessionWelcomeReady &&
      (!isWebCompanionPane || historyMode !== null) &&
      status === "idle" &&
      !startersNotice
    : !boundId && heroComposer && !customHints?.some((hint) => hint.trim())
  const aiStarters = useStarterSuggestions(
    activeSession,
    canUseAiStarters &&
      settingsLoaded &&
      !sessionPending &&
      !runtimeNotice &&
      !composerDisabled &&
      !heroSending,
    { name: activeCharacter?.name, description: activeCharacter?.description }
  )
  const welcomeStyle: WelcomeStyle = storedWelcomeStyle ?? "minimal"
  const handleToggleWelcomeStyle = useCallback((next: WelcomeStyle) => {
    void useSettingsStore.getState().save({ welcomeStyle: next })
  }, [])

  // Typewriter hints inside the hero composer. The user's own list (Settings →
  // Appearance → Personalization) replaces the generated pool entirely — a
  // custom list that still mixed in generic prompts would read as noise the
  // user explicitly removed. Otherwise: AI starters and character exemplars
  // first (they personalise), then the curated hint list, with the starters
  // the welcome offers here (coding or general, the modules' among them) as
  // the floor so the carousel never runs empty.
  // Starters a setting can switch off (artifacts' needs agent authoring): the
  // ones whose setting reads `false` now, for `useWelcomeStarters` to leave out.
  const starterSettingPaths = useMemo(() => welcomeStarterSettingPaths(), [])
  const starterSettingsOff = useSettingsStore(
    useShallow((s) => starterSettingPaths.filter((path) => settingReadsOff(s.settings, path)))
  )
  const welcomeStarters = useWelcomeStarters(workspaceAvailable, starterSettingsOff)
  const heroHints = useMemo(() => {
    const custom = (customHints ?? []).map((p) => p.trim()).filter((p) => p.length > 0)
    if (custom.length > 0) return Array.from(new Set(custom)).slice(0, 10)
    const dynamic = [...(aiStarters ?? []), ...(characterSamples ?? [])]
    // h1–h6 are about "this repo" (changes, tests, changelog, staged diff,
    // code review, retries in the code); h7/h8 are not.
    const curated = Array.from({ length: 8 }, (_, i) => i + 1)
      .filter((n) => workspaceAvailable || !WORKSPACE_HINT_NUMBERS.has(n))
      .map((n) => tEmpty(`hints.h${n}`))
    // The same list `EmptyChatState` offers: the coding starters drive a shell
    // in the working directory, the general ones need none.
    const samples = welcomeStarters.map((starter) => starter.prompt)
    return Array.from(
      new Set([...dynamic, ...curated, ...samples].map((p) => p.trim()).filter((p) => p.length > 0))
    ).slice(0, 10)
  }, [aiStarters, characterSamples, customHints, tEmpty, welcomeStarters, workspaceAvailable])

  // The desktop shell's summary and Glance overview (ADR-0270 amendment A3),
  // only on the generic chat welcome and only in the rich style: "minimal" is
  // the bare launcher. Surfaces that replace the welcome copy entirely (the
  // workflow-editor chat tab passes `emptyState`) get their own framing and
  // would read as off-topic with them.
  const richWelcome = !emptyState && welcomeStyle === "rich"
  const welcomeOverview = richWelcome ? welcomeExtras?.overview : undefined
  const welcomeSummary = richWelcome ? welcomeExtras?.summary : undefined
  // The `welcome.section` plugin point (ADR-0270 amendment A5) closes the
  // shells' own rich welcome: the desktop and phone shells pass
  // `welcomeExtras`, an embedded pane (the agent builder's test chat, a
  // workbench chat) passes none and gets no plugin sections.
  const welcomePluginSection = richWelcome && welcomeExtras !== undefined

  // Every surface this pane can show goes through one `ChatSurfaceTransition`
  // at the same tree position, so moving between them — home, notice,
  // conversation, or one conversation to the next — animates instead of
  // cutting (see `components/chat/motion/chat-surface-transition.tsx`).
  const surfaceSessionId = activeSession?.id ?? null

  // A surface with no header still offers the folded conversation list.
  const listControls = showHeader ? <CollapsedListControls floating /> : null

  if (runtimeNotice && (!activeSession || !hasHistory)) {
    return (
      <ChatSurfaceTransition
        surface="notice"
        sessionId={surfaceSessionId}
        onExitComplete={restoreComposerFocus}
      >
        {showHeader && activeSession && (
          <ChatHeader session={activeSession} onSplitView={onSplitView} onExitSplit={onExitSplit} />
        )}
        {activeSession ? null : listControls}
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <div className="w-full max-w-md">{runtimeNotice}</div>
        </div>
      </ChatSurfaceTransition>
    )
  }

  if (!activeSession && sessionPending && boundId) {
    // A conversation is on its way but there is none to hold (a cold start on
    // a restored session). Stay on the conversation surface, empty, so its
    // content simply appears when the row lands instead of the home surface
    // flashing first and animating away.
    return (
      <ChatSurfaceTransition
        surface="conversation"
        sessionId={boundId}
        onExitComplete={restoreComposerFocus}
      >
        {listControls}
        <div className="min-h-0 flex-1" aria-busy="true" data-testid="chat-pane-session-pending" />
      </ChatSurfaceTransition>
    )
  }

  if (!activeSession) {
    return (
      <ChatSurfaceTransition surface="home" sessionId={null} onExitComplete={restoreComposerFocus}>
        {/* Modules' notice sources, while the welcome is on screen. */}
        {welcomeNotices ? <ModuleWelcomeNoticeSources /> : null}
        {listControls}
        <EmptyChatState
          onCreate={onCreate}
          onUseSample={fillWelcomeComposer}
          override={emptyState}
          // Starters fill the hero composer, so with none there is nothing
          // for them to do.
          hideSamples={!heroComposer}
          roomMembers={heroComposer ? roomMemberNames : undefined}
          // The examples of the character the welcome draft starts as
          // (ADR-0270 §7), ahead of the built-in starters.
          characterSamples={characterSamples}
          starters={welcomeStarters}
          hideCreateAction={welcomeExtras?.hideNewChatAction}
          headerExtraSlot={welcomeExtras?.header}
          quickActionsSlot={welcomeStyle === "rich" ? welcomeExtras?.quickActions : undefined}
          executionControlsSlot={newChatExecutionControls}
          startersNoticeSlot={heroComposer ? startersNotice : undefined}
          overviewSlot={welcomeOverview}
          summary={welcomeSummary}
          pluginSection={welcomePluginSection}
          hiddenSections={welcomeHidden}
          onDismissSection={handleDismissSection}
          // These three were declared on `EmptyChatState` and rendered a style
          // toggle, but no production caller ever passed them — so the name typed
          // into Settings → Personalization was written and never read, and the
          // page was permanently `rich`. Wiring them is a prerequisite here: the
          // hero has to know which density it is laying out.
          welcomeStyle={welcomeStyle}
          userName={userName}
          onToggleStyle={handleToggleWelcomeStyle}
          // A phone keeps the composer where every conversation has it: at the
          // bottom, in thumb reach, so the first send moves nothing.
          composerDock={isMobileShell}
          // The real composer, not a lookalike — so a first message carries
          // attachments, slash commands and @-mentions like any other turn.
          // `onHeroSend` creates the session, then sends into it.
          composerSlot={
            heroSend ? (
              <div className="flex w-full flex-col" data-ctxbar-scope>
                {/* Context bar fused onto the hero composer's top edge, wrapped
                  in the same reading-column geometry (`max-w-[52rem]` +
                  `px-3 sm:px-5`) the Composer applies inside itself, so the
                  strip shares the card's exact side edges. `data-ctxbar-scope`
                  on the parent is the hook the strip's scoped CSS targets. */}
                {welcomeRoomTeamId ? <WelcomeRoomScope teamId={welcomeRoomTeamId} /> : null}
                {/* The notice strip is the fused unit's top edge, above the
                  context bar, in the same column geometry. */}
                <WelcomeNoticeStripSlot
                  notice={stripNotice}
                  className="mx-auto w-full max-w-[52rem] px-3 sm:px-5"
                />
                {welcomeContextBarSlot ? (
                  <div className="mx-auto w-full max-w-[52rem] px-3 sm:px-5">
                    {welcomeContextBarSlot}
                  </div>
                ) : null}
                <Composer
                  ref={heroComposerRef}
                  placement={isMobileShell ? "docked" : "hero"}
                  // The mono `dense` box is the desktop welcome's look. A phone
                  // keeps the one composer it uses in every conversation, so the
                  // box does not change style between the home and the chat.
                  {...(isMobileShell ? {} : { defaultSkin: "dense" as const })}
                  placeholderHints={heroHints}
                  session={null}
                  onStartNewSession={composerStartNewSession}
                  onOpenSettings={composerOpenSettings}
                  onSend={heroSend}
                  onStop={composerStop}
                  disabled={composerDisabled}
                  welcomeNotice={welcomeNotice}
                  welcomeMore={welcomeComposerMore ?? NO_MORE_ITEMS}
                  routing={heroRouting}
                  // A group chat routes each turn by member (ADR-0270 §5).
                  engineHidden={welcomeRoomTeamId !== undefined}
                />
              </div>
            ) : undefined
          }
        />
      </ChatSurfaceTransition>
    )
  }

  // One composer instance, always docked at the bottom — below the welcome
  // content (no messages yet) or below the message list once the conversation
  // starts. It remounts across that branch swap; `setComposerRef` re-attaches
  // our ref (and the external one) to the new instance, and `onExitComplete`
  // restores focus to it so the first send doesn't drop the keyboard.
  //
  // `subagent` sessions (ADR-0062) are read-only imported inner transcripts —
  // no composer at all (they have no continuation path).
  const decisionDeck =
    canDockDecisions && boundId && hasPendingDecision ? (
      <SessionDecisionDock sessionId={boundId} respondToApproval={runtime.respondToApproval} />
    ) : undefined

  const composerCore =
    activeSession?.kind === "subagent" ? null : (
      // Dev-only Profiler; the chat-surface benchmark counts Composer commits
      // per keystroke from its measures. Production renders the Composer bare.
      <PerfBoundary id="chat:composer">
        <Composer
          ref={setComposerRef}
          session={activeSession}
          onStartNewSession={composerStartNewSession}
          onOpenSettings={composerOpenSettings}
          onSend={handleSend}
          onStop={composerStop}
          // The send menu's "Stop and send": the run panel's Interrupt & send,
          // after the message has joined the queue (audit F05).
          {...(steerNow ? { onStopAndSend: steerNow } : {})}
          {...(handleResumeInterrupted ? { onResumeInterrupted: handleResumeInterrupted } : {})}
          status={status}
          // Platform delivery does not consume an AI stream slot. For local chat,
          // the concurrent-stream cap blocks the composer (this pane isn't
          // one of the streamers, so there is nothing to steer). Awaiting approval
          // stays writable on purpose: that is exactly when the user wants to say
          // "don't use that tool, do it another way", and `send` already routes a
          // message in that state into the steer queue rather than a new turn.
          disabled={(atCapacity && !activeSession.platformBinding) || composerDisabled}
          // An empty conversation is the welcome too (ADR-0270 §8, A1).
          // A missing-model notice still replaces the model chip on active
          // conversations with history so zero-provider devices never show a
          // fake Claude default chip.
          welcomeNotice={sessionWelcomeReady ? welcomeNotice : null}
          {...(welcomeNotice?.model && !showHistoryLoader && !coldHistoryLoading
            ? { modelNotice: welcomeNotice }
            : {})}
          disabledPlaceholder={composerDisabled ? composerDisabledPlaceholder : undefined}
          workflowMention={workflowMention}
          runStatus={composerRunStatus}
          decisionDeck={decisionDeck}
        />
      </PerfBoundary>
    )
  // An empty conversation's composer carries the welcome's notice strip as its
  // top edge, the way the home's does (ADR-0270 A1); `data-ctxbar-scope` is
  // the hook the strip's scoped repairs target. A pane that draws the notices
  // always wraps its composer, so the strip coming or going (a model just
  // connected) never remounts the Composer under the user's cursor.
  const composerEl =
    composerCore && welcomeNotices ? (
      <div className="flex w-full shrink-0 flex-col" data-ctxbar-scope>
        <WelcomeNoticeStripSlot
          notice={sessionWelcomeReady ? stripNotice : null}
          className="mx-auto w-full max-w-[52rem] px-3 sm:px-5"
        />
        {composerCore}
      </div>
    ) : (
      composerCore
    )

  // Router + Fusion progress, pinned directly above the composer. Self-hides
  // when no fusion turn is running.
  const runStatusEl = (
    <ChatColumn>
      <RouterFusionProgressCard sessionId={boundId} />
    </ChatColumn>
  )
  const supportPanel = isSupportAgentId(activeSession.characterId) ? (
    <ChatColumn className="mb-2">
      <SupportAgentPanel sessionId={boundId} />
    </ChatColumn>
  ) : null

  // Error banner + footer plugin slot — identical in both layouts, sitting
  // just above the composer. Only one layout branch mounts at a time.
  const errorAndFooter = (
    <>
      {atCapacity && !activeSession.platformBinding && (
        <ChatColumn className="mb-1">
          <div
            role="status"
            className="flex items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-1.5 text-xs text-warning-ink"
          >
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
            <span>{tConcurrent("overCapacity", { max: 3 })}</span>
          </div>
        </ChatColumn>
      )}
      {/* Structured failures render the shared card, which derives its label,
          hint and buttons from the diagnostic's code. The string branch below
          is the fallback for producers not yet migrated. */}
      {errorDiagnostic ? (
        <ChatColumn className="mt-2">
          <DiagnosticCard
            diagnostic={errorDiagnostic}
            // Every kind this surface can genuinely serve. An action with no
            // handler is DROPPED rather than rendered dead
            // (`diagnostic-actions.tsx`), so a short map does not degrade
            // gracefully — it silently removes the button the registry ordered.
            // `view-logs` alone is prescribed by 18 of the codes.
            handlers={{
              ...(hasHistory && !readOnlyRoom ? { retry: () => void handleRetry() } : {}),
              "open-settings": (action) => {
                const section =
                  action.kind === "open-settings"
                    ? (action.section as SettingsSectionId)
                    : "providers"
                // A failure that names its provider (bad key, not set up)
                // opens on that provider, not on whichever row was last open.
                const providerId = errorDiagnostic.meta?.providerId
                onOpenSettings(
                  section,
                  section === "ai-connections" && providerId
                    ? { [PROVIDER_SETTINGS_PARAM]: providerId }
                    : undefined
                )
              },
              "view-logs": () => router.push("/logs"),
              // The same stop the composer offers. Reached from here because a
              // `turnSilent` warning is precisely the case where the composer's
              // stop button is on screen and the user cannot tell whether it
              // will do anything.
              "interrupt-turn": () => void onStop(),
              "reload-app": () => window.location.reload(),
              "restart-sidecar": () => {
                void import("@/lib/native/local-runtime")
                  .then(({ restartSidecar }) => restartSidecar())
                  .then(
                    () => toast.success(tTools("sidecarRestartToastDone")),
                    (error: unknown) =>
                      toast.error(
                        tTools("sidecarRestartToastFail", {
                          message: error instanceof Error ? error.message : String(error),
                        })
                      )
                  )
              },
            }}
            onDismiss={() => boundId && useChatStore.getState().setSessionError(boundId, null)}
          />
        </ChatColumn>
      ) : (
        errorMessage && (
          <ChatColumn className="mt-2">
            <InlineError
              message={errorMessage}
              onRetry={hasHistory && !readOnlyRoom ? handleRetry : undefined}
              onOpenSettings={() => onOpenSettings("providers")}
              onDismiss={() => boundId && useChatStore.getState().setSessionError(boundId, null)}
            />
          </ChatColumn>
        )
      )}
      {/* ADR-0237 — after a failure of the agent's own conduct, offer to
          improve its harness on the request that failed (or show the run
          that already does). Renders nothing for any other failure. */}
      {boundId && isHarnessFailure(errorDiagnostic) ? (
        <ChatColumn className="mt-2">
          <HarnessFailureOffer
            sessionId={boundId}
            agent={activeCharacter}
            diagnostic={errorDiagnostic}
            {...(activeSession?.projectId ? { projectId: activeSession.projectId } : {})}
            workingDirectory={projectRoot}
          />
        </ChatColumn>
      ) : null}
      <ChatColumn>
        <PluginExtensionSlot
          point="chat.footer"
          className="flex items-center justify-center gap-2 empty:hidden"
          context={footerSlotContext}
        />
      </ChatColumn>
    </>
  )

  return (
    <ChatSurfaceTransition
      surface="conversation"
      sessionId={surfaceSessionId}
      onExitComplete={restoreComposerFocus}
    >
      {showHeader && (
        <ChatHeader session={activeSession} onSplitView={onSplitView} onExitSplit={onExitSplit} />
      )}
      {boundId && ownsDecisions && (
        <ChatSessionGates
          sessionId={boundId}
          respondToApproval={runtime.respondToApproval}
          presentation={canDockDecisions ? "dock" : "modal"}
        />
      )}
      {activeSession?.platformBinding && (
        <PlatformConversationContext
          session={activeSession}
          showHeader={!showHeader}
          activityInComposer={activeSession.kind !== "subagent"}
        />
      )}
      {/* The summary sidebar docks as a real flex sibling beside the chat
          column when the right Context Workbench is collapsed (`O4`), yielding
          back to the header popover card whenever the Workbench opens or on
          narrow panes. */}
      <div
        className="relative flex min-h-0 flex-1 flex-row overflow-hidden"
        data-slot="chat-surface-stage"
      >
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {runtimeNotice && !runtimeStrip && (
            <ChatColumn className="mt-3">{runtimeNotice}</ChatColumn>
          )}
          {/* ADR-0030 — surfaces a destructive Alert when session.characterId
          no longer resolves (plugin disabled, local pack deleted). Renders
          nothing when the character resolves or the id is a plain Dexie
          row that's simply missing. */}
          <ChatColumn className="mt-2">
            <CharacterMissingBanner
              characterId={activeSession.characterId}
              onPickAnother={onPickCharacter ?? onCreate}
            />
          </ChatColumn>
          {/* ADR-0123 — read-only subagent transcripts have no composer, so a
          work-submission notice falls back to the top banner stack. Ordinary
          chat panes mount WorkSubmissionNotice flush inside Composer's upper deck. */}
          {activeSession.kind === "subagent" ? (
            <ChatColumn className="mt-2">
              <WorkSubmissionNotice
                sessionId={activeSession.id}
                {...(handleResumeInterrupted ? { onResume: handleResumeInterrupted } : {})}
              />
            </ChatColumn>
          ) : null}
          {/* ADR-0204 — a paused project's coordinator and threads refuse sends;
          this says why and offers Resume. Nothing while the project runs. */}
          {activeSession.projectRole && activeSession.projectId ? (
            <ChatColumn className="mt-2">
              <ProjectPausedBanner projectId={activeSession.projectId} />
            </ChatColumn>
          ) : null}
          {/* ADR-0213 — an open archived conversation says so and offers
          Unarchive. Not for an imported subagent transcript (ADR-0062): it is
          a read-only inner transcript, not a conversation in the list. */}
          {activeSession.archivedAt != null && activeSession.kind !== "subagent" ? (
            <ChatColumn className="mt-2">
              <ArchivedConversationBanner session={activeSession} />
            </ChatColumn>
          ) : null}
          {/* ADR-0103 / ADR-0224 A11c — a conversation that moved to another
          device says where, and brings back the work its code got there. */}
          {activeSession.handoffLock?.state === "committed" ? (
            <ChatColumn className="mt-2">
              <HandedOffBanner session={activeSession} />
            </ChatColumn>
          ) : null}
          <ExternalAgentSessionPanel
            sessionId={activeSession.id}
            externalSession={externalPanelLink(activeSession.engineSession)}
            onExecuteCommand={async (command) => {
              await handleSend(command)
            }}
          />
          {/* The surface swap (loader / welcome ⇄ transcript) is a crossfade IN
          PLACE, not a reflow. `popLayout` lifts the exiting branch out of the
          flex column for the duration of its exit, so the entering branch owns
          the full height from its very first frame. Under `sync` both `flex-1`
          branches shared the column during the exit, which halved the pane —
          history mounted in the lower half and then snapped to full height when
          the exit finished (messages "appearing in the middle, then at the
          top"). This wrapper is the positioned offset parent that popLayout
          pins the exiting branch against; keep it `relative`. */}
          <div className="relative flex min-h-0 flex-1 flex-col" data-slot="chat-transcript-stage">
            {boundId && !hasHistory && !showHistorySurface && !messagesLoadError && (
              <ChatSwitchCommit sessionId={boundId} />
            )}
            <AnimatePresence mode="popLayout" initial={false} onExitComplete={restoreComposerFocus}>
              {showHistorySurface || !hasHistory ? (
                <motion.div
                  key="empty"
                  className="flex min-h-0 flex-1 flex-col"
                  // Both surfaces share one motion vocabulary — content rises in
                  // (y 8 → 0) and lifts away (y 0 → -6) — so the eye tracks a
                  // single upward handoff instead of two unrelated animations.
                  // `initial` only fires when this branch REPLACES the transcript
                  // (new session / cleared history); the presence root's
                  // `initial={false}` keeps the first mount static.
                  initial={reduce ? false : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduce ? undefined : { opacity: 0, y: -4 }}
                  transition={swapTransition}
                >
                  {/* What a conversation switch settles (see ChatSurfaceTransition):
                    the content, never the composer docked below it. */}
                  <div
                    className="flex min-h-0 flex-1 flex-col"
                    {...{ [CHAT_SETTLE_TARGET_ATTRIBUTE]: "" }}
                  >
                    {messagesLoadError && !hasHistory ? (
                      // History load failed — surface it with a retry instead of the
                      // welcome layout, which would read as silently lost history.
                      <div
                        role="alert"
                        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
                      >
                        <AlertTriangle className="size-8 text-destructive" aria-hidden />
                        <p className="text-sm text-muted-foreground">{tHistory("loadError")}</p>
                        <Button variant="outline" size="sm" onClick={handleRetryLoad}>
                          {tHistory("retry")}
                        </Button>
                      </div>
                    ) : showHistoryLoader ? (
                      <HistoryLoadingIndicator label={tHistory("loading")} />
                    ) : coldHistoryLoading ? (
                      // Keep fast Dexie reads visually quiet. If the wait crosses the
                      // anti-flicker threshold, the animated indicator replaces this.
                      <div className="min-h-0 flex-1" aria-busy="true" />
                    ) : (
                      // The same welcome as the home (ADR-0270 §6), without a
                      // composer of its own: this conversation's composer sits
                      // below, and it already exists, so no New chat action.
                      <EmptyChatState
                        onCreate={onCreate}
                        onUseSample={fillWelcomeComposer}
                        hideCreateAction
                        hideSamples={!composerCore}
                        startersNoticeSlot={composerCore ? startersNotice : undefined}
                        characterSamples={characterSamples}
                        roomMembers={roomMemberNames}
                        aiSamples={aiStarters}
                        override={emptyState}
                        starters={welcomeStarters}
                        overviewSlot={welcomeOverview}
                        summary={welcomeSummary}
                        pluginSection={welcomePluginSection}
                        hiddenSections={welcomeHidden}
                        onDismissSection={handleDismissSection}
                        // Same density, toggle and name as the no-session welcome.
                        welcomeStyle={welcomeStyle}
                        onToggleStyle={handleToggleWelcomeStyle}
                        userName={userName}
                      />
                    )}
                  </div>
                </motion.div>
              ) : (
                <motion.div
                  key="chat"
                  className="flex min-h-0 flex-1 flex-col"
                  initial={reduce ? false : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={swapTransition}
                >
                  <div
                    className="relative flex min-h-0 flex-1 flex-col"
                    data-computer-use-pip-host
                    {...{ [CHAT_SETTLE_TARGET_ATTRIBUTE]: "" }}
                  >
                    {messagesLoadError && isWebCompanionPane && !usesCompanionTranscript && (
                      <div
                        role="status"
                        data-testid="companion-cached-history-banner"
                        className="flex items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-200"
                      >
                        <span>{tHistory("cachedOfflineNotice")}</span>
                        <Button variant="outline" size="sm" onClick={handleRetryLoad}>
                          {tHistory("retry")}
                        </Button>
                      </div>
                    )}
                    {/* A pending renderer must not acknowledge a committed switch. */}
                    <Suspense fallback={<HistoryLoadingIndicator label={tHistory("loading")} />}>
                      {boundId && !messagesLoadError && <ChatSwitchCommit sessionId={boundId} />}
                      <ChatMessages
                        sessionId={boundId}
                        messageDisplayOverride={activeSession?.messageDisplayOverride}
                        directCharacter={activeCharacter ?? null}
                        projectRoot={projectRoot}
                        onCopy={handleCopySuccess}
                        onRegenerate={
                          activeSession.platformBinding || readOnlyRoom
                            ? undefined
                            : handleRegenerate
                        }
                        onEditResend={
                          activeSession.platformBinding || readOnlyRoom
                            ? undefined
                            : handleEditResend
                        }
                        onRewindFiles={
                          onRewindFiles ?? (directSession ? runtime.rewindFiles : undefined)
                        }
                        useCompanionTranscript={usesCompanionTranscript}
                      />
                    </Suspense>
                    {boundId && <ComputerUsePictureInPicture sessionId={boundId} />}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
          {/* Docked outside AnimatePresence so the empty→chat transition on the
            first archived turn (including Live Voice turns, AV13) never unmounts
            the Composer or an active call dialog. */}
          {errorAndFooter}
          {hasHistory && !showHistorySurface && boundId && ownsDecisions && directSession && (
            <ChatColumn>
              <PlanApprovalDock
                sessionId={boundId}
                session={activeSession}
                onResume={handleResumeAfterPlanApproval}
                onSendPlanFeedback={handleSendPlanFeedback}
              />
            </ChatColumn>
          )}
          {hasHistory && !showHistorySurface && boundId && (
            <ChatColumn>
              <PlanHaltDock sessionId={boundId} />
            </ChatColumn>
          )}
          {supportPanel}
          {/* Modules' notice sources, while this conversation is still the welcome. */}
          {welcomeNotices && sessionWelcomeReady && composerCore !== null ? (
            <ModuleWelcomeNoticeSources />
          ) : null}
          {hasHistory && !showHistorySurface && runStatusEl}
          {(hasHistory || (!messagesLoadError && !showHistorySurface)) &&
            (boundId ? (
              <ChatScopeProvider
                sessionId={boundId}
                // Compacting and resetting rewrite the transcript, so they
                // wait for the full history like a send does.
                compact={async () => {
                  await afterFullHistory(() => (onCompact ? onCompact() : runtime.compact(boundId)))
                }}
                setModel={onSetModel ?? ((model) => runtime.setModel(boundId, model))}
                resetRuntime={async () => {
                  await afterFullHistory(() =>
                    onResetRuntime ? onResetRuntime() : runtime.resetRuntime(boundId)
                  )
                }}
              >
                {composerEl}
              </ChatScopeProvider>
            ) : (
              composerEl
            ))}
        </div>
        {inScope ? (
          <SessionSummaryStageHost key={activeSession.id} session={activeSession} />
        ) : null}
      </div>
    </ChatSurfaceTransition>
  )
}

function ChatSwitchCommit({ sessionId }: { sessionId: string }) {
  const acknowledge = useSyncExternalStore(
    chatSwitchPerformance.subscribe,
    () => chatSwitchPerformance.pendingCommit(sessionId),
    () => undefined
  )
  useEffect(() => {
    acknowledge?.()
  }, [acknowledge])
  return null
}

/**
 * The only subtree that subscribes to the full `messages` array, so it is the
 * only part of the chat pane that re-renders as streaming tokens arrive. The
 * callbacks are forwarded verbatim (no new closures) to preserve `MessageList`
 * / `MessageRenderer` memo identity.
 */
function ChatMessages({
  sessionId,
  messageDisplayOverride,
  directCharacter,
  projectRoot,
  onCopy,
  onRegenerate,
  onEditResend,
  onRewindFiles,
  useCompanionTranscript,
}: {
  sessionId: string | null
  messageDisplayOverride?: import("@cognia/plugin-contract/types/appearance/index").MessageDisplayPreferences
  directCharacter?: Character | null
  projectRoot?: string | null
  onCopy: () => void
  onRegenerate?: (
    options?: import("@/hooks/chat/agent-chat-edit-regenerate").RegenerateOptions
  ) => void
  onEditResend?: (messageId: string, newText: string) => void
  onRewindFiles?: (
    sessionId: string,
    checkpointId: string,
    dryRun: boolean
  ) => Promise<RewindFilesResult>
  useCompanionTranscript: boolean
}) {
  const storedMessages = useSessionVisibleMessages(sessionId)
  const storedStatus = useSessionStatus(sessionId)
  // Until the full history lands, a long conversation renders its newest
  // messages.
  const historyPreview = useHistoryPreview(sessionId)
  const previewMessages = useMemo(
    () => (historyPreview && storedMessages.length === 0 ? historyPreview.messages : null),
    [historyPreview, storedMessages.length]
  )
  // A shared run another member executes arrives live (ADR-0241): draw its
  // reply over the stored copy, which lags it by up to 10s.
  const sharedLive = useSharedLiveReply(useCompanionTranscript ? null : sessionId)
  const messages = useMemo(
    () => withLiveReply(previewMessages ?? storedMessages, sharedLive),
    [previewMessages, storedMessages, sharedLive]
  )
  const status =
    sharedLive?.state === "streaming" && storedStatus === "idle" ? "streaming" : storedStatus
  useEffect(() => {
    if (!sessionId || storedStatus !== "idle") return
    const request = readOnboardingRequest(sessionId)
    if (!request || request.state === "succeeded") return
    let cancelled = false
    void listMessages(sessionId)
      .then((persisted) => {
        if (cancelled) return
        const pending = peekPendingChatPrompt(sessionId)
        if (pending && hasPersistedInitialOnboardingPrompt(request, persisted)) {
          acknowledgePendingChatPrompt(sessionId, pending.id)
        }
        settleOnboardingProgress(reconcileOnboardingRequestMessages(sessionId, persisted))
      })
      .catch(() => {
        // The durable transcript remains authoritative. A later idle render or
        // reload retries reconciliation without changing request state.
      })
    return () => {
      cancelled = true
    }
  }, [storedMessages, sessionId, storedStatus])
  if (sessionId && useCompanionTranscript) {
    return (
      <CompanionTranscriptMessages
        sessionId={sessionId}
        messages={messages}
        status={status}
        messageDisplayOverride={messageDisplayOverride}
        directCharacter={directCharacter}
        projectRoot={projectRoot}
        onCopy={onCopy}
        onRegenerate={onRegenerate}
        onEditResend={onEditResend}
        onRewindFiles={onRewindFiles}
      />
    )
  }
  return (
    <MessageList
      // One list per conversation. Its scroll position, measurements, find
      // bar and render window all belong to the conversation on screen, and a
      // fresh list opens at the foot on its very first render instead of
      // first drawing the rows at the previous conversation's scroll offset.
      key={sessionId ?? "none"}
      messages={messages}
      historyTotal={previewMessages ? historyPreview?.total : undefined}
      status={status}
      messageDisplayOverride={messageDisplayOverride}
      paneSessionId={sessionId}
      directCharacter={directCharacter}
      projectRoot={projectRoot}
      onCopy={onCopy}
      onRegenerate={onRegenerate}
      onEditResend={onEditResend}
      onRewindFiles={onRewindFiles}
    />
  )
}
