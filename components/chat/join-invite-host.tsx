"use client"

/**
 * The always-mounted answer to "Join conversation by invitation…" (ADR-0270
 * §5), asked for from ⌘K and the File menu through `requestJoinInvite`.
 *
 * Where shared chat is not offered the request says why in a toast instead of
 * opening a dialog that could only fail, the way the old "+" menu's item
 * stayed visible and named the reason. The dialog itself is
 * `SharedSessionJoin`, mounted only while it is open.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { useSharedChatAvailability } from "@/hooks/collab/use-shared-chat-enabled"
import { onJoinInviteRequest } from "@/lib/chat/join-invite-request"
import { sharedChatInertMessageKey } from "@/lib/collab/shared-chat-availability"
import { SharedSessionJoin } from "./shared-session-join"

export function JoinInviteHost() {
  const t = useTranslations("chatCollaboration")
  const inertKey = sharedChatInertMessageKey(useSharedChatAvailability())
  const [open, setOpen] = useState(false)

  useEffect(
    () =>
      onJoinInviteRequest(() => {
        if (inertKey) {
          toast.info(t("joinViaInvite"), { description: t(inertKey) })
          return
        }
        setOpen(true)
      }),
    [inertKey, t]
  )

  if (inertKey || !open) return null
  return <SharedSessionJoin open={open} onOpenChange={setOpen} />
}
