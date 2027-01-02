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
  type DragEvent,
  type ReactNode,
} from "react"
import { useNow, useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ExternalLinkIcon,
  MoonIcon,
  MoreHorizontalIcon,
  PaperclipIcon,
  PhoneIcon,
  SettingsIcon,
  Trash2Icon,
} from "lucide-react"
import type {
  ApprovalDecision,
  ApprovalResponseOptions,
  Character,
} from "@cognia/agent-config-types"
import { MessageRenderProvider } from "@/components/chat/message-render-context"
import {
  OversizeAttachmentDialog,
  type OversizeConfirmRequest,
} from "@/components/chat/composer/oversize-attachment-dialog"
import {
  LIVE_VOICE_CALL_MESSAGE_KEYS,
  LIVE_VOICE_UNAVAILABLE_MESSAGE_KEYS,
} from "@/components/chat/composer/live-voice/messages"
import { PendingDecisionSurface } from "@/components/chat/decisions/pending-decision-surface"
import { TranscriptTimelineSurface } from "@/components/chat/transcript-timeline-surface"
import { useChatViewportStore } from "@/stores/chat/chat-viewport-store"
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
import { usePetCardAttachments, type PetCardAttachment } from "@/hooks/pet/use-pet-card-attachments"
import { usePetCardCall } from "@/hooks/pet/use-pet-card-call"
import type { PetCardSession } from "@/hooks/pet/use-pet-card-session"
import {
  COMPOSER_MAX_ATTACHMENTS,
  COMPOSER_MAX_ATTACHMENT_BYTES,
  COMPOSER_VIDEO_SOURCE_MAX_BYTES,
} from "@/lib/chat/attachments/prepare"
import { collectDroppedFiles, MAX_DROPPED_DIR_FILES } from "@/lib/chat/drop-entries"
import type { MessageActionCommandId } from "@/lib/chat/message-action-commands"
import type { MessageRenderContextValue } from "@/lib/chat/message-render-context"
import { withLiveTurn } from "@/lib/chat/transcript/live-turn-view"
import { PetCardBridgeError, petCardFailureOf, type PetCardFailure } from "@/lib/pet/card/bridge"
import {
  PET_CARD_TRANSCRIPT_TIMEOUT_MS,
  startPetCardDictation,
} from "@/lib/pet/card/dictation-client"
import type { PetCardDictationPrefs } from "@/lib/pet/card/protocol"
import { isPetDndActive } from "@/lib/pet/dnd"
import { capturePetCardScreen } from "@/lib/tauri/pet-card-window"
import type { TransportBinaryResource, TransportBinaryResponse } from "@/lib/tauri/transport-types"
import type { LiveVoiceCallAvailability } from "@/lib/runtime/live-voice-call"
import { cn } from "@/lib/utils"
import { createMicCapture } from "@/lib/voice/live/capture"
import type { PetCompanionPort } from "@/types/modules/ports/pet-companion"
import type { SpeechDictationRequest } from "@/types/modules/ports/speech"
import { PetCardActivity } from "./pet-card-activity"
import { PetCardCall } from "./pet-card-call"
import { PetCardComposer } from "./pet-card-composer"

/** How the timeline draws the running turn. */
type TranscriptRenderStatus = ComponentProps<typeof TranscriptTimelineSurface>["liveStatus"]

const MEGABYTE = 1024 * 1024

const carriesFiles = (event: DragEvent) => event.dataTransfer?.types?.includes("Files") ?? false

/** What the card's message rows offer: nothing here writes the transcript. */
const CARD_MESSAGE_COMMANDS: ReadonlySet<MessageActionCommandId> = new Set<MessageActionCommandId>([
  "copy",
  "selectText",
])

interface PendingSend {
  clientRequestId: string
  text: string
  /** The names of the files it carries. */
  files: string[]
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
  /** Whether the card can call the pet, or why not. */
  callAvailability: LiveVoiceCallAvailability
  /** Changes each time the card comes on screen: the composer takes focus. */
  focusRequest?: number
  dictation: PetCardDictationPrefs
}

