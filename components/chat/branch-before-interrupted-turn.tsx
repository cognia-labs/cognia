"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { GitBranchIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { lastFinishedTurnMessageId } from "@/lib/chat/interrupted-turn"
import { readVisibleSessionMessages } from "@/hooks/chat/use-conversation-summary-draft"

import { BranchDialog } from "./branch-dialog"

/**
 * Leave an interrupted turn behind: branch the conversation where its last
 * finished turn ended. The ordinary branch dialog does the branching, so the
 * working state carried over and where the branch opens stay the person's
 * choice, and a missing historical state is explained there.
 */
export function BranchBeforeInterruptedTurn({
  sessionId,
  compact = false,
}: {
  sessionId: string
  /** Icon only, for the narrow composer. */
  compact?: boolean
}) {
  const t = useTranslations("chat.workSubmission.recoveryRequired")
  const [messageId, setMessageId] = useState<string | null>(null)

  const start = () => {
    const cutoff = lastFinishedTurnMessageId(readVisibleSessionMessages(sessionId))
    if (cutoff === null) toast.info(t("branchNoFinishedTurn"))
    else setMessageId(cutoff)
  }

  return (
    <>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        onClick={start}
        title={t("branchHint")}
        aria-label={compact ? t("branch") : undefined}
        className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-11"
        data-testid="work-submission-branch"
      >
        <GitBranchIcon className="size-3" aria-hidden />
        {compact ? null : <span>{t("branch")}</span>}
      </Button>
      {messageId !== null ? (
        <BranchDialog
          sessionId={sessionId}
          messageId={messageId}
          open
          onOpenChange={(open) => {
            if (!open) setMessageId(null)
          }}
        />
      ) : null}
    </>
  )
}
