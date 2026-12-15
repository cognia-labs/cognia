"use client"

/**
 * Mint an invitation to this workspace, or to the org. ADR-0149 section 4.
 *
 * # The token is shown once
 *
 * The server keeps the SHA-256 of the token and returns the clear value
 * exactly once, in the create response. This dialog shows it, offers to copy
 * it, and forgets it when closed. Nothing writes it to Dexie, localStorage or
 * a log: an invitation that can be read back later is an invitation that can
 * be redeemed by whoever reads it back.
 *
 * # Scope
 *
 * A workspace invitation seats the person in this workspace only, which for
 * an outsider makes them a guest. An org invitation makes them an org member
 * with no workspace seats. The second is offered only to org owners and
 * admins, because that is who the server lets mint one.
 */

import { useEffect, useId, useRef, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { loadCollabConnection } from "@/lib/collab/connection"
import { CheckIcon, CopyIcon, LinkIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Surface } from "@/components/surface/surface"
import { useCopy } from "@/hooks/ui/use-copy"
import { orgRoleChoices, workspaceRoleChoices } from "@/lib/collab/capabilities"
import type { OrgRole, WorkspaceRole } from "@/types/identity"

import type { IssuedCollabInvitation } from "@/lib/collab/client"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
  type MembershipAdminState,
} from "@/hooks/workspace/use-membership-admin"

export type InviteScope = "workspace" | "org"

function currentShellOrigin(): string | null {
  return typeof window === "undefined" ? null : window.location.origin
}

/** An origin a browser elsewhere could open: http(s), nothing else. */
function openableOrigin(origin: string | null): string | null {
  return origin && /^https?:\/\//i.test(origin) ? origin : null
}

/**
 * The landing link for a token: `/invite` keeps it for the sign-in gate.
 *
 * Built on the deployment's announced web origin first. A desktop or a phone
 * has an origin of its own (`tauri://localhost`, `capacitor://localhost`) that
 * opens nothing on a colleague's machine, so with no announced origin those
 * shells get `null` and offer the bare token instead of a link that lies.
 */
export function invitationLink(
  token: string,
  webOrigin?: string | null,
  shellOrigin: string | null = currentShellOrigin()
): string | null {
  const base = webOrigin ?? openableOrigin(shellOrigin)
  if (!base) return null
  return `${base}/invite?token=${encodeURIComponent(token)}`
}

const EXPIRY_DAYS = [1, 7, 30] as const
/** F06: how long a seat lasts; each choice must outlast the link. */
export const SEAT_TERM_DAYS = [7, 30, 90, 180] as const

/** The seat terms on offer for a link that lasts `linkDays`. */
export function seatTermsFor(linkDays: number): number[] {
  return SEAT_TERM_DAYS.filter((days) => days > linkDays)
}

export interface WorkspaceInviteDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Fired once per minted invitation, so a list beside the dialog can reload. */
  onIssued?: (issued: IssuedCollabInvitation) => void
  admin: Pick<
    MembershipAdminState,
    | "authority"
    | "canManageOrg"
    | "canManageWorkspace"
    | "busy"
    | "inviteToWorkspace"
    | "inviteToOrg"
  >
}

export function WorkspaceInviteDialog({
  open,
  onOpenChange,
  admin,
  onIssued,
}: WorkspaceInviteDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[85dvh] overflow-y-auto"
        data-testid="workspace-invite-dialog"
      >
        {/*
          The form and its state live in a child that exists only while the
          dialog is open. Closing unmounts it, which is how the token is
          forgotten: no effect, no reset, nothing to get out of step.
        */}
        <InviteForm admin={admin} close={() => onOpenChange(false)} onIssued={onIssued} />
      </DialogContent>
    </Dialog>
  )
}

