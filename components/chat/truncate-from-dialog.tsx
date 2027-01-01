"use client"

// Permanently drop a message and everything after it.
//
// The counterpart to non-destructive editing: since `editAndResend` keeps the
// original question as a sibling branch rather than deleting its tail, this is
// the only remaining way to actually remove messages — and it is deliberately
// explicit, confirmed, and labelled as irreversible rather than being a silent
// side effect of rewording a question.

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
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
import { deleteThreadFrom } from "@/lib/chat/delete-messages"
import type { ThreadTruncationPlan } from "@/lib/chat/thread-removal"
import { isHostUnavailableError } from "@/lib/companion/host-unavailable"
import { readThreadTruncation } from "@/lib/db/messages"
import { getSession } from "@/lib/db/sessions"
import { isChatTurnQueued } from "@/lib/execution/chat-lease"
import { useChatStore } from "@/stores/chat/chat-store"
import { createLogger } from "@cognia/logging"

const log = createLogger("chat-truncate")

interface Props {
  /** Session the message belongs to — NOT necessarily the focused one. */
  sessionId: string
  /** Cut-off message id; it and everything after it are removed. */
  messageId: string
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** The versions shown in the message's own pane, or the saved ones when no pane holds it. */
async function shownVersions(sessionId: string): Promise<Record<string, string>> {
  const slice = useChatStore.getState().sessions[sessionId]
  return slice?.activeBranchByGroup ?? (await getSession(sessionId))?.activeBranchByGroup ?? {}
}

export function TruncateFromDialog(props: Props) {
  return (
    <AlertDialog open={props.open} onOpenChange={props.onOpenChange}>
      <AlertDialogContent>
        {/* Mounted per opening, so each one reviews the thread as it is then. */}
        <TruncateFromReview {...props} />
      </AlertDialogContent>
    </AlertDialog>
  )
}

type Notice = "changed" | "missing" | "error"

function TruncateFromReview({ sessionId, messageId, onOpenChange }: Props) {
  const t = useTranslations("chat.truncateFrom")
  const [busy, setBusy] = useState(false)
  // What the person is agreeing to, and exactly what a confirm deletes.
  const [plan, setPlan] = useState<ThreadTruncationPlan | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const status = useChatStore((state) => state.sessions[sessionId]?.status)
  // The turn writes its rows again as it goes, deleted or not.
  const running =
    status === "streaming" || status === "awaiting_approval" || isChatTurnQueued(sessionId)

  useEffect(() => {
    let current = true
    void (async () => {
      const read = await readThreadTruncation(sessionId, messageId, await shownVersions(sessionId))
      if (!current) return
      setPlan(read)
      if (!read) setNotice("missing")
    })().catch((error) => {
      log.error("truncate-plan-failed", { sessionId, messageId, error: String(error) })
      if (current) setNotice("error")
    })
    return () => {
      current = false
    }
  }, [sessionId, messageId])

  const onConfirm = async () => {
    if (!plan) return
    setBusy(true)
    setNotice(null)
    try {
      const result = await deleteThreadFrom({
        sessionId,
        anchorId: messageId,
        picks: await shownVersions(sessionId),
        reviewedIds: plan.ids,
      })
      if (result.status === "changed") {
        setPlan(result.plan)
        setNotice("changed")
        return
      }
      if (result.status === "missing") {
        setPlan(null)
        setNotice("missing")
        return
      }
      // Re-read from Dexie rather than splicing the store: the rows that went
      // include versions this pane may never have loaded.
      if (result.ids.length > 0) {
        useChatStore.getState().requestSessionMessagesReload(sessionId)
      }
      if (result.status === "deleted") {
        toast.success(t("done", { count: result.ids.length }))
      } else {
        log.error("truncate-partial", { sessionId, messageId, error: String(result.error) })
        // The host answered that its brain is away, which is worth a retry
        // rather than a sign that the delete is impossible.
        if (result.ids.length > 0) {
          toast.error(t("partial", { deleted: result.ids.length, left: result.left }))
        } else {
          toast.error(isHostUnavailableError(result.error) ? t("hostUnavailable") : t("error"))
          return
        }
      }
      onOpenChange(false)
    } catch (err) {
      log.error("truncate-failed", { sessionId, messageId, error: String(err) })
      toast.error(t("error"))
    } finally {
      setBusy(false)
    }
  }

  const hidden = plan ? plan.ids.length - plan.visibleIds.length : 0
  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>{t("title")}</AlertDialogTitle>
        <AlertDialogDescription asChild>
          <div className="space-y-2">
            {notice && (
              <p role="status" className="font-medium text-foreground">
                {t(notice)}
              </p>
            )}
            {plan && <p>{t("description", { count: plan.visibleIds.length })}</p>}
            {hidden > 0 && <p>{t("hiddenVersions", { count: hidden })}</p>}
            {plan?.otherVersionRemains && <p>{t("otherVersionRemains")}</p>}
            {running && <p>{t("running")}</p>}
          </div>
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel disabled={busy}>{t("cancel")}</AlertDialogCancel>
        <AlertDialogAction
          disabled={busy || running || !plan}
          onClick={(e) => {
            e.preventDefault()
            void onConfirm()
          }}
        >
          {t("confirm")}
        </AlertDialogAction>
      </AlertDialogFooter>
    </>
  )
}
