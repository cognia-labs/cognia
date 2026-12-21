"use client"

// The pet conversation in the card (ADR-0273 §5): the same transcript the main
// chat shows, drawn by the shared `TranscriptTimelineSurface` from timeline
// pages the main window serves, with the running turn reduced here from the
// broadcast frames. Everything the card does to the conversation (send, stop,
// answer an approval, clear, mark read) is a bridge request the main window
// carries out through its own runtime.
//
// The card has no local database (the account's data is only unlocked in the
// main window), so it draws messages in the renderer's store-less mode: a
// part that would read or write the local store draws a compact row that
// opens the conversation in the main window instead (`storeless` in the
// message render context).

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react"
import { useNow, useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ExternalLinkIcon,
  MoonIcon,
  MoreHorizontalIcon,
  SettingsIcon,
  Trash2Icon,
} from "lucide-react"
import type {
  ApprovalDecision,
  ApprovalResponseOptions,
  Character,
} from "@cognia/agent-config-types"
import { MessageRenderProvider } from "@/components/chat/message-render-context"
import { PendingDecisionSurface } from "@/components/chat/decisions/pending-decision-surface"
import { TranscriptTimelineSurface } from "@/components/chat/transcript-timeline-surface"
import { AvatarBadge } from "@/components/shared/avatar-badge"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { SessionMediaProvider } from "@/hooks/chat/session-media-provider"
import { useMessageDisplay } from "@/hooks/chat/use-message-display"
import { useTranscriptController } from "@/hooks/chat/use-transcript-controller"
import type { PetCardSession } from "@/hooks/pet/use-pet-card-session"
import type { MessageActionCommandId } from "@/lib/chat/message-action-commands"
import type { MessageRenderContextValue } from "@/lib/chat/message-render-context"
import { withLiveTurn } from "@/lib/chat/transcript/live-turn-view"
import { petCardFailureOf, type PetCardFailure } from "@/lib/pet/card/bridge"
import { isPetDndActive } from "@/lib/pet/dnd"
import type { TransportBinaryResource, TransportBinaryResponse } from "@/lib/tauri/transport-types"
import { PetCardComposer } from "./pet-card-composer"

/** How the timeline draws the running turn. */
type TranscriptRenderStatus = ComponentProps<typeof TranscriptTimelineSurface>["liveStatus"]

/** What the card's message rows offer: nothing here writes the transcript. */
const CARD_MESSAGE_COMMANDS: ReadonlySet<MessageActionCommandId> = new Set<MessageActionCommandId>([
  "copy",
  "selectText",
])

interface PendingSend {
  clientRequestId: string
  text: string
  /** The transcript revision when the main window took it; null while sending. */
  acceptedAt: number | null
}

function newClientRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export interface PetCardConversationProps {
  session: PetCardSession
  pet: Character
  conversationId: string
  dndUntil: number | null
  /** The card window's own buttons, at the end of the header. */
  windowControls?: ReactNode
  /** A one-line notice under the header (the shortcut offer). */
  notice?: ReactNode
  /** Changes each time the card comes on screen: the composer takes focus. */
  focusRequest?: number
}

