"use client"

/**
 * Inviting people to a shared conversation, and the invitations still open.
 *
 * The server shows an invite's token once, in the answer that made it. It is
 * kept with the invite it belongs to and offered only while that invite still
 * admits somebody: not after it was accepted, revoked or expired.
 */

import { useState } from "react"
import { useNow, useTranslations } from "next-intl"
import { toast } from "sonner"
import { CopyIcon } from "lucide-react"
import type { SessionInvite, SessionRole } from "@cognia/agent-config-types"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { ServerAnswer } from "@/hooks/collab/use-server-answer"
import { copyTextToClipboard } from "@/hooks/ui/use-copy"
import type { CollabClient } from "@/lib/collab/client"

const INVITE_LIFETIME_MS = 7 * 24 * 60 * 60_000

export interface CreatedInvite {
  inviteId: string
  token: string
}

export interface SharedRoomInvitesProps {
  client: Pick<CollabClient, "createSessionInvite" | "revokeSessionInvite">
  orgId: string
  sessionId: string
  invites: ServerAnswer<SessionInvite[]>
  /** The invite made last, held by the caller: closing the panel must not lose its token. */
  created: CreatedInvite | null
  onCreated: (created: CreatedInvite) => void
  /** Why no invite can be made now, if so. */
  blocked?: { reason: string | undefined }
}

export function SharedRoomInvites({
  client,
  orgId,
  sessionId,
  invites,
  created,
  onCreated,
  blocked,
}: SharedRoomInvitesProps) {
  const t = useTranslations("chatCollaboration")
  const now = useNow({ updateInterval: 60_000 }).getTime()
  const [userId, setUserId] = useState("")
  const [role, setRole] = useState<Exclude<SessionRole, "owner">>("member")
  const [guest, setGuest] = useState(false)
  const [uncopied, setUncopied] = useState<string | null>(null)

  const pending = (invites.value ?? []).filter((invite) => invite.status === "pending")
  const usable = pending.find((invite) => invite.id === created?.inviteId && invite.expiresAt > now)
  const token = usable ? created!.token : null

  const create = async () => {
    try {
      const answer = await client.createSessionInvite(orgId, sessionId, {
        ...(userId.trim() ? { targetUserId: userId.trim() } : {}),
        role,
        guest,
        expiresAt: Date.now() + INVITE_LIFETIME_MS,
      })
      onCreated({ inviteId: answer.invite.id, token: answer.token })
      invites.revise((rows) => [
        ...rows.filter((invite) => invite.id !== answer.invite.id),
        answer.invite,
      ])
      setUserId("")
    } catch {
      toast.error(t("inviteFailed"))
    }
  }

  const revoke = async (inviteId: string) => {
    try {
      await client.revokeSessionInvite(orgId, sessionId, inviteId)
      invites.revise((rows) => rows.filter((invite) => invite.id !== inviteId))
    } catch {
      invites.reload()
      toast.error(t("revokeInviteFailed"))
    }
  }

  const copy = async (value: string) => {
    const copied = await copyTextToClipboard(value, { scope: "shared-invite" })
    setUncopied(copied ? null : value)
    if (copied) toast.success(t("inviteCopied"))
  }

  return (
    <section className="space-y-3" aria-labelledby="shared-invite-heading">
      <h3 id="shared-invite-heading" className="text-sm font-semibold">
        {t("invite")}
      </h3>
      <Surface className="space-y-2 rounded-lg border border-transparent bg-muted/50 p-3">
        <Label htmlFor="shared-invite-user">{t("userId")}</Label>
        <Input
          id="shared-invite-user"
          value={userId}
          placeholder={guest ? t("guestLinkPlaceholder") : t("userIdPlaceholder")}
          onChange={(event) => setUserId(event.target.value)}
        />
        <div className="flex items-center gap-2">
          <Select value={role} onValueChange={(value) => setRole(value as typeof role)}>
            <SelectTrigger className="flex-1">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(["viewer", "member", "maintainer"] as const)
                .filter((option) => !guest || option !== "maintainer")
                .map((option) => (
                  <SelectItem key={option} value={option}>
                    {t(`roles.${option}`)}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
          <Label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={guest}
              onCheckedChange={(value) => {
                setGuest(value === true)
                if (value === true && role === "maintainer") setRole("member")
              }}
            />
            {t("guest")}
          </Label>
        </div>
        <Button
          className="w-full"
          disabled={(!guest && !userId.trim()) || blocked !== undefined}
          title={blocked?.reason}
          onClick={() => void create()}
        >
          {t("createInvite")}
        </Button>
        {token ? (
          <>
            <Button variant="outline" className="w-full gap-2" onClick={() => void copy(token)}>
              <CopyIcon className="size-4" /> {t("copyInvite")}
            </Button>
            {uncopied === token ? (
              <>
                <p role="alert" className="text-xs text-destructive">
                  {t("inviteCopyFailed")}
                </p>
                <Input
                  readOnly
                  value={token}
                  aria-label={t("inviteToken")}
                  onFocus={(event) => event.target.select()}
                />
              </>
            ) : null}
          </>
        ) : null}
        {pending.map((invite) => (
          <div key={invite.id} className="flex items-center gap-2 text-xs">
            <span className="flex-1">{invite.targetUserId || t("guest")}</span>
            <span>
              {invite.expiresAt <= now
                ? t("inviteExpired")
                : t("inviteExpires", { date: new Date(invite.expiresAt).toLocaleString() })}
            </span>
            <Button size="sm" variant="ghost" onClick={() => void revoke(invite.id)}>
              {t("revokeInvite")}
            </Button>
          </div>
        ))}
        {invites.value?.length ? (
          <p className="text-xs text-muted-foreground">
            {t("pendingInvites", { count: pending.length })}
          </p>
        ) : null}
      </Surface>
    </section>
  )
}
