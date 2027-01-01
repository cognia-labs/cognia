"use client"

/**
 * Sharing a private conversation: from now on (ADR-0241), or with its whole
 * history after a review of what goes.
 *
 * The state lives in `useSharedSessionShare`, held by the panel, because the
 * panel's sheet unmounts what it shows and closing it must not lose a written
 * background. What was started on the server is not held here at all: it is on
 * the session row (`sharingAttempt`), so an unfinished share is offered again
 * after a restart too.
 */

import { useEffect, useRef, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { Share2Icon } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import type { ChatSession } from "@cognia/agent-config-types"

import { ConversationSummaryEditor } from "@/components/chat/conversation-summary-editor"
import { Surface } from "@/components/surface/surface"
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
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Spinner } from "@/components/ui/spinner"
import {
  readVisibleSessionMessages,
  useConversationSummaryDraft,
} from "@/hooks/chat/use-conversation-summary-draft"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import {
  convertLocalSessionToShared,
  SharedImportChangedError,
  SharedImportMessageTooLargeError,
} from "@/lib/collab/shared-chat-conversion"
import { shareConversationFromNow } from "@/lib/collab/shared-chat-from-now"
import {
  prepareSharedImportBatch,
  SharedImportTurnRunningError,
} from "@/lib/collab/shared-import-batch"
import {
  scanSharedTranscriptReferences,
  type SharedTranscriptReference,
} from "@/lib/collab/shared-reference-scan"
import { discardSharingAttempt } from "@/lib/collab/shared-sharing-attempt"
import { getDb } from "@/lib/db/schema"
import { useChatStore } from "@/stores/chat"

type ShareMode = "from-now" | "history"

/** What the owner is asked to agree to. Counts and references come from one batch. */
interface ShareReview {
  sessionId: string
  digest: string
  messages: number
  attachments: number
  withheld: number
  recalled: number
  /** Conversations quoted in the history; null when they could not be checked. */
  references: SharedTranscriptReference[] | null
}

function shareErrorKey(error: unknown) {
  if (error instanceof SharedImportChangedError) return "conversionChanged"
  if (error instanceof SharedImportTurnRunningError) return "conversionTurnRunning"
  if (error instanceof SharedImportMessageTooLargeError) return "conversionTooLarge"
  return "conversionFailed"
}

export function useSharedSessionShare({
  session,
  context,
  onShared,
}: {
  session: ChatSession
  context: CurrentCollabContext | null
  onShared: () => void
}) {
  const t = useTranslations("chatCollaboration")
  const [busy, setBusy] = useState(false)
  // Tagged with their conversation: the mobile shell keeps one panel mounted
  // while the conversation under it changes.
  const [chosen, setChosen] = useState<{ sessionId: string; mode: ShareMode } | null>(null)
  const [reviewed, setReviewed] = useState<ShareReview | null>(null)
  const attempt = useLiveQuery(
    async () => (await getDb().sessions.get(session.id))?.sharingAttempt ?? null,
    [session.id]
  )
  const background = useConversationSummaryDraft({
    sessionId: session.id,
    turnLabel: "Shared conversation background",
    onError: () => toast.error(t("backgroundDraftFailed")),
  })
  const mode =
    chosen?.sessionId === session.id
      ? chosen.mode
      : attempt?.kind === "history"
        ? "history"
        : "from-now"

  const review = reviewed?.sessionId === session.id ? reviewed : null

  // An unfinished share goes on with the background it was started with, until
  // the owner writes another.
  const resumed = useRef<string | null>(null)
  useEffect(() => {
    if (attempt?.kind !== "from-now" || resumed.current === attempt.operation) return
    resumed.current = attempt.operation
    if (attempt.background && !background.text) background.setText(attempt.background)
  })

  const target =
    context && session.projectId
      ? { localSessionId: session.id, orgId: context.orgId, workspaceId: session.projectId }
      : null

  const run = async (action: () => Promise<void>, failed: (error: unknown) => string) => {
    setBusy(true)
    try {
      await action()
    } catch (error) {
      toast.error(failed(error))
    } finally {
      setBusy(false)
    }
  }

  const shareFromNow = () =>
    run(
      async () => {
        if (!context || !target) return
        const { localSessionId } = await shareConversationFromNow(context.client, {
          ...target,
          // Nothing is posted unless the owner left text here and pressed start.
          background: background.text,
          backgroundHeading: t("backgroundHeading"),
          backgroundRunId:
            background.executionRunId ??
            (attempt?.kind === "from-now" ? attempt.backgroundRunId : undefined),
        })
        toast.success(t("shareFromNowComplete"))
        background.reset()
        onShared()
        useChatStore.getState().setActiveSession(localSessionId)
      },
      () => t("shareFromNowFailed")
    )

  const requestReview = () =>
    run(
      async () => {
        if (!context || !target) return
        const batch = await prepareSharedImportBatch(context.client, target)
        setReviewed({
          sessionId: session.id,
          digest: batch.digest,
          messages: batch.messages.length,
          attachments: batch.attachmentCount,
          withheld: batch.withheldMessageIds.length,
          recalled: batch.recalledCount,
          // The snapshot inside a `@chat:`/`@msg:` envelope was read under THIS
          // user's permissions, and the room's members may not hold them. Named
          // as a warning, never a block: a failed check says it failed.
          references: await scanSharedTranscriptReferences(session.id, batch.messages).catch(
            () => null
          ),
        })
      },
      (error) => t(shareErrorKey(error))
    )

  const confirmReview = () =>
    run(
      async () => {
        if (!context || !target || !review) return
        setReviewed(null)
        const { refusedEditCount } = await convertLocalSessionToShared(context.client, {
          ...target,
          batchDigest: review.digest,
        })
        toast.success(t("conversionComplete"))
        if (refusedEditCount > 0)
          toast.warning(t("conversionEditsRefused", { count: refusedEditCount }))
        onShared()
      },
      (error) => t(shareErrorKey(error))
    )

  const discard = () =>
    run(
      async () => {
        if (!context || !attempt) return
        await discardSharingAttempt(context.client, session.id, attempt)
        toast.success(t("discardedUnfinished"))
      },
      () => t("discardUnfinishedFailed")
    )

  return {
    busy,
    mode,
    setMode: (next: ShareMode) => setChosen({ sessionId: session.id, mode: next }),
    background,
    draftBackground: () => void background.generate(readVisibleSessionMessages(session.id)),
    /** The mode of a share that was started and did not finish. */
    unfinished: attempt?.kind ?? null,
    discard,
    shareFromNow,
    requestReview,
    review,
    cancelReview: () => setReviewed(null),
    confirmReview,
  }
}

