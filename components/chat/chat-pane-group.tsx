"use client"

/**
 * Concurrent-chat pane layout. Renders one or two live `ChatPane`s (split
 * view), each bound to its own session slice so
 * sessions stream simultaneously and a focus switch never pauses a background
 * stream. Every pane wires its own send / stop / regenerate / edit; ChatPane
 * owns its session-scoped blocking decisions.
 */

import { useCallback, type ReactNode, type Ref } from "react"
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from "@/components/ui/resizable"
import { ChatPane, type ChatPaneProps } from "./chat-view"
import { PanePositionContext } from "./pane-position"
import type { ComposerHandle } from "./composer"
import type { ComposerTurnMetadata } from "../../lib/chat/turn-metadata"
import type { AttachmentManifestEntry } from "@/lib/chat/attachments/dispatch"
import { useChatStore } from "@/stores/chat"
import type { ChatSession, SendContent } from "@cognia/agent-config-types"
import type { RewindFilesResult } from "@/lib/ai/agent/execution/sidecar-client"
import type { ChatTemplateRun } from "@/lib/chat/template/run"
import type { ComposerMoreItem } from "./composer/bottom-toolbar"

export interface ChatPaneGroupProps {
  /** All sessions (for resolving tab titles / character ids). */
  sessions: readonly ChatSession[]
  /** Full active/split rows when the navigation list contains projections. */
  paneSessions?: readonly ChatSession[]
  /**
   * `paneSessions` is still being read for the current selection: a pane whose
   * row is missing from it is pending, not gone (see `ChatPane.sessionPending`).
   */
  paneSessionsPending?: boolean
  /** Per-session send — the workspace wraps trust-prompting around it. */
  send: (
    content: SendContent,
    sessionId: string,
    manifest?: readonly AttachmentManifestEntry[],
    templateRun?: ChatTemplateRun | null,
    turnMetadata?: ComposerTurnMetadata
  ) => Promise<boolean | void> | boolean | void
  stop: (sessionId: string) => Promise<void> | void
  /** Interrupt the running turn and immediately replay the queued steer. */
  steerNow: (sessionId: string) => Promise<void> | void
  /** Replay the queued steer now without a turn boundary (errored/idle queue). */
  steerFlush: (sessionId: string) => Promise<void> | void
  regenerate: (
    sessionId: string,
    options?: import("@/hooks/chat/agent-chat-edit-regenerate").RegenerateOptions
  ) => Promise<void> | void
  /** Continue a turn a restart cut off and left parked (`ChatPane.onResumeInterrupted`). */
  resumeInterrupted?: (sessionId: string) => Promise<unknown> | unknown
  editResend: (messageId: string, content: SendContent, sessionId: string) => Promise<void> | void
  rewindFiles?: (
    sessionId: string,
    checkpointId: string,
    dryRun: boolean
  ) => Promise<RewindFilesResult>
  compact?: (sessionId: string) => Promise<void>
  setModel?: (sessionId: string, model: string) => Promise<void>
  resetRuntime?: (sessionId: string) => Promise<void>
  onCreate: () => void
  /**
   * Opens the character picker, whose pick is the character the next
   * conversation starts as (ADR-0270 §7). Distinct from `onCreate` (which
   * navigates to the welcome surface): the character-missing banner uses it to
   * offer a replacement pick. Defaults to `onCreate`.
   */
  onPickCharacter?: () => void
  /** First turn from the welcome hero composer — creates the session, then sends. */
  onHeroSend?: (
    content: SendContent,
    manifest?: readonly AttachmentManifestEntry[],
    templateRun?: ChatTemplateRun | null,
    turnMetadata?: ComposerTurnMetadata
  ) => boolean | void | Promise<boolean | void>
  /** Whether that hero composer may address a runtime — see `ChatPane.heroRouting`. */
  heroRouting?: boolean
  onOpenSettings: (tab?: string, params?: Readonly<Record<string, string>>) => void
  /** Execution picker rendered on the no-session welcome surface. */
  newChatExecutionControls?: ReactNode
  /** Context bar fused onto the welcome hero composer's top edge (`composer/context-bar.tsx`). */
  welcomeContextBarSlot?: ReactNode
  /** See `ChatView`'s `welcomeComposerMore`. */
  welcomeComposerMore?: readonly ComposerMoreItem[]
  /** See `ChatView`'s `welcomeRoomTeamId`. */
  welcomeRoomTeamId?: string
  /**
   * What the desktop shell adds to the welcome: its Glance overview and the
   * summary after the date (ADR-0270 amendment A3). See `ChatView`'s
   * `welcomeExtras`.
   */
  welcomeExtras?: ChatPaneProps["welcomeExtras"]
  composerRef?: Ref<ComposerHandle>
  /** Disable every pane composer without hiding cached conversation data. */
  composerDisabled?: boolean
  runtimeNotice?: ReactNode
  /** See `ChatView`'s `runtimeStrip`. */
  runtimeStrip?: ReactNode
  /** See `ChatView`'s `composerDisabledPlaceholder`. */
  composerDisabledPlaceholder?: string
  roomRuntime?: Pick<
    ChatPaneProps,
    "composerDisabled" | "runtimeNotice" | "runtimeStrip" | "composerDisabledPlaceholder"
  >
  /** Per-session plan-approval resume (switch mode + send the resume turn). */
  onResumeAfterPlanApproval?: (
    prompt: string,
    mode: import("@/components/agent/plan/plan-approval-card").PlanResumeMode,
    sessionId: string,
    planStep?: import("@/lib/agent/plan/turn-driver").PlanStepTurn
  ) => Promise<void> | void
}

