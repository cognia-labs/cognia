"use client"

/**
 * "Delete this conversation?" — the one confirm both conversation lists ask
 * before a delete: the desktop row (its "⋯" / right-click Delete and the
 * Delete key) and the mobile drawer (its swipe and sheet Delete).
 *
 * Same copy, same branch note everywhere. The buttons are full-width 44px
 * rows stacked with Cancel at the bottom on a narrow screen (the platform
 * convention: where a hurried thumb lands first backs out instead of
 * deleting), and the usual right-aligned pair from `sm` up.
 *
 * Branches are standalone conversations — `direct` mode copies the messages
 * outright — so deleting the parent leaves them in the list and re-points them
 * at their grandparent. The note says so, or the count in the sidebar not
 * dropping reads as a bug. Its live count is its own component, mounted only
 * while the dialog is open: a desktop list hosts one confirm per row, and an
 * always-live count would be one index subscription per row re-run on every
 * session write.
 *
 * A share link made from the conversation is an independent copy and keeps
 * working after the delete; when there is one, the confirm offers to revoke
 * it in the same step (ADR-0222 §10). The revocation starts with the confirm
 * itself, whatever the delete's outcome: it is what the reader asked for, and
 * the safe direction if the delete is then refused.
 *
 * An artifact of the conversation that is installed as an Artifact App would
 * be kept by the delete; the confirm names those apps, and confirming
 * uninstalls them before the delete runs (ADR-0261 §7).
 */

import { useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Trash2Icon } from "lucide-react"

import {
  RevokeShareLinksOption,
  useRevokeShareLinksAfterDelete,
} from "@/components/share/revoke-share-links-option"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import {
  InstalledAppsDeletionNotice,
  useInstalledAppsAffected,
  useUninstallAppsBeforeDeletion,
} from "@/components/artifacts/installed-apps-deletion"
import { useClientLiveQuery } from "@/hooks/data"
import { sessionDisplayTitle } from "@/lib/chat/placeholder-title"
import { listSessionBranches } from "@/lib/db/sessions"
import type { ChatSession } from "@cognia/agent-config-types"

const NO_LINKS: string[] = []

export interface ConversationDeleteConfirmProps {
  /** The conversation awaiting confirmation; `null` keeps the dialog closed. */
  session: ChatSession | null
  onCancel: () => void
  onConfirm: (session: ChatSession) => void
}

export function ConversationDeleteConfirm({
  session,
  onCancel,
  onConfirm,
}: ConversationDeleteConfirmProps) {
  const t = useTranslations("desktop.sessionRow")
  const revokeLinks = useRevokeShareLinksAfterDelete()
  const confirmedRef = useRef(false)
  // Keyed by the conversation, so a choice made for one never carries to the
  // next confirm (a row list hosts one confirm, re-pointed per row).
  const [revokeChoice, setRevokeChoice] = useState<{ sessionId: string; linkIds: string[] } | null>(
    null
  )
  const revokeLinkIds =
    session !== null && revokeChoice?.sessionId === session.id ? revokeChoice.linkIds : NO_LINKS
  const installedApps = useInstalledAppsAffected(session ? { sessionIds: [session.id] } : null)
  const uninstallApps = useUninstallAppsBeforeDeletion()
  const title = session
    ? sessionDisplayTitle(session.title, {
        untitled: t("untitled"),
        placeholder: t("placeholderTitle"),
      })
    : ""

  return (
    <AlertDialog
      open={session !== null}
      onOpenChange={(next) => {
        if (next) return
        setRevokeChoice(null)
        if (confirmedRef.current) {
          confirmedRef.current = false
          return
        }
        onCancel()
      }}
    >
      <AlertDialogContent
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}
        data-testid="conversation-delete-confirm"
      >
        <DecisionDialogHeader tone="danger" icon={<Trash2Icon />}>
          <AlertDialogTitle className="break-words text-[15px] leading-snug font-semibold">
            {t("deleteConfirmTitle", { title })}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t("deleteConfirmBody")}
            {session ? <BranchNote sessionId={session.id} /> : null}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        {(installedApps.length > 0 || session) && (
          <DecisionDialogBody className="empty:hidden">
            <InstalledAppsDeletionNotice installs={installedApps} />
            {session ? (
              <RevokeShareLinksOption
                sessionIds={[session.id]}
                selected={revokeLinkIds}
                onSelectedChange={(linkIds) => setRevokeChoice({ sessionId: session.id, linkIds })}
              />
            ) : null}
          </DecisionDialogBody>
        )}
        <DecisionDialogFooter>
          <AlertDialogCancel className="h-11 w-full sm:h-9 sm:w-auto">
            {t("cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            className="h-11 w-full sm:h-9 sm:w-auto"
            data-testid="conversation-delete-confirm-action"
            onClick={() => {
              if (!session) return
              confirmedRef.current = true
              if (revokeLinkIds.length > 0) revokeLinks(revokeLinkIds)
              setRevokeChoice(null)
              if (installedApps.length === 0) {
                onConfirm(session)
                return
              }
              const installs = installedApps
              void uninstallApps(installs).then(() => onConfirm(session))
            }}
          >
            {t("deleteConfirmAction")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function BranchNote({ sessionId }: { sessionId: string }) {
  const t = useTranslations("desktop.sessionRow")
  const branchCount =
    useClientLiveQuery<number>(
      async () => (await listSessionBranches(sessionId)).length,
      [sessionId],
      0
    ) ?? 0
  return branchCount > 0 ? <> {t("deleteConfirmBranches", { count: branchCount })}</> : null
}