export function PetCardConversation({
  session,
  pet,
  conversationId,
  dndUntil,
  windowControls,
  notice,
  focusRequest,
  dictation,
  callAvailability,
}: PetCardConversationProps) {
  const t = useTranslations("pet.card")
  const tClear = useTranslations("pet.conversation.clear")
  const tComposer = useTranslations("chat.composer")
  const tLive = useTranslations("chat.composer.voice.live")
  const tAttach = useTranslations("chat.composer.attachments")
  const tRegion = useTranslations("regionPicker")
  // Re-read often enough that do not disturb ending shows within half a minute.
  const now = useNow({ updateInterval: 30_000 }).getTime()
  const { request, state, approvals, tail, source, reconcileTail, refresh } = session
  const { subscribeAttachments, subscribeDictation, subscribeCall } = session
  const attachments = usePetCardAttachments({ conversationId, request, subscribeAttachments })
  const transcript = useTranscriptController(conversationId, source)
  const messageDisplay = useMessageDisplay()
  const [pending, setPending] = useState<PendingSend[]>([])
  const [confirmClear, setConfirmClear] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [dragDepth, setDragDepth] = useState(0)
  const [largeConfirm, setLargeConfirm] = useState<OversizeConfirmRequest | null>(null)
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
        case "attachment-rejected":
          return tAttach("processing.rejected", { count: 1 })
        default:
          return t("errors.failed")
      }
    },
    [pet.name, t, tAttach]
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

  const call = usePetCardCall({
    request,
    subscribeCall,
    conversationId,
    onFailed: (code) => toast.error(tLive(LIVE_VOICE_CALL_MESSAGE_KEYS[code])),
    onUnsaved: (retry) =>
      toast.error(tLive("errors.saveFailed"), {
        action: { label: tLive("retrySave"), onClick: retry },
      }),
  })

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
  const timelineReady =
    !call.active &&
    transcript.snapshot.mode === "timeline" &&
    !transcript.snapshot.loading &&
    !transcript.snapshot.error
  const jump = useChatViewportStore((s) => s.sessionAsyncJumps[conversationId])
  const requested = useRef<number | undefined>(undefined)
  const revealed = useRef<number | undefined>(undefined)
  const [target, setTarget] = useState<{ count: number; messageId: string } | null>(null)
  useEffect(() => {
    if (!timelineReady || !jump || focusRequest === undefined || requested.current === focusRequest)
      return
    requested.current = focusRequest
    void request("takeMessageTarget", { conversationId })
      .then(({ messageId }) => {
        if (!messageId) return
        setTarget((current) =>
          current && current.count > focusRequest ? current : { count: focusRequest, messageId }
        )
      })
      .catch(report)
  }, [conversationId, focusRequest, jump, report, request, timelineReady])
  useEffect(() => {
    if (!timelineReady || !jump || !target || revealed.current === target.count) return
    revealed.current = target.count
    void jump(target.messageId)
      .then((found) => {
        if (!found && revealed.current === target.count) toast.error(t("errors.replyUnavailable"))
      })
      .catch(report)
  }, [jump, report, t, target, timelineReady])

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
    if (!timelineReady || unreadCount === 0) return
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
  }, [conversationId, readThrough, request, timelineReady, unreadCount])

  const { add: stage } = attachments
  const addFiles = useCallback(
    async (files: readonly File[]) => {
      const refused = await stage(files)
      if (refused.unsupported > 0) {
        toast.warning(tAttach("unsupported", { count: refused.unsupported }))
      }
      if (refused.tooLarge > 0) {
        toast.warning(
          tAttach("fileSizeExceeded", {
            count: refused.tooLarge,
            max: COMPOSER_MAX_ATTACHMENT_BYTES / MEGABYTE,
          })
        )
      }
      if (refused.videoTooLarge > 0) {
        toast.warning(
          tAttach("videoSizeExceeded", {
            count: refused.videoTooLarge,
            max: COMPOSER_VIDEO_SOURCE_MAX_BYTES / MEGABYTE,
          })
        )
      }
      // Transcribing is metered and needs a model picked, which only the main
      // composer offers.
      if (refused.audio > 0) toast.warning(t("attachments.audio", { count: refused.audio }))
      if (refused.optimized > 0) {
        toast.success(tAttach("optimized", { count: refused.optimized }))
      }
      if (refused.overLimit) {
        toast.warning(tAttach("countLimit", { max: COMPOSER_MAX_ATTACHMENTS }))
      }
    },
    [stage, t, tAttach]
  )
  const onAddFiles = useCallback(
    (files: readonly File[]) =>
      void addFiles(files).catch((error: unknown) => {
        console.warn("the pet card could not stage files", error)
        toast.error(t("errors.failed"))
      }),
    [addFiles, t]
  )

  const onScreenshot = useCallback(async () => {
    const shot = await capturePetCardScreen()
    if (shot.ok) onAddFiles([shot.file])
    else if (shot.reason === "permission") toast.error(tRegion("ended.screenRecording"))
    else toast.error(t("composer.screenshotFailed"))
  }, [onAddFiles, t, tRegion])

  const startDictation = useCallback(
    (dictationRequest: SpeechDictationRequest) =>
      startPetCardDictation(
        {
          request,
          subscribe: subscribeDictation,
          conversationId,
          newId: newClientRequestId,
          openMicrophone: createMicCapture,
        },
        dictationRequest
      ),
    [conversationId, request, subscribeDictation]
  )

  const onFormatDictation = useCallback(
    async (text: string) => {
      try {
        const formatted = await request(
          "dictationFormat",
          { conversationId, text },
          { timeoutMs: PET_CARD_TRANSCRIPT_TIMEOUT_MS }
        )
        return formatted.text
      } catch (error) {
        const reason = error instanceof PetCardBridgeError ? error.detail : undefined
        toast.error(
          tComposer(
            reason === "pii"
              ? "voice.privacyBlocked"
              : reason === "no-model"
                ? "voice.noModel"
                : reason === "timeout"
                  ? "voice.timedOut"
                  : "voice.formatFailed"
          )
        )
        return null
      }
    },
    [conversationId, request, tComposer]
  )

  const onDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      setDragDepth(0)
      // Dragged text keeps its own default: only a drag with files is ours.
      if (!carriesFiles(event)) return
      event.preventDefault()
      void collectDroppedFiles(event.dataTransfer)
        .then((dropped) => {
          if (dropped.truncated) {
            toast.warning(tAttach("folderTruncated", { max: MAX_DROPPED_DIR_FILES }))
          }
          if (dropped.files.length > 0) onAddFiles(dropped.files)
          else if (dropped.directories > 0) toast.warning(tAttach("folderEmpty"))
        })
        .catch((error: unknown) => console.warn("the pet card could not read a drop", error))
    },
    [onAddFiles, tAttach]
  )

  // The transcript revision a send is accepted at: the timeline shows it once
  // it reads past this.
  const acceptedRevision = state?.revision ?? 0
  const send = useCallback(
    async (text: string) => {
      const clientRequestId = newClientRequestId()
      // Exactly what is staged now: a file added while this message waits
      // belongs to the next one.
      const staged = attachments.items
      let uploadIds = staged.map((item) => item.id)
      setPending((current) => [
        ...current.filter((entry) => !showsInTimeline(entry)),
        { clientRequestId, text, files: staged.map((item) => item.filename), acceptedAt: null },
      ])
      const withdraw = () =>
        setPending((current) =>
          current.filter((entry) => entry.clientRequestId !== clientRequestId)
        )
      /** Wait for the files; false (and said why) when one of them cannot go. */
      const usable = async (settled: Promise<PetCardAttachment[]>) => {
        const files = await settled
        const stuck = files.filter((file) => file.phase.status !== "ready").length
        if (stuck > 0) {
          toast.error(tAttach("processing.rejected", { count: stuck }))
          return false
        }
        uploadIds = files.map((file) => file.id)
        // Every file was taken back while the message waited for it.
        return uploadIds.length > 0 || text.trim().length > 0
      }
      let confirmedLarge = false
      const attempt = () =>
        request("send", {
          conversationId,
          clientRequestId,
          text,
          ...(uploadIds.length > 0 ? { attachments: uploadIds } : {}),
          ...(confirmedLarge ? { confirmedLarge: true as const } : {}),
        })
      try {
        if (staged.length > 0 && !(await usable(attachments.settle(uploadIds)))) {
          withdraw()
          return false
        }
        // Each recovery is taken once; a second refusal of the same kind is
        // the answer.
        const recovered = new Set<PetCardFailure>()
        for (;;) {
          try {
            await attempt()
            break
          } catch (error) {
            const failure = petCardFailureOf(error)
            if (recovered.has(failure)) throw error
            recovered.add(failure)
            // The answer was lost, not necessarily the send: the same
            // `clientRequestId` lands once however often it is asked.
            if (failure === "timeout") continue
            if (failure === "attachment-missing" || failure === "attachment-pending") {
              // The main window let the files go (it restarted, or the card's
              // lease lapsed while it was hidden): hand them over again.
              if (await usable(attachments.resend(uploadIds))) continue
              withdraw()
              return false
            }
            if (failure === "attachments-large" && error instanceof PetCardBridgeError) {
              const tokens = Number(error.detail) || 0
              confirmedLarge = await new Promise<boolean>((resolve) =>
                setLargeConfirm({ tokens, resolve })
              )
              setLargeConfirm(null)
              if (confirmedLarge) continue
              withdraw()
              return false
            }
            throw error
          }
        }
        attachments.sent(uploadIds)
        setPending((current) =>
          current.map((entry) =>
            entry.clientRequestId === clientRequestId
              ? { ...entry, acceptedAt: acceptedRevision }
              : entry
          )
        )
        return true
      } catch (error) {
        withdraw()
        report(error)
        return false
      }
    },
    [acceptedRevision, attachments, conversationId, report, request, showsInTimeline, tAttach]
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

  // The rows of the pet's own messages ask the main window, which has the
  // watch list and the settings.
  const petCompanion = useMemo<PetCompanionPort>(
    () => ({
      openSettings: (pane) => void request("openInMain", { target: `pet-${pane}` }).catch(report),
      openSource: async (source) => {
        await request("deliverySource", { from: source, action: "open" })
      },
      stopSource: async (source) => {
        await request("deliverySource", { from: source, action: "stop" })
      },
      topicStanding: async (topic) => (await request("watchTopic", { topic })).standing,
      answerTopic: async (topic, watch) => (await request("watchTopic", { topic, watch })).standing,
    }),
    [report, request]
  )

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
      petCompanion,
    }),
    [characterById, messageDisplay, onCopy, openInMain, pet, petCompanion]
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

  const approvalNotice = approval ? (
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
  ) : null

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      data-testid="pet-card-conversation"
      onDragEnter={(event) => {
        if (carriesFiles(event)) setDragDepth((depth) => depth + 1)
      }}
      onDragOver={(event) => {
        if (carriesFiles(event)) event.preventDefault()
      }}
      onDragLeave={(event) => {
        if (carriesFiles(event)) setDragDepth((depth) => Math.max(0, depth - 1))
      }}
      onDrop={onDrop}
    >
      {dragDepth > 0 ? (
        <div
          className="pointer-events-none absolute inset-1 z-20 flex items-center justify-center rounded-xl border-2 border-dashed border-primary/60 bg-background/80 p-4 text-center text-sm"
          data-testid="pet-card-drop"
        >
          {tComposer("dragOverlay.dropToAttach")}
        </div>
      ) : null}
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
        {callAvailability === "off" || call.active ? null : (
          <Button
            size="icon"
            variant="ghost"
            className="size-7"
            // Not `disabled`: the reason must be reachable.
            aria-disabled={callAvailability !== "ready"}
            aria-label={t("call.start", { name: pet.name })}
            title={
              callAvailability === "ready"
                ? t("call.start", { name: pet.name })
                : tLive(LIVE_VOICE_UNAVAILABLE_MESSAGE_KEYS[callAvailability])
            }
            onClick={() => {
              if (callAvailability === "ready") call.start()
              else toast.error(tLive(LIVE_VOICE_UNAVAILABLE_MESSAGE_KEYS[callAvailability]))
            }}
            data-testid="pet-card-call-start"
          >
            <PhoneIcon
              className={cn("size-4", callAvailability !== "ready" && "opacity-50")}
              aria-hidden
            />
          </Button>
        )}
        <PetCardActivity activity={session.activity} request={request} onError={report} />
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
      {call.active ? null : notice}

      {call.active ? (
        <PetCardCall
          call={call}
          pet={pet}
          approval={approvalNotice}
          onOpenTasks={() => void request("openInMain", { target: "call-tasks" }).catch(report)}
          onChooseWindow={() => void request("openInMain", { target: "call-window" }).catch(report)}
        />
      ) : null}
      <div className={cn("flex min-h-0 flex-1 flex-col", call.active && "hidden")}>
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
                wholeMessages={transcript.wholeMessages}
                onPageTurn={(turnKey, direction) => void transcript.pageTurn(turnKey, direction)}
                loadingTurnKeys={transcript.snapshot.loadingTurnKeys}
                onExpand={(turnKey, revision, detailRevision) => {
                  void transcript.expandTurn(turnKey, revision, detailRevision)
                }}
                onCollapse={transcript.collapseTurn}
                onLocateMessage={transcript.locateMessage}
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
              {entry.files.length > 0 ? (
                <span
                  className="mr-1 inline-flex items-center gap-1 align-bottom text-muted-foreground"
                  title={entry.files.join("\n")}
                >
                  <PaperclipIcon className="size-3" aria-hidden />
                  {t("attachments.only", { count: entry.files.length })}
                </span>
              ) : null}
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

      {call.active ? null : approvalNotice}

      {/* Kept through a call, with its draft and files. */}
      <div className={call.active ? "hidden" : undefined}>
        <PetCardComposer
          onSend={send}
          onStop={stop}
          attachments={attachments.items}
          onAddFiles={onAddFiles}
          onRemoveAttachment={attachments.remove}
          onRetryAttachment={attachments.retry}
          onScreenshot={onScreenshot}
          dictation={dictation}
          startDictation={startDictation}
          onFormatDictation={onFormatDictation}
          {...(state?.imageInput ? { imageInput: state.imageInput } : {})}
          running={running}
          petName={pet.name}
          focusRequest={focusRequest}
        />
      </div>

      <OversizeAttachmentDialog request={largeConfirm} />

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
