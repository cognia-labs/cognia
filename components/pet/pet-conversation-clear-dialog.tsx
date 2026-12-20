"use client"

// "Clear the conversation with {name}?" — the pet conversation's delete
// (ADR-0273 §2). Confirming replaces the conversation with a fresh, empty one
// and deletes the old one (`clearPetConversation`); the pet's memory stays.
// When the cleared conversation is the one on screen, the chat follows to its
// replacement instead of dropping to the welcome screen.
//
// Shared by every place that offers the clear: the sidebar row's menu, the
// conversation manager's row and Settings → Pet. Mount it only while open: it
// is rendered per row in the conversation lists.

import { useState } from "react"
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
import { focusSessionInItsWorkspace } from "@/lib/chat/focus-session"
import { clearPetConversation, type ClearPetConversationResult } from "@/lib/pet/conversation"
import { useChatStore } from "@/stores/chat"

export interface PetConversationClearDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The pet's name, as the conversation or Settings shows it. */
  petName: string
  /** The clear landed. */
  onCleared?: (result: ClearPetConversationResult) => void
  /** Injected in tests. */
  clear?: () => Promise<ClearPetConversationResult>
}

export function PetConversationClearDialog({
  open,
  onOpenChange,
  petName,
  onCleared,
  clear = clearPetConversation,
}: PetConversationClearDialogProps) {
  const t = useTranslations("pet.conversation.clear")
  const [clearing, setClearing] = useState(false)

  const confirm = async () => {
    setClearing(true)
    try {
      const result = await clear()
      const active = useChatStore.getState().activeSessionId
      if (result.previousConversationId && active === result.previousConversationId) {
        await focusSessionInItsWorkspace(result.conversationId)
      }
      if (result.previousConversationKept) {
        // The pet's conversation is empty; the old one stayed in the chats.
        toast.warning(t("kept", { name: petName }))
      } else {
        toast.success(t("done", { name: petName }))
      }
      onOpenChange(false)
      onCleared?.(result)
    } catch (error) {
      toast.error(t("failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setClearing(false)
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={(next) => (clearing ? undefined : onOpenChange(next))}>
      <AlertDialogContent data-testid="pet-conversation-clear-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{t("title", { name: petName })}</AlertDialogTitle>
          <AlertDialogDescription>{t("description", { name: petName })}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={clearing}>{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={clearing}
            data-testid="pet-conversation-clear-confirm"
            onClick={(event) => {
              // Stay open until the clear lands, so a failure is seen here.
              event.preventDefault()
              void confirm()
            }}
          >
            {clearing ? t("clearing") : t("confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export default PetConversationClearDialog
