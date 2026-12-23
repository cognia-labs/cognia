"use client"

/**
 * Remote Session Control — mobile session detail view.
 *
 * Live view of one desktop-hosted agent session: streams assistant turns via
 * `useRemoteSessionStream`, renders a tool-use approval card when the host
 * routes one here, and (when this device holds the remote-control capability)
 * mounts `RemoteSessionComposer` to send follow-ups, attach files, and
 * interrupt.
 *
 * Three tabs, because a transcript answers "what was said" and not "what
 * happened to the code". Changes reads the host's task-workspace patch set;
 * Tests reads verification counts off the synced run snapshot. Both are
 * read-only, and the approval card and composer stay mounted across all three
 * — an approval blocks the session, not the tab.
 *
 * A link can name the ask to answer first, or the tab and the run to open. An
 * ask it named that no longer waits is said to be over: the next one in line
 * must not pass for the one the person tapped.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useRemoteSessionStream } from "@/hooks/data/use-remote-session-stream"
import { useConnectionState } from "@/hooks/companion/use-connection-state"
import { RemoteSessionComposer } from "./remote-session-composer"
import { CONNECTION_STATE_META } from "@/components/mobile/connection-state-badge"
import { cn } from "@/lib/utils"
import { ApprovalCard } from "./approval-card"
import { SessionChangesPanel } from "./session-changes-panel"
import { SessionTestsPanel } from "./session-tests-panel"
import { TranscriptTimelineSurface } from "@/components/chat/transcript-timeline-surface"
import { useTranscriptController } from "@/hooks/chat/use-transcript-controller"
import { useTranscriptLiveTurn } from "@/hooks/chat/use-transcript-live-turn"
import { SessionMediaProvider } from "@/hooks/chat/session-media-provider"
import {
  lastUserMessageOf,
  transcriptHasMessage,
  withLiveTurn,
} from "@/lib/chat/transcript/live-turn-view"
import { hostStateMessageBranchNegotiatedIn } from "@/lib/db/mobile-outbound-queue"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { createRemoteTranscriptSource } from "@/lib/chat/transcript/source"
import { transport } from "@/lib/tauri"
import { onTransportChange } from "@/lib/tauri/transport-instance"
import { useMessageDisplay } from "@/hooks/chat/use-message-display"
import { buildSessionHref } from "@/lib/chat/message-permalink"
import { getSession } from "@/lib/db/sessions"
import { MessageRenderProvider } from "@/components/chat/message-render-context"
import { MessageActionSheet } from "@/components/mobile/chat/message-action-sheet"
import { RefusedHostMessages } from "@/components/chat/refused-host-messages"
import { useRefusedHostMessages } from "@/hooks/chat/use-refused-host-messages"
import { useStableCharacterById } from "@/hooks/data/use-stable-character-by-id"
import { useCharacter, useCharacters } from "@/lib/data-hooks/context"
import type { MessageActionCommandId } from "@/lib/chat/message-action-commands"
import type { MessageRenderContextValue } from "@/lib/chat/message-render-context"
import { withoutRefusedHostMessages } from "@/lib/chat/refused-host-message"
import { useCompanionFusionRuns } from "@/components/router-fusion/companion/use-companion-fusion-runs"
import { CompanionFusionRunList } from "@/components/router-fusion/companion/companion-fusion-run-view"

// Resolved per call: a browser that pairs after this module loaded swaps the
// transport, and a captured instance would keep reading the pre-pairing stub.
const remoteTranscriptSource = createRemoteTranscriptSource(() => transport, { onTransportChange })

/**
 * The row commands this view can carry out. The transcript is the Host's, so
 * anything that writes it locally (branch, truncate, restore point, quote or
 * reply into the local composer, save as memory or issue against a local
 * session) is left out.
 */
const REMOTE_MESSAGE_COMMANDS: ReadonlySet<MessageActionCommandId> = new Set<MessageActionCommandId>(
  ["copy", "share", "shareCard", "bookmark", "readAloud", "selectText"]
)

/**
 * With a Host that branches a turn for this device (`HostStateMessageBranch`):
 * edit, resend and regenerate run there, keeping what they replace as siblings.
 */
const REMOTE_BRANCH_COMMANDS: ReadonlySet<MessageActionCommandId> = new Set<MessageActionCommandId>(
  [...REMOTE_MESSAGE_COMMANDS, "edit", "resend", "regenerate"]
)

