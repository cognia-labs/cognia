"use client"

import { useId, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { resolveCurrentCollabContext } from "@/lib/collab/runtime-client"
import { useSharedChatEnabled } from "@/hooks/collab/use-shared-chat-enabled"
import { joinSharedSession, SharedSessionNotLoadedError } from "@/lib/collab/open-shared-session"
import { useShellNav } from "@/components/shell/use-shell-nav"
import { SharedJoinedRooms } from "./shared-joined-rooms"

/**
 * Accept an invitation by its token and open the conversation. A conversation
 * that was joined but did not load is offered again below the field.
 */
export function SharedInviteTokenForm({
  onJoined,
  variant,
}: {
  onJoined: () => void
  /** The submit button's look: outlined where joining is not the main action. */
  variant?: "outline"
}) {
  const t = useTranslations("chatCollaboration")
  const { switchToDm } = useShellNav()
  const inputId = useId()
  const [token, setToken] = useState("")
  const [busy, setBusy] = useState(false)

  const join = async () => {
    if (busy || !token.trim()) return
    setBusy(true)
    try {
      const context = await resolveCurrentCollabContext()
      if (!context) {
        toast.error(t("notConfigured"))
        return
      }
      await joinSharedSession({
        client: context.client,
        orgId: context.orgId,
        accept: () => context.client.acceptSessionInvite(context.orgId, token.trim()),
        switchToDm,
      })
      setToken("")
      toast.success(t("inviteAccepted"))
      onJoined()
    } catch (error) {
      if (error instanceof SharedSessionNotLoadedError) {
        // The token is spent: what is left to do shows below.
        setToken("")
        toast.warning(t("joinedNotLoaded"))
        return
      }
      // The flag explains a failure; it does not predict one. A server on this
      // machine or the local network answers without an internet connection.
      toast.error(t(navigator.onLine ? "inviteAcceptFailed" : "offlineConversion"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault()
          void join()
        }}
      >
        <Label htmlFor={inputId}>{t("inviteToken")}</Label>
        <Input
          id={inputId}
          value={token}
          disabled={busy}
          placeholder={t("inviteTokenPlaceholder")}
          onChange={(event) => setToken(event.target.value)}
        />
        <Button type="submit" variant={variant} disabled={busy || !token.trim()}>
          {busy ? t("loading") : t("acceptInvite")}
        </Button>
      </form>
      {busy ? null : <SharedJoinedRooms switchToDm={switchToDm} onOpened={onJoined} />}
    </div>
  )
}

/** Entry point for invitees who do not yet have a conversation to open. */
export function SharedSessionJoin({
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCloseAutoFocus?: (event: Event) => void
}) {
  const t = useTranslations("chatCollaboration")
  const featureEnabled = useSharedChatEnabled()
  if (!featureEnabled) return null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{t("acceptInvite")}</DialogTitle>
          <DialogDescription>{t("joinDescription")}</DialogDescription>
        </DialogHeader>
        <SharedInviteTokenForm onJoined={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}
