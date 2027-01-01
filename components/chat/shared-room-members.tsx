"use client"

/**
 * The members of a shared conversation, and changing them.
 *
 * A role and the high-risk approver flag are two settings: each is sent alone,
 * and a role names the one it replaces, so two people changing the same member
 * never write over each other. A change somebody else made first is shown in
 * place of the one that was refused.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import type { SessionMembership, SessionRole } from "@cognia/agent-config-types"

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
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { ServerAnswer } from "@/hooks/collab/use-server-answer"
import { CollabConflictError, type CollabClient } from "@/lib/collab/client"

const ROLES: SessionRole[] = ["viewer", "member", "maintainer", "owner"]

export interface SharedRoomMembersProps {
  client: Pick<CollabClient, "updateSessionMember" | "removeSessionMember">
  orgId: string
  sessionId: string
  title: string
  members: ServerAnswer<SessionMembership[]>
  me: SessionMembership | null
  /** The viewer may manage members (`session.manageMembers`). */
  canManage: boolean
}

type MemberPatch = Parameters<CollabClient["updateSessionMember"]>[3]

function conflictingMember(error: unknown): SessionMembership | null {
  if (!(error instanceof CollabConflictError)) return null
  const current = error.authoritative as Partial<SessionMembership> | null
  return current?.userId && current.role ? (current as SessionMembership) : null
}

export function SharedRoomMembers({
  client,
  orgId,
  sessionId,
  title,
  members,
  me,
  canManage,
}: SharedRoomMembersProps) {
  const t = useTranslations("chatCollaboration")
  const [saving, setSaving] = useState<string | null>(null)
  const [removing, setRemoving] = useState<SessionMembership | null>(null)
  const nameOf = (member: SessionMembership) => member.displayName || member.userId

  const show = (current: SessionMembership) =>
    members.revise((rows) =>
      rows.map((row) => (row.userId === current.userId ? { ...row, ...current } : row))
    )

  const change = async (member: SessionMembership, patch: MemberPatch) => {
    setSaving(member.userId)
    try {
      show(await client.updateSessionMember(orgId, sessionId, member.userId, patch))
    } catch (error) {
      const current = conflictingMember(error)
      if (current) show(current)
      else members.reload()
      toast.error(current ? t("memberChanged", { user: nameOf(member) }) : t("updateFailed"))
    } finally {
      setSaving(null)
    }
  }

  const remove = async (member: SessionMembership) => {
    setSaving(member.userId)
    try {
      await client.removeSessionMember(orgId, sessionId, member.userId)
      members.revise((rows) => rows.filter((row) => row.userId !== member.userId))
      toast.success(t("memberRemoved", { user: nameOf(member) }))
    } catch {
      members.reload()
      toast.error(t("updateFailed"))
    } finally {
      setSaving(null)
    }
  }

  const rows = members.value ?? []
  return (
    <>
      <h3 id="shared-members-heading" className="text-sm font-semibold">
        {t("members", { count: rows.length })}
      </h3>
      {rows.map((member) => (
        <Surface
          key={member.userId}
          className="flex items-center gap-2 rounded-lg border border-transparent bg-muted/50 p-2"
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-sm font-medium">
              <span className="truncate">{nameOf(member)}</span>
              {member.guest ? <Badge variant="outline">{t("guest")}</Badge> : null}
              {member.approver ? <Badge variant="secondary">{t("approver")}</Badge> : null}
            </div>
          </div>
          {canManage ? (
            <>
              <Select
                value={member.role}
                disabled={
                  saving === member.userId || (member.role === "owner" && me?.role !== "owner")
                }
                onValueChange={(value) =>
                  void change(member, { role: value as SessionRole, expectedRole: member.role })
                }
              >
                <SelectTrigger size="sm" aria-label={t("roleFor", { user: member.userId })}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ROLES.filter(
                    (role) =>
                      (me?.role === "owner" || role !== "owner") &&
                      (!member.guest || role === "viewer" || role === "member")
                  ).map((role) => (
                    <SelectItem key={role} value={role}>
                      {t(`roles.${role}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Checkbox
                checked={member.approver}
                disabled={
                  saving === member.userId ||
                  member.guest ||
                  member.role === "owner" ||
                  member.role === "maintainer"
                }
                aria-label={t("toggleApprover", { user: member.userId })}
                onCheckedChange={(checked) => void change(member, { approver: checked === true })}
              />
              {member.userId !== me?.userId && (member.role !== "owner" || me?.role === "owner") ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={saving === member.userId}
                  onClick={() => setRemoving(member)}
                >
                  {t("remove")}
                </Button>
              ) : null}
            </>
          ) : (
            <Badge variant="outline">{t(`roles.${member.role}`)}</Badge>
          )}
        </Surface>
      ))}
      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null)
        }}
      >
        {removing ? (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t("removeMemberTitle", { user: nameOf(removing) })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t("removeMemberWarning", { user: nameOf(removing), title })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={() => void remove(removing)}>
                {t("remove")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>
    </>
  )
}