export const REMOTE_SESSION_TABS = ["transcript", "changes", "tests"] as const
export type RemoteSessionTab = (typeof REMOTE_SESSION_TABS)[number]

export interface RemoteSessionDetailProps {
  sessionId: string
  /** The ask a tapped notification named. */
  decisionId?: string
  /** The tab a link opens. */
  linkedTab?: RemoteSessionTab
  /** The execution run whose changes a link asked for. */
  executionRunId?: string
}

export function RemoteSessionDetail({
  sessionId,
  decisionId,
  linkedTab = "transcript",
  executionRunId,
}: RemoteSessionDetailProps) {
  const t = useTranslations("mobile.remoteSessions.detail")
  const tc = useTranslations("mobile.connectionState")
  const tFusion = useTranslations("routerFusionCompanion")
  // Router + Fusion runs from this device (ADR-0188). `available` is the
  // host's own answer: its companion switch, and this device's grant.
  const fusion = useCompanionFusionRuns(sessionId)
  const session = useLiveQuery(() => getSession(sessionId), [sessionId], null)
  const tCopy = useTranslations("chat.copy")
  const messageDisplay = useMessageDisplay(session?.messageDisplayOverride)
  const transcript = useTranscriptController(sessionId, remoteTranscriptSource)
  const characterById = useStableCharacterById(useCharacters())
  const directCharacter = useCharacter(session?.characterId) ?? null
  const onCopy = useCallback(() => {
    toast.success(tCopy("success"))
  }, [tCopy])
  // Sends the Host refused stay on this device, beside the transcript.
  const refused = useRefusedHostMessages(sessionId)
  const timelineItems = useMemo(
    () => withoutRefusedHostMessages(transcript.snapshot.items, refused.hiddenIds),
    [transcript.snapshot.items, refused.hiddenIds]
  )
  const {
    messages,
    status,
    pendingApproval,
    approvalsWaiting,
    linkedDecision,
    dismissApproval,
    sourceHostAgent,
    canControl,
    attachDowngrade,
    sessionEnded,
    notFound,
    send,
    steer,
    regenerate,
    editResend,
    interrupt,
    respond,
    reconcileTranscript,
  } = useRemoteSessionStream(sessionId, { decisionId })
  // A link opens its tab once; from then on the tab is the person's.
  const linkedView = `${linkedTab} ${executionRunId ?? ""}`
  const [opened, setOpened] = useState({ linkedView, tab: linkedTab })
  if (opened.linkedView !== linkedView) setOpened({ linkedView, tab: linkedTab })
  // A member agent's reply arrives live from the person brain, never
  // through this device's stream: draw it in place of the timeline's older
  // copy. The stream's own unfinished turn wins over the timeline's copy of
  // it the same way, so an in-flight turn is drawn once.
  const liveReply = useTranscriptLiveTurn(
    sessionId,
    remoteTranscriptSource,
    transcript.snapshot.revision
  )
  const view = useMemo(
    () => withLiveTurn({ items: timelineItems, tail: messages, live: liveReply }),
    [timelineItems, messages, liveReply]
  )
  const liveStatus = liveReply?.state === "streaming" ? "streaming" : status
  // A message the composer queued on the Host is waiting until its row is here
  // (or the Host refused it, beside the timeline).
  const isShown = useCallback(
    (messageId: string) =>
      refused.hiddenIds.has(messageId) ||
      view.liveMessages.some((message) => message.id === messageId) ||
      transcriptHasMessage(view.items, messageId),
    [refused.hiddenIds, view]
  )
  // The rows read the same characters, copy feedback and display
  // settings as the chat, and a long press opens the message's sheet with the
  // commands this view can carry out. Edit and regenerate are the Host's to
  // run, as branches, so they are offered only by a Host that takes them and
  // only while this device controls the conversation.
  const runtimeSnapshot = useRuntimeSnapshot()
  // Only the builtin engine accepts HostState messages. An explicit local
  // lane can be resumed in chat. A desktop-only agent cannot be selected here.
  const agentChat = session?.runtimeRef?.kind === "host" || session?.runtimeRef?.kind === "external"
  const sourceAgent =
    sourceHostAgent ?? (session && "sourceHostAgent" in session && session.sourceHostAgent === true)
  const builtin = session !== null && !agentChat && !sourceAgent
  const branchOffered =
    builtin &&
    hostStateMessageBranchNegotiatedIn(runtimeSnapshot) &&
    canControl &&
    !sessionEnded &&
    !notFound
  const viewRef = useRef(view)
  useEffect(() => {
    viewRef.current = view
  }, [view])
  const onRegenerate = useCallback(async () => {
    const question = lastUserMessageOf(viewRef.current)
    if (question) await regenerate(question)
  }, [regenerate])
  const renderContext = useMemo<MessageRenderContextValue>(
    () => ({
      characterById,
      directCharacter,
      onCopy,
      messageDisplay,
      actionSheet: MessageActionSheet,
      allowedCommands: branchOffered ? REMOTE_BRANCH_COMMANDS : REMOTE_MESSAGE_COMMANDS,
      ...(branchOffered ? { onRegenerate, onEditResend: editResend } : {}),
    }),
    [
      characterById,
      directCharacter,
      onCopy,
      messageDisplay,
      branchOffered,
      onRegenerate,
      editResend,
    ]
  )
  const reconciledRevisionRef = useRef<number | null>(null)
  const connection = useConnectionState()
  // Sends can't reach the desktop while the transport is down — gate the
  // composer so the user gets an explicit hint instead of a silent failure.
  const offlineLike = connection === "offline" || connection === "reconnecting"
  const composable = canControl && !sessionEnded && !notFound

  useEffect(() => {
    if (transcript.snapshot.mode !== "timeline" || transcript.snapshot.revision === null) return
    if (reconciledRevisionRef.current === transcript.snapshot.revision) return
    reconciledRevisionRef.current = transcript.snapshot.revision
    reconcileTranscript()
  }, [reconcileTranscript, transcript.snapshot.mode, transcript.snapshot.revision])

  return (
    <div className="flex h-full flex-col" data-testid="remote-session-detail">
      {/* Wraps: the connection pill plus "Observe only — remote control is
          off for this device" is wider than a phone, and neither could shrink,
          so the header ran off the right edge. */}
      <div
        className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b px-4 py-2"
        data-testid="remote-session-header"
      >
        <span className="text-sm font-medium">{t("title")}</span>
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
          {connection ? (
            <Badge
              variant="outline"
              data-testid="remote-connection-pill"
              data-state={connection}
              className={cn(
                "font-mono text-2xs uppercase",
                CONNECTION_STATE_META[connection].tone
              )}
            >
              {tc(CONNECTION_STATE_META[connection].labelKey)}
            </Badge>
          ) : null}
          {sessionEnded ? (
            <Badge variant="outline" data-testid="remote-ended-badge">
              {t("endedBadge")}
            </Badge>
          ) : status === "streaming" ? (
            <Badge variant="secondary" data-testid="remote-streaming-badge">
              {t("streaming")}
            </Badge>
          ) : null}
          {!canControl && !notFound ? (
            // Say *why* it is read-only. The two reasons need different actions
            // from the user: a missing grant stays until someone turns remote
            // control on for this device, while a stream that has not caught up
            // clears itself on reconnect.
            <Badge
              variant="outline"
              className="max-w-full whitespace-normal text-left"
              data-testid="remote-observe-only"
            >
              {attachDowngrade === "missing-capability"
                ? t("observeOnlyMissingGrant")
                : attachDowngrade === "event-plane-not-ready"
                  ? t("observeOnlyReconnecting")
                  : t("observeOnly")}
            </Badge>
          ) : null}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {notFound ? (
          <p
            className="flex-1 p-4 text-xs text-muted-foreground"
            data-testid="remote-session-not-found"
          >
            {t("notFound")}
          </p>
        ) : (
          <Tabs
            value={opened.tab}
            onValueChange={(tab) => setOpened({ linkedView, tab: tab as RemoteSessionTab })}
            className="flex min-h-0 flex-1 flex-col gap-0"
          >
            <TabsList className="mx-3 mt-2 shrink-0" data-testid="remote-session-tabs">
              <TabsTrigger value="transcript">{t("tabs.transcript")}</TabsTrigger>
              <TabsTrigger value="changes">{t("tabs.changes")}</TabsTrigger>
              <TabsTrigger value="tests">{t("tabs.tests")}</TabsTrigger>
            </TabsList>

            {/* Radix unmounts an inactive tab, so neither panel below issues a
                single RPC or Dexie read until someone actually opens it. */}
            <TabsContent value="transcript" className="flex min-h-0 flex-1 flex-col">
              {transcript.snapshot.mode === "timeline" ? (
          transcript.snapshot.items.length === 0 && view.liveMessages.length === 0 && !transcript.snapshot.loading ? (
            <p className="flex-1 p-4 text-xs text-muted-foreground">{t("empty")}</p>
          ) : (
            <SessionMediaProvider sessionId={sessionId} transport={transport}>
              <MessageRenderProvider value={renderContext}>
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
                onRetry={() => void transcript.retry()}
                hasMore={transcript.snapshot.hasMore}
                loading={transcript.snapshot.loading}
                loadingOlder={transcript.snapshot.loadingOlder}
                error={transcript.snapshot.error}
                liveMessages={view.liveMessages}
                liveStatus={liveStatus}
                labels={{
                  expand: t("expandTurn"),
                  collapse: t("collapseTurn"),
                  loadingOlder: t("loadingOlder"),
                  loading: t("loadingTranscript"),
                  retry: t("retryTranscript"),
                }}
              />
              <RefusedHostMessages messages={refused.messages} />
              </MessageRenderProvider>
            </SessionMediaProvider>
          )
              ) : (
                <p className="flex-1 p-4 text-xs text-muted-foreground">{t("loadingTranscript")}</p>
              )}
            </TabsContent>

            <TabsContent value="changes" className="min-h-0 flex-1">
              <SessionChangesPanel sessionId={sessionId} executionRunId={executionRunId} />
            </TabsContent>

            <TabsContent value="tests" className="min-h-0 flex-1">
              <SessionTestsPanel sessionId={sessionId} />
            </TabsContent>
          </Tabs>
        )}

        {(linkedDecision === "settled" || linkedDecision === "unconfirmed") &&
        !sessionEnded &&
        !notFound ? (
          <p
            role="status"
            className="mx-4 mb-3 shrink-0 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground"
            data-testid="remote-linked-decision"
            data-state={linkedDecision}
          >
            {t(`linkedDecision.${linkedDecision}`)}
          </p>
        ) : null}

        {/* An observer still sees that the run is waiting on a decision, in
            the card's observe mode: arguments redacted, no buttons. Hiding it
            made a blocked run look idle to anyone without control. */}
        {pendingApproval && !sessionEnded && !notFound ? (
          <div className="shrink-0 p-4 pt-0">
            <ApprovalCard
              key={pendingApproval.requestId}
              approval={pendingApproval}
              onRespond={respond}
              mode={composable ? "control" : "observe"}
              waitingBehind={approvalsWaiting}
              linked={pendingApproval.requestId === decisionId}
              onDismiss={() => dismissApproval(pendingApproval.requestId)}
            />
          </div>
        ) : null}

        {sessionEnded ? (
          <p
            className="shrink-0 px-4 pb-4 text-xs text-muted-foreground"
            data-testid="remote-session-ended"
          >
            {t("ended")}
          </p>
        ) : null}
      </div>

      <CompanionFusionRunList runs={fusion.runs} onDismiss={fusion.dismiss} />

      {composable && agentChat && !sourceAgent ? (
        <Link
          className="touch-target px-4 py-3 text-sm text-primary underline"
          href={`/${buildSessionHref(sessionId)}`}
        >
          {t("continueAgent")}
        </Link>
      ) : composable && sourceAgent ? (
        <p className="p-4 text-xs text-muted-foreground" data-testid="remote-agent-on-source">
          {t("continueOnSource")}
        </p>
      ) : composable && builtin ? (
        <RemoteSessionComposer
          // One composer per session: its draft, staged files and in-flight
          // send belong to that session, and a send that resolves after a
          // switch settles only what it took (see the composer's header).
          key={sessionId}
          sessionId={sessionId}
          streaming={status === "streaming"}
          offline={offlineLike}
          onSend={send}
          onSteer={steer}
          isShown={isShown}
          onInterrupt={() => void interrupt()}
          {...(fusion.available
            ? {
                onFusionRun: async (text: string, mode: "cascade" | "panel") => {
                  await fusion.start(
                    text,
                    mode,
                    tFusion("composer.queueLabel", { mode: tFusion(`picker.${mode}`) })
                  )
                },
              }
            : {})}
        />
      ) : null}
    </div>
  )
}