export function PetCardConversation({
  session,
  pet,
  conversationId,
  dndUntil,
  windowControls,
  notice,
  focusRequest,
}: PetCardConversationProps) {
  const t = useTranslations("pet.card")
  const tClear = useTranslations("pet.conversation.clear")
  // Re-read often enough that do not disturb ending shows within half a minute.
  const now = useNow({ updateInterval: 30_000 }).getTime()
  const { request, state, approvals, tail, source, reconcileTail, refresh } = session
  const transcript = useTranscriptController(conversationId, source)
  const messageDisplay = useMessageDisplay()
  const [pending, setPending] = useState<PendingSend[]>([])
  const [confirmClear, setConfirmClear] = useState(false)
  const [clearing, setClearing] = useState(false)
  const running = state?.status === "running" || state?.status === "awaiting-approval"

  const failureMessage = useCallback(
    (failure: PetCardFailure) => {
      switch (failure) {
        case "busy":
          return t("errors.busy", { name: pet.name })
        case "timeout":
        case "unavailable":
          return t("errors.unreachable")
        case "conversation-changed":
        case "no-pet":
          return t("errors.changed")
        case "already-resolved":
          return t("errors.alreadyResolved")
        case "not-permitted":
          return t("errors.notPermitted")
        default:
          return t("errors.failed")
      }
    },
    [pet.name, t]
  )

  const report = useCallback(
    (error: unknown) => {
      const failure = petCardFailureOf(error)
      if (failure === "disposed") return
      if (failure === "conversation-changed" || failure === "no-pet") refresh()
      toast.error(failureMessage(failure))
    },
    [failureMessage, refresh]
  )

  const openInMain = useCallback(() => {
    void request("openInMain", { target: "conversation" }).catch(report)
  }, [report, request])

  // The running turn, drawn below the timeline. A finished one is released
  // once the timeline has read past it.
  const view = useMemo(
    () => withLiveTurn({ items: transcript.snapshot.items, tail, live: null }),
    [transcript.snapshot.items, tail]
  )
  const timelineRevision = transcript.snapshot.revision
  useEffect(() => {
    if (transcript.snapshot.mode !== "timeline" || timelineRevision === null) return
    reconcileTail()
  }, [reconcileTail, timelineRevision, transcript.snapshot.mode])
  // A send the main window took shows in the timeline once it read past it.
  const showsInTimeline = useCallback(
    (entry: PendingSend) =>
      entry.acceptedAt !== null && timelineRevision !== null && timelineRevision > entry.acceptedAt,
    [timelineRevision]
  )
  const visiblePending = useMemo(
    () => pending.filter((entry) => !showsInTimeline(entry)),
    [pending, showsInTimeline]
  )

  // The card is open in front of the person: what it shows has been read.
  const unreadCount = state?.unread.count ?? 0
  const readThrough = state?.unread.readThrough ?? 0
  const lastMarked = useRef<number | null>(null)
  useEffect(() => {
    if (unreadCount === 0) return
    const mark = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return
      if (lastMarked.current === readThrough) return
      lastMarked.current = readThrough
      void request("markRead", { conversationId, readThrough }).catch(() => {
        lastMarked.current = null
      })
    }
    mark()
    if (typeof document === "undefined") return
    document.addEventListener("visibilitychange", mark)
    return () => document.removeEventListener("visibilitychange", mark)
  }, [conversationId, readThrough, request, unreadCount])

  // The transcript revision a send is accepted at: the timeline shows it once
  // it reads past this.
  const acceptedRevision = state?.revision ?? 0
  const send = useCallback(
    async (text: string) => {
      const clientRequestId = newClientRequestId()
      setPending((current) => [
        ...current.filter((entry) => !showsInTimeline(entry)),
        { clientRequestId, text, acceptedAt: null },
      ])
      const attempt = () => request("send", { conversationId, clientRequestId, text })
      try {
        try {
          await attempt()
        } catch (error) {
          // The answer was lost, not necessarily the send: the same
          // `clientRequestId` lands once however often it is asked.
          if (petCardFailureOf(error) !== "timeout") throw error
          await attempt()
        }
        setPending((current) =>
          current.map((entry) =>
            entry.clientRequestId === clientRequestId
              ? { ...entry, acceptedAt: acceptedRevision }
              : entry
          )
        )
        return true
      } catch (error) {
        setPending((current) =>
          current.filter((entry) => entry.clientRequestId !== clientRequestId)
        )
        report(error)
        return false
      }
    },
    [acceptedRevision, conversationId, report, request, showsInTimeline]
  )

  const stop = useCallback(() => {
    void request("abort", { conversationId }).catch(report)
  }, [conversationId, report, request])

  const approval = approvals.find((entry) => entry.status !== "interrupted") ?? approvals[0] ?? null
  const waitingBehind = approval
    ? approvals.filter((entry) => entry !== approval && entry.status !== "interrupted").length
    : 0

  const respond = useCallback(
    async (decision: ApprovalDecision, options?: ApprovalResponseOptions) => {
      if (!approval) return
      try {
        await request("approve", {
          conversationId,
          approvalRequestId: approval.requestId,
          decision,
          ...(options?.message !== undefined ? { message: options.message } : {}),
          ...(options?.updatedInput !== undefined ? { updatedInput: options.updatedInput } : {}),
          ...(options?.forRequest !== undefined ? { forRequest: options.forRequest } : {}),
        })
      } catch (error) {
        report(error)
      }
    },
    [approval, conversationId, report, request]
  )

  const dismiss = useCallback(() => {
    if (!approval) return
    void request("dismissApproval", {
      conversationId,
      approvalRequestId: approval.requestId,
    }).catch(report)
  }, [approval, conversationId, report, request])

  const clear = useCallback(async () => {
    setClearing(true)
    try {
      const result = await request("clear", { conversationId, confirm: true })
      if (result.previousConversationKept) toast.warning(tClear("kept", { name: pet.name }))
      else toast.success(tClear("done", { name: pet.name }))
      setConfirmClear(false)
      setPending([])
      refresh()
    } catch (error) {
      report(error)
    } finally {
      setClearing(false)
    }
  }, [conversationId, pet.name, refresh, report, request, setConfirmClear, tClear])

  const characterById = useMemo(() => new Map([[pet.id, pet]]), [pet])
  const onCopy = useCallback(() => toast.success(t("copied")), [t])
  const renderContext = useMemo<MessageRenderContextValue>(
    () => ({
      characterById,
      directCharacter: pet,
      onCopy,
      messageDisplay,
      allowedCommands: CARD_MESSAGE_COMMANDS,
      storeless: true,
      openInMain,
    }),
    [characterById, messageDisplay, onCopy, openInMain, pet]
  )

  // Media bytes come from the main window: the card has no local store.
  const mediaTransport = useMemo(
    () => ({
      readBinary: async (resource: TransportBinaryResource): Promise<TransportBinaryResponse> => {
        const media = await request("media", {
          conversationId: resource.sessionId,
          hash: resource.hash,
          variant: resource.variant === "thumbnail" ? "thumbnail" : "canonical",
        })
        return { bytes: media.bytes, mediaType: media.mediaType }
      },
    }),
    [request]
  )

  const liveStatus: TranscriptRenderStatus =
    state?.status === "awaiting-approval"
      ? "awaiting_approval"
      : running
        ? "streaming"
        : state?.status === "error"
          ? "error"
          : "idle"
  const dndActive = isPetDndActive(dndUntil, now)

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="pet-card-conversation">
      <header
        className="flex items-center gap-2 border-b border-border/60 px-3 py-2"
        data-tauri-drag-region
      >
        <AvatarBadge
          subject={{
            name: pet.name,
            avatarColor: pet.avatarColor,
            ...(pet.avatarEmoji ? { avatarEmoji: pet.avatarEmoji } : {}),
          }}
          size={28}
          textClassName="text-sm"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium" data-testid="pet-card-name">
            {pet.name}
          </p>
          <p className="truncate text-2xs text-muted-foreground" data-testid="pet-card-status">
            {state?.status === "awaiting-approval"
              ? t("status.needsYou")
              : running
                ? t("status.working")
                : dndActive
                  ? t("status.dnd")
                  : t("status.idle")}
          </p>
        </div>
        {dndActive ? (
          <MoonIcon className="size-3.5 text-muted-foreground" aria-label={t("status.dnd")} />
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon"
              variant="ghost"
              className="size-7"
              aria-label={t("menu.label")}
              data-testid="pet-card-menu"
            >
              <MoreHorizontalIcon className="size-4" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={openInMain} data-testid="pet-card-open-in-main">
              <ExternalLinkIcon className="size-4" aria-hidden />
              {t("menu.openInMain")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => void request("openInMain", { target: "pet-settings" }).catch(report)}
              data-testid="pet-card-open-settings"
            >
              <SettingsIcon className="size-4" aria-hidden />
              {t("menu.settings")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => setConfirmClear(true)}
              data-testid="pet-card-clear"
            >
              <Trash2Icon className="size-4" aria-hidden />
              {tClear("action")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {windowControls}
      </header>
      {notice}

      <div className="flex min-h-0 flex-1 flex-col">
        {transcript.snapshot.mode !== "timeline" ? (
          <p className="flex-1 p-3 text-xs text-muted-foreground">{t("transcript.loading")}</p>
        ) : transcript.snapshot.items.length === 0 &&
          view.liveMessages.length === 0 &&
          visiblePending.length === 0 &&
          !transcript.snapshot.loading ? (
          <p className="flex-1 p-3 text-sm text-muted-foreground" data-testid="pet-card-empty">
            {t("empty", { name: pet.name })}
          </p>
        ) : (
          <SessionMediaProvider sessionId={conversationId} transport={mediaTransport}>
            <MessageRenderProvider value={renderContext}>
              <TranscriptTimelineSurface
                sessionId={conversationId}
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
                  expand: t("transcript.expand"),
                  collapse: t("transcript.collapse"),
                  loadingOlder: t("transcript.loadingOlder"),
                  loading: t("transcript.loading"),
                  retry: t("transcript.retry"),
                }}
              />
            </MessageRenderProvider>
          </SessionMediaProvider>
        )}
      </div>

      {visiblePending.length > 0 || (state?.queued.length ?? 0) > 0 ? (
        <ul className="space-y-1 px-3 pb-1" data-testid="pet-card-pending">
          {visiblePending.map((entry) => (
            <li
              key={entry.clientRequestId}
              className="ml-auto max-w-[85%] truncate rounded-lg bg-primary/10 px-2.5 py-1 text-right text-xs"
              data-testid="pet-card-pending-send"
            >
              {entry.text}
            </li>
          ))}
          {state?.queued.map((entry) => (
            <li
              key={entry.id}
              className="ml-auto max-w-[85%] truncate rounded-lg border border-dashed border-border px-2.5 py-1 text-right text-xs text-muted-foreground"
              data-testid="pet-card-queued"
            >
              {t("queued", { text: entry.text })}
            </li>
          ))}
        </ul>
      ) : null}

      {state?.status === "error" ? (
        <div
          className="mx-3 mb-2 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-2.5 py-1.5 text-xs"
          role="alert"
          data-testid="pet-card-error"
        >
          <span className="min-w-0 flex-1 text-pretty">
            {state.errorMessage ?? t("errors.turnFailed")}
          </span>
          <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={openInMain}>
            {t("menu.openInMain")}
          </Button>
        </div>
      ) : null}

      {approval ? (
        <div
          className="mx-3 mb-2 rounded-lg border border-amber-500/40 p-2.5"
          data-testid="pet-card-approval"
        >
          <p className="mb-1.5 text-xs font-medium">
            {t("approval.heading", { tool: approval.displayName ?? approval.toolName })}
          </p>
          <PendingDecisionSurface
            key={approval.requestId}
            decision={{ kind: "tool-approval", approval }}
            status={approval.status === "interrupted" ? "interrupted" : "pending"}
            onApprovalRespond={respond}
            onDismiss={dismiss}
          />
          {waitingBehind > 0 ? (
            <p
              className="mt-1.5 text-2xs text-muted-foreground"
              data-testid="pet-card-approval-waiting"
            >
              {t("approval.waitingBehind", { count: waitingBehind })}
            </p>
          ) : null}
        </div>
      ) : null}

      <PetCardComposer
        onSend={send}
        onStop={stop}
        running={running}
        petName={pet.name}
        focusRequest={focusRequest}
      />

      <AlertDialog
        open={confirmClear}
        onOpenChange={(open) => (clearing ? undefined : setConfirmClear(open))}
      >
        <AlertDialogContent data-testid="pet-card-clear-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{tClear("title", { name: pet.name })}</AlertDialogTitle>
            <AlertDialogDescription>
              {tClear("description", { name: pet.name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={clearing}>{tClear("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={clearing}
              onClick={(event) => {
                event.preventDefault()
                void clear()
              }}
              data-testid="pet-card-clear-confirm"
            >
              {clearing ? tClear("clearing") : tClear("confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