type SharedSessionShareState = ReturnType<typeof useSharedSessionShare>

export function SharedSessionShareForm({
  share,
  disabled,
}: {
  share: SharedSessionShareState
  /** This conversation cannot be shared now; the panel says why. */
  disabled: boolean
}) {
  const t = useTranslations("chatCollaboration")
  const { background, busy, mode, unfinished } = share
  return (
    <>
      <RadioGroup
        value={mode}
        onValueChange={(next) => share.setMode(next as ShareMode)}
        aria-label={t("shareModeLabel")}
        className="gap-2"
      >
        <label className="flex cursor-pointer items-start gap-3 rounded-md border p-2.5 text-sm">
          <RadioGroupItem value="from-now" className="mt-0.5" aria-label={t("shareModeFromNow")} />
          <span>
            <span className="font-medium">{t("shareModeFromNow")}</span>
            <span className="block text-xs text-muted-foreground">
              {t("shareModeFromNowDescription")}
            </span>
          </span>
        </label>
        <label className="flex cursor-pointer items-start gap-3 rounded-md border p-2.5 text-sm">
          <RadioGroupItem value="history" className="mt-0.5" aria-label={t("shareModeHistory")} />
          <span>
            <span className="font-medium">{t("shareModeHistory")}</span>
            <span className="block text-xs text-muted-foreground">
              {t("shareModeHistoryDescription")}
            </span>
          </span>
        </label>
      </RadioGroup>
      {unfinished ? (
        <Surface
          className="flex items-start gap-2 rounded-lg border border-transparent bg-muted/50 p-3 text-sm"
          data-testid="shared-unfinished"
        >
          <p className="min-w-0 flex-1">
            {t(unfinished === "from-now" ? "unfinishedFromNow" : "unfinishedHistory")}
          </p>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void share.discard()}>
            {t("discardUnfinished")}
          </Button>
        </Surface>
      ) : null}
      {mode === "history" ? (
        <Surface
          layer="raised"
          className="rounded-lg border border-transparent bg-muted/50 p-3 text-sm"
        >
          <p className="font-medium">{t("historyWarningTitle")}</p>
          <p className="mt-1 text-muted-foreground">{t("historyReviewHint")}</p>
        </Surface>
      ) : (
        <Surface className="space-y-1 rounded-lg border border-transparent bg-muted/50 p-3">
          <ConversationSummaryEditor
            label={t("backgroundLabel")}
            text={background.text}
            onTextChange={background.setText}
            generating={background.generating}
            fallback={background.fallback}
            regenerateLabel={background.text ? undefined : t("backgroundDraft")}
            onRegenerate={share.draftBackground}
            rows={5}
          />
          <p className="text-xs text-muted-foreground">{t("backgroundHint")}</p>
        </Surface>
      )}
      {mode === "history" ? (
        <Button
          className="w-full gap-2"
          disabled={busy || disabled}
          onClick={() => void share.requestReview()}
          data-testid="shared-convert-and-share"
        >
          {busy ? <Spinner className="size-4" /> : <Share2Icon className="size-4" />}
          {t("convertAndShare")}
        </Button>
      ) : (
        <Button
          className="w-full gap-2"
          disabled={busy || background.generating || disabled}
          onClick={() => void share.shareFromNow()}
          data-testid="shared-start-from-now"
        >
          {busy ? <Spinner className="size-4" /> : <Share2Icon className="size-4" />}
          {t(unfinished === "from-now" ? "continueShared" : "startShared")}
        </Button>
      )}
    </>
  )
}

/** The confirmation of a full-history share, built from the batch it will send. */
export function SharedSessionShareReview({ share }: { share: SharedSessionShareState }) {
  const t = useTranslations("chatCollaboration")
  const { review } = share
  return (
    <AlertDialog
      open={review !== null}
      onOpenChange={(open) => {
        if (!open) share.cancelReview()
      }}
    >
      {review ? (
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("reviewTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("historyWarning", {
                messages: review.messages,
                attachments: review.attachments,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2 text-sm">
            {review.withheld ? <p>{t("reviewWithheld", { count: review.withheld })}</p> : null}
            {review.recalled ? <p>{t("reviewRecalled", { count: review.recalled })}</p> : null}
            {review.references === null ? (
              // "0 embedded snapshots" would state the one thing not known here.
              <p>{t("shareReferencesWarningUnknown")}</p>
            ) : review.references.length ? (
              <>
                <p>{t("shareReferencesWarning", { count: review.references.length })}</p>
                <ul className="max-h-48 space-y-1 overflow-auto">
                  {review.references.map((reference, index) => (
                    <li
                      key={`${reference.entityKind}:${reference.sessionId ?? index}`}
                      className="truncate"
                    >
                      {reference.title}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void share.confirmReview()}>
              {t("reviewConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      ) : null}
    </AlertDialog>
  )
}