export function ChatPaneGroup({
  sessions,
  paneSessions,
  paneSessionsPending = false,
  send,
  stop,
  steerNow,
  steerFlush,
  regenerate,
  resumeInterrupted,
  editResend,
  rewindFiles,
  compact,
  setModel,
  resetRuntime,
  onCreate,
  onPickCharacter,
  onHeroSend,
  heroRouting,
  onOpenSettings,
  newChatExecutionControls,
  welcomeContextBarSlot,
  welcomeComposerMore,
  welcomeRoomTeamId,
  welcomeExtras,
  composerRef,
  composerDisabled,
  runtimeNotice,
  runtimeStrip,
  composerDisabledPlaceholder,
  roomRuntime,
  onResumeAfterPlanApproval,
}: ChatPaneGroupProps) {
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const openSessionIds = useChatStore((s) => s.openSessionIds)
  const splitSessionId = useChatStore((s) => s.splitSessionId)
  const setSplitSessionId = useChatStore((s) => s.setSplitSessionId)

  const sessionById = useCallback(
    (id: string | null): ChatSession | null =>
      id ? (sessions.find((s) => s.id === id) ?? null) : null,
    [sessions]
  )

  // Split only within one workspace. Everything around the panes — artifacts,
  // terminals, source control, the workspace panel — resolves against the single
  // active workspace, so a second pane from another project would render a
  // conversation whose surroundings all describe a different repository.
  const activeWorkspaceId = sessionById(activeSessionId)?.projectId ?? undefined
  const sharesActiveWorkspace = (id: string): boolean =>
    (sessionById(id)?.projectId ?? undefined) === activeWorkspaceId

  // A split pane that points at a no-longer-open session — or at one that the
  // active pane has since left the workspace of — collapses back to a single
  // pane.
  const effectiveSplitId =
    splitSessionId &&
    openSessionIds.includes(splitSessionId) &&
    splitSessionId !== activeSessionId &&
    sharesActiveWorkspace(splitSessionId)
      ? splitSessionId
      : null

  const renderPane = (
    sessionId: string | null,
    withComposerRef: boolean,
    onSplitView?: () => void,
    onExitSplit?: () => void
  ) => {
    const session = paneSessions
      ? (paneSessions.find((row) => row.id === sessionId) ?? null)
      : sessionById(sessionId)
    const target = session ?? sessionById(sessionId)
    const isRoom = sessionId ? target?.kind === "team" && !!target.teamId : !!welcomeRoomTeamId
    const runtime =
      isRoom && roomRuntime
        ? roomRuntime
        : { composerDisabled, runtimeNotice, runtimeStrip, composerDisabledPlaceholder }
    return (
      <ChatPane
        sessionId={sessionId ?? undefined}
        activeSession={session}
        sessionPending={paneSessionsPending && session === null && sessionId !== null}
        onSend={(content, manifest, templateRun, turnMetadata) =>
          Promise.resolve(
            sessionId ? send(content, sessionId, manifest, templateRun, turnMetadata) : undefined
          )
        }
        onStop={() => Promise.resolve(sessionId ? stop(sessionId) : undefined)}
        onSteerNow={() => Promise.resolve(sessionId ? steerNow(sessionId) : undefined)}
        onSteerFlush={() => Promise.resolve(sessionId ? steerFlush(sessionId) : undefined)}
        onRegenerate={(options) =>
          Promise.resolve(sessionId ? regenerate(sessionId, options) : undefined)
        }
        onResumeInterrupted={
          sessionId && resumeInterrupted
            ? async () => {
                await resumeInterrupted(sessionId)
              }
            : undefined
        }
        onEditResend={(id, content) =>
          Promise.resolve(sessionId ? editResend(id, content, sessionId) : undefined)
        }
        onRewindFiles={rewindFiles}
        onCompact={sessionId && compact ? () => compact(sessionId) : undefined}
        onSetModel={sessionId && setModel ? (model) => setModel(sessionId, model) : undefined}
        onResetRuntime={sessionId && resetRuntime ? () => resetRuntime(sessionId) : undefined}
        onCreate={onCreate}
        onPickCharacter={onPickCharacter}
        onHeroSend={onHeroSend}
        heroRouting={heroRouting}
        onOpenSettings={onOpenSettings}
        newChatExecutionControls={newChatExecutionControls}
        welcomeContextBarSlot={welcomeContextBarSlot}
        welcomeComposerMore={welcomeComposerMore}
        // The desktop's main chat draws the welcome's notice in every pane
        // (ADR-0270 amendment A1).
        welcomeNotices
        welcomeRoomTeamId={welcomeRoomTeamId}
        welcomeExtras={welcomeExtras}
        onSplitView={onSplitView}
        onExitSplit={onExitSplit}
        composerRef={withComposerRef ? composerRef : undefined}
        {...runtime}
        onResumeAfterPlanApproval={
          onResumeAfterPlanApproval && sessionId
            ? (prompt, mode, planStep) =>
                onResumeAfterPlanApproval(prompt, mode, sessionId, planStep)
            : undefined
        }
        // "Keep planning" feedback rides the pane's normal send pipeline: a
        // regular user turn with a bubble, session row untouched (still plan).
        onSendPlanFeedback={
          sessionId
            ? async (feedback) => {
                await send(feedback, sessionId)
              }
            : undefined
        }
      />
    )
  }

  // A cross-workspace conversation is not offered as a split target. Picking it
  // from the list still follows into its workspace, which now announces itself.
  const splitTargetId =
    openSessionIds.find((id) => id !== activeSessionId && sharesActiveWorkspace(id)) ?? null

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {effectiveSplitId ? (
        <ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1">
          <ResizablePanel defaultSize="50%" minSize="25%" className="flex min-h-0 flex-col">
            <PanePositionContext value="first">
              {renderPane(activeSessionId, true)}
            </PanePositionContext>
          </ResizablePanel>
          <ResizableHandle withHandle />
          <ResizablePanel defaultSize="50%" minSize="25%" className="flex min-h-0 flex-col">
            <PanePositionContext value="last">
              {renderPane(effectiveSplitId, false, undefined, () => setSplitSessionId(null))}
            </PanePositionContext>
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {renderPane(
            activeSessionId,
            true,
            splitTargetId ? () => setSplitSessionId(splitTargetId) : undefined
          )}
        </div>
      )}
    </div>
  )
}