function InviteForm({
  admin,
  close,
  onIssued,
}: {
  admin: WorkspaceInviteDialogProps["admin"]
  close: () => void
  onIssued?: (issued: IssuedCollabInvitation) => void
}) {
  const t = useTranslations("workspace.members.inviteDialog")
  const tMembers = useTranslations("workspace.members")
  const reasonId = useId()
  const scopeLabelId = useId()
  const [scope, setScope] = useState<InviteScope>(admin.canManageWorkspace ? "workspace" : "org")
  const orgRoles = orgRoleChoices(admin.authority, null).roles
  const workspaceRoles = workspaceRoleChoices(admin.authority, null).roles
  const [workspaceRole, setWorkspaceRole] = useState<WorkspaceRole>("member")
  const [orgRole, setOrgRole] = useState<OrgRole>("member")
  const [expiresInDays, setExpiresInDays] = useState<(typeof EXPIRY_DAYS)[number]>(7)
  const [reason, setReason] = useState("")
  const [recipientEmail, setRecipientEmail] = useState("")
  // null is the explicit indefinite option. An invalidated fixed term needs a new choice.
  const [seatDays, setSeatDays] = useState<number | null | undefined>(null)
  const recipientId = useId()
  const [results, setResults] = useState<
    Array<{ issued: IssuedCollabInvitation } | { email: string; message: string }>
  >([])
  const [submitting, setSubmitting] = useState(false)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const [error, setError] = useState<string | null>(null)
  // Read once per dialog: the connection is written at sign-in, not while
  // somebody is filling in this form.
  const [webOrigin] = useState<string | null>(
    () => loadCollabConnection(getActiveAccountId())?.webOrigin ?? null
  )
  const canSubmit =
    scope === "org"
      ? admin.canManageOrg && orgRoles.includes(orgRole)
      : admin.canManageWorkspace && workspaceRoles.includes(workspaceRole) && seatDays !== undefined
  const recipients = [
    ...new Set(
      recipientEmail
        .split(/[,;，；]/)
        .map((email) => email.trim())
        .filter(Boolean)
    ),
  ]

  const submit = async () => {
    setError(null)
    if (!reason.trim()) {
      setError(t("reasonRequired"))
      return
    }
    if (recipientEmail.trim() && !recipients.length) {
      setError(t("recipientRequired"))
      return
    }
    setSubmitting(true)
    const outcomes: typeof results = []
    for (const recipient of recipients.length ? recipients : [""]) {
      if (!active.current) return
      try {
        const result =
          scope === "org"
            ? await admin.inviteToOrg({
                role: orgRole,
                reason: reason.trim(),
                expiresInDays,
                ...(recipient ? { recipientEmail: recipient } : {}),
              })
            : await admin.inviteToWorkspace({
                role: workspaceRole,
                reason: reason.trim(),
                expiresInDays,
                ...(recipient ? { recipientEmail: recipient } : {}),
                ...(typeof seatDays === "number" ? { seatExpiresInDays: seatDays } : {}),
              })
        outcomes.push({ issued: result })
      } catch (cause) {
        // Translated headline, the server's sentence as detail. The key lives
        // under `workspace.members`, one level above this dialog's namespace.
        const { key, values } = membershipFailureMessage(toMembershipAdminFailure(cause))
        if (recipients.length <= 1) setError(tMembers(key, values))
        else outcomes.push({ email: recipient, message: tMembers(key, values) })
      }
    }
    setSubmitting(false)
    setResults(outcomes)
    for (const result of outcomes) if ("issued" in result) onIssued?.(result.issued)
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("title")}</DialogTitle>
        <DialogDescription>{t("description")}</DialogDescription>
      </DialogHeader>

      {results.length > 0 ? (
        <div className="flex flex-col gap-3" data-testid="workspace-invite-issued">
          {results.some((result) => "issued" in result) ? (
            <p className="text-sm">{t("issuedHint")}</p>
          ) : null}
          {results.map((result) =>
            "issued" in result ? (
              <IssuedInvite key={result.issued.id} issued={result.issued} webOrigin={webOrigin} />
            ) : (
              <p key={result.email} role="alert" className="text-xs text-destructive">
                {t("recipientFailed", { email: result.email, message: result.message })}
              </p>
            )
          )}
          <DialogFooter>
            <Button type="button" onClick={close}>
              {t("done")}
            </Button>
          </DialogFooter>
        </div>
      ) : (
        <fieldset disabled={submitting} className="flex flex-col gap-3">
          {admin.canManageOrg && admin.canManageWorkspace ? (
            <div className="flex flex-col gap-1.5">
              <Label id={scopeLabelId}>{t("scopeLabel")}</Label>
              {/*
                Two pressed buttons rather than a select: two options do not
                need a menu, and the choice changes which roles the next field
                offers, so it wants to be visible at all times.
              */}
              <div
                role="group"
                aria-labelledby={scopeLabelId}
                className="grid grid-cols-2 gap-2"
                data-testid="workspace-invite-scope"
              >
                {(["workspace", "org"] as const).map((option) => (
                  <Button
                    key={option}
                    type="button"
                    size="sm"
                    variant={scope === option ? "default" : "outline"}
                    aria-pressed={scope === option}
                    onClick={() => setScope(option)}
                    data-testid={`workspace-invite-scope-${option}`}
                  >
                    {t(option === "org" ? "scopeOrg" : "scopeWorkspace")}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <Label>{t("roleLabel")}</Label>
            {scope === "org" ? (
              <Select value={orgRole} onValueChange={(value) => setOrgRole(value as OrgRole)}>
                <SelectTrigger aria-label={t("roleLabel")} data-testid="workspace-invite-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {orgRoles.map((role) => (
                    <SelectItem key={role} value={role}>
                      {t(`orgRole.${role}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Select
                value={workspaceRole}
                onValueChange={(value) => setWorkspaceRole(value as WorkspaceRole)}
              >
                <SelectTrigger aria-label={t("roleLabel")} data-testid="workspace-invite-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {workspaceRoles.map((role) => (
                    <SelectItem key={role} value={role}>
                      {t(`workspaceRole.${role}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <Label>{t("expiryLabel")}</Label>
            <Select
              value={String(expiresInDays)}
              onValueChange={(value) => {
                const days = Number(value) as (typeof EXPIRY_DAYS)[number]
                setExpiresInDays(days)
                if (typeof seatDays === "number" && seatDays <= days) setSeatDays(undefined)
              }}
            >
              <SelectTrigger aria-label={t("expiryLabel")} data-testid="workspace-invite-expiry">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EXPIRY_DAYS.map((days) => (
                  <SelectItem key={days} value={String(days)}>
                    {t("expiryDays", { days })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {scope === "workspace" ? (
            <div className="flex flex-col gap-1.5">
              <Label>{t("seatTermLabel")}</Label>
              <Select
                value={seatDays === undefined ? "" : seatDays === null ? "none" : String(seatDays)}
                onValueChange={(value) => setSeatDays(value === "none" ? null : Number(value))}
              >
                <SelectTrigger
                  aria-label={t("seatTermLabel")}
                  data-testid="workspace-invite-seat-term"
                  aria-invalid={seatDays === undefined}
                >
                  <SelectValue placeholder={t("seatTermChoose")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">{t("seatTermNone")}</SelectItem>
                  {seatTermsFor(expiresInDays).map((days) => (
                    <SelectItem key={days} value={String(days)}>
                      {t("seatTermDays", { days })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {seatDays === undefined ? (
                <p role="alert" className="text-xs text-destructive">
                  {t("seatTermInvalid")}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">{t("seatTermHint")}</p>
              )}
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={recipientId}>{t("recipientLabel")}</Label>
            <Input
              id={recipientId}
              type="email"
              multiple
              value={recipientEmail}
              placeholder={t("recipientPlaceholder")}
              onChange={(event) => setRecipientEmail(event.target.value)}
              data-testid="workspace-invite-recipient-input"
            />
            <p className="text-xs text-muted-foreground">{t("recipientHint")}</p>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={reasonId}>{t("reasonLabel")}</Label>
            <Input
              id={reasonId}
              value={reason}
              placeholder={t("reasonPlaceholder")}
              onChange={(event) => setReason(event.target.value)}
              data-testid="workspace-invite-reason"
            />
            <p className="text-xs text-muted-foreground">{t("reasonHint")}</p>
          </div>

          {error ? (
            <p
              role="alert"
              className="text-xs text-destructive"
              data-testid="workspace-invite-error"
            >
              {error}
            </p>
          ) : null}

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={close}>
              {t("cancel")}
            </Button>
            <Button
              type="button"
              disabled={admin.busy || !canSubmit}
              onClick={() => void submit()}
              data-testid="workspace-invite-submit"
            >
              {t("submit")}
            </Button>
          </DialogFooter>
        </fieldset>
      )}
    </>
  )
}

function IssuedInvite({
  issued,
  webOrigin,
}: {
  issued: IssuedCollabInvitation
  webOrigin: string | null
}) {
  const t = useTranslations("workspace.members.inviteDialog")
  const tMembers = useTranslations("workspace.members")
  const format = useFormatter()
  const { copied, isCopying, copy } = useCopy({ scope: "collaboration invitation" })
  const link = invitationLink(issued.token, webOrigin)
  return (
    <div className="flex flex-col gap-2">
      {issued.workspaceRole ? (
        <span className="text-xs">{tMembers(`role.${issued.workspaceRole}`)}</span>
      ) : null}
      {issued.orgRole ? (
        <span className="text-xs">{tMembers(`orgRole.${issued.orgRole}`)}</span>
      ) : null}
      <Surface asChild layer="raised">
        <code
          className="select-all break-all rounded-md border p-3 font-mono text-xs"
          data-testid="workspace-invite-token"
        >
          {issued.token}
        </code>
      </Surface>
      <p className="text-xs text-muted-foreground">
        {t("expires", {
          date: format.dateTime(new Date(issued.expiresAt), {
            dateStyle: "medium",
            timeStyle: "short",
          }),
        })}
      </p>
      {issued.seatExpiresAt ? (
        <p className="text-xs text-muted-foreground" data-testid="workspace-invite-seat-end">
          {t("seatEnds", {
            date: format.dateTime(new Date(issued.seatExpiresAt), { dateStyle: "medium" }),
          })}
        </p>
      ) : null}
      {issued.recipientEmail ? (
        <p className="text-xs text-muted-foreground" data-testid="workspace-invite-recipient">
          {t("recipientOnly", { email: issued.recipientEmail })}
        </p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={isCopying}
          onClick={() => void copy(issued.token)}
          data-testid="workspace-invite-copy"
        >
          {copied ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
          <span aria-live="polite">{t(copied ? "copied" : "copy")}</span>
        </Button>
        {link ? (
          <Button
            type="button"
            variant="outline"
            disabled={isCopying}
            onClick={() => void copy(link)}
            data-testid="workspace-invite-copy-link"
          >
            <LinkIcon data-icon="inline-start" />
            {t("copyLink")}
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground" data-testid="workspace-invite-no-link">
            {t("noWebOrigin")}
          </p>
        )}
      </div>
    </div>
  )
}

export default WorkspaceInviteDialog
