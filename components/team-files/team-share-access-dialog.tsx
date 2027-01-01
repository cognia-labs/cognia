"use client"

/**
 * Direct recipient sharing, restricted folder toggle, and access request review
 * dialog for Team Files entries and persistent folders.
 *
 * - It offers what the server says this person may do (`resourceAccess`).
 *   Somebody who can only read sees who has access and why they cannot add
 *   anyone; a grant can be revoked by whoever gave it, or a Maintainer.
 * - Taking a grant away ends that grant alone: the dialog then says what the
 *   person may still do, and through what.
 * - A list that could not be read says so and offers Retry. One that was read
 *   before stays, marked with when it was true.
 */

import { useEffect, useMemo, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"
import { LockIcon, ShieldIcon, Trash2Icon, UserPlusIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { usePersonNames } from "@/hooks/team-files/use-person-names"
import { useServerRead } from "@/hooks/team-files/use-server-read"
import { useTeamFilesSession } from "@/hooks/team-files/use-team-files-client"
import { useTeamWorkspaces } from "@/hooks/team-files/use-team-workspaces"
import { personLabels } from "@/lib/collab/person-labels"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { isTeamFilesError } from "@/lib/team-files/errors"
import { teamFilesErrorCode } from "@/lib/team-files/files-entries"
import type { TeamShareAccessDialogProps } from "@/types/modules/ports/team-files"
import type { TeamFileGrant, TeamFileGrantPermission, TeamFileRecipient } from "@/types/team-files"

import { AccessRequestReview, type AccessRequestDecision } from "./access-request-review"
import { RemainingAccess } from "./remaining-access"
import { ServerList } from "./server-list"

const DAY_MS = 24 * 60 * 60 * 1000
/** People asked for at a time; a longer answer is narrowed by typing more. */
const RECIPIENT_LIMIT = 20

export interface TeamShareAccessDialogInternalProps extends TeamShareAccessDialogProps {
  /** Override collaboration context resolution (tests). */
  resolveContext?: () => Promise<CurrentCollabContext | null>
}

export function TeamShareAccessDialog({
  open,
  onOpenChange,
  target,
  onChanged,
  resolveContext,
}: TeamShareAccessDialogInternalProps) {
  const t = useTranslations("teamFiles")
  const tFiles = useTranslations("files")
  const format = useFormatter()
  const session = useTeamFilesSession({
    enabled: open,
    ...(resolveContext ? { resolveContext } : {}),
  })
  const { view: workspacesView } = useTeamWorkspaces({
    enabled: open,
    ...(resolveContext ? { resolveContext } : {}),
  })

  const workspace =
    target && workspacesView.status === "ready"
      ? workspacesView.workspaces.find((w) => w.id === target.workspaceId)
      : undefined

  const [tab, setTab] = useState("grants")
  const targetKey = target
    ? `${target.workspaceId}|${target.resourceKind}|${target.resourceId}`
    : ""
  const [folderOverride, setFolderOverride] = useState<{
    for: string
    restricted: boolean
    revision?: number
  } | null>(null)
  const restricted =
    folderOverride?.for === targetKey ? folderOverride.restricted : Boolean(target?.restricted)
  const folderRevision =
    folderOverride?.for === targetKey ? folderOverride.revision : target?.folderRevision
  const [togglingRestricted, setTogglingRestricted] = useState(false)

  const [recipientQuery, setRecipientQuery] = useState("")
  const [recipients, setRecipients] = useState<TeamFileRecipient[]>([])
  const [selectedGranteeId, setSelectedGranteeId] = useState("")
  const [permission, setPermission] = useState<TeamFileGrantPermission>("read")
  const [expiryDays, setExpiryDays] = useState("never")
  const [submittingGrant, setSubmittingGrant] = useState(false)

  const [reviewingId, setReviewingId] = useState<string | null>(null)

  const targetWorkspaceId = target?.workspaceId ?? null
  const targetKind = target?.resourceKind ?? null
  const targetResourceId = target?.resourceId ?? null

  const codeText = (code: string) =>
    tFiles.has(`errors.${code}`) ? tFiles(`errors.${code}`) : tFiles("errors.unknown")
  const errorText = (error: unknown) => codeText(teamFilesErrorCode(error))

  const resource = useMemo(
    () =>
      open && session && targetWorkspaceId && targetKind && targetResourceId
        ? {
            client: session.client,
            workspaceId: targetWorkspaceId,
            resourceKind: targetKind,
            resourceId: targetResourceId,
          }
        : null,
    [open, session, targetWorkspaceId, targetKind, targetResourceId]
  )
  const access = useServerRead(
    useMemo(
      () => resource && (() => resource.client.resourceAccess(resource.workspaceId, resource)),
      [resource]
    )
  )
  // `undefined` is "not known": the server did not say, and refuses what is
  // not allowed when it is asked to do it.
  const canShare = access.value?.canShare
  const canManage =
    access.value?.canManage ?? (workspace?.role ? workspace.role === "maintainer" : undefined)
  const isMaintainer = canManage === true

  const grants = useServerRead(
    useMemo(
      () =>
        resource &&
        (() =>
          resource.client.listGrants(resource.workspaceId, {
            resourceKind: resource.resourceKind,
            resourceId: resource.resourceId,
          })),
      [resource]
    )
  )
  const requests = useServerRead(
    useMemo(
      () =>
        resource && isMaintainer
          ? async () => {
              const pending = await resource.client.listAccessRequests(resource.workspaceId, {
                status: "pending",
              })
              return pending.filter(
                (req) =>
                  req.resourceKind === resource.resourceKind &&
                  req.resourceId === resource.resourceId
              )
            }
          : null,
      [resource, isMaintainer]
    )
  )
  /** Whose grant was just taken away, and from what. */
  const [revoked, setRevoked] = useState<{
    from: NonNullable<typeof resource>
    userId: string
    person: string
  } | null>(null)
  const shownRevoked = revoked !== null && revoked.from === resource ? revoked : null
  const remaining = useServerRead(
    useMemo(
      () =>
        shownRevoked &&
        (() =>
          shownRevoked.from.client.personAccess(
            shownRevoked.from.workspaceId,
            shownRevoked.userId,
            {
              resourceKind: shownRevoked.from.resourceKind,
              resourceId: shownRevoked.from.resourceId,
            }
          )),
      [shownRevoked]
    )
  )
  /** Say why a write failed; a refusal means what it was offered on is out of date. */
  const failed = (error: unknown) => {
    toast.error(errorText(error))
    if (isTeamFilesError(error) && error.kind === "forbidden") access.reload()
  }

  const mayShare = canShare !== false
  useEffect(() => {
    // Somebody is chosen: the box holds their name, not a search.
    if (!open || !session || !mayShare || selectedGranteeId) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void session.client
        .listRecipients({
          q: recipientQuery.trim() || undefined,
          limit: RECIPIENT_LIMIT,
          signal: controller.signal,
        })
        .then((list) => {
          if (!controller.signal.aborted) setRecipients(list)
        })
        .catch(() => {
          // The people found for an earlier name are not an answer to this one.
          if (!controller.signal.aborted) setRecipients([])
        })
    }, 150)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [open, session, recipientQuery, mayShare, selectedGranteeId])

  const toggleRestricted = async (next: boolean) => {
    if (!session || !target || target.resourceKind !== "folder") return
    setTogglingRestricted(true)
    try {
      const updated = await session.client.updateFolder(target.workspaceId, target.resourceId, {
        restricted: next,
        ...(folderRevision !== undefined ? { baseRevision: folderRevision } : {}),
      })
      setFolderOverride({
        for: targetKey,
        restricted: updated.restricted,
        revision: updated.revision,
      })
      toast.success(
        updated.restricted ? t("access.restrictedEnabled") : t("access.restrictedDisabled")
      )
      remaining.reload()
      onChanged?.()
    } catch (error) {
      failed(error)
    } finally {
      setTogglingRestricted(false)
    }
  }

  const addGrant = async () => {
    const granteeUserId = (selectedGranteeId || recipientQuery).trim()
    if (!session || !target || !granteeUserId) return
    setSubmittingGrant(true)
    try {
      const expiresAt =
        expiryDays === "never" ? undefined : Date.now() + Number(expiryDays) * DAY_MS
      await session.client.upsertGrant(target.workspaceId, {
        resourceKind: target.resourceKind,
        resourceId: target.resourceId,
        granteeUserId,
        permission,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      })
      setSelectedGranteeId("")
      setRecipientQuery("")
      toast.success(t("access.grantSaved"))
      grants.reload()
      remaining.reload()
      onChanged?.()
    } catch (error) {
      failed(error)
    } finally {
      setSubmittingGrant(false)
    }
  }

  const revoke = async (grant: TeamFileGrant) => {
    if (!resource) return
    const userId = grant.granteeUserId
    try {
      await resource.client.revokeGrant(resource.workspaceId, grant.id)
      toast.success(t("access.grantRevoked"))
      setRevoked({ from: resource, userId, person: granteeNames.get(userId) ?? userId })
      grants.reload()
      onChanged?.()
    } catch (error) {
      failed(error)
    }
  }

  const recipientLabels = personLabels(recipients)
  const granteeNames = usePersonNames(grants.value?.map((grant) => grant.granteeUserId) ?? [])
  const requesterNames = usePersonNames(requests.value?.map((req) => req.requesterUserId) ?? [])

  const review = async (requestId: string, decision: AccessRequestDecision) => {
    if (!session || !target) return
    setReviewingId(requestId)
    try {
      await session.client.reviewAccessRequest(target.workspaceId, requestId, decision)
      toast.success(
        decision.decision === "approve" ? t("access.requestApproved") : t("access.requestDenied")
      )
      requests.reload()
      grants.reload()
      remaining.reload()
      onChanged?.()
    } catch (error) {
      failed(error)
    } finally {
      setReviewingId(null)
    }
  }

  const readOnly = !mayShare && !isMaintainer
  const mayRevoke = (grant: TeamFileGrant) =>
    isMaintainer ||
    grant.grantedByUserId === session?.userId ||
    (canManage === undefined && !access.pending)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[85vh] max-w-lg overflow-y-auto"
        data-testid="team-share-access-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldIcon className="size-4" aria-hidden />
            {target ? t("access.title", { name: target.name }) : null}
          </DialogTitle>
          <DialogDescription>
            {target
              ? t(readOnly ? "access.descriptionReadOnly" : "access.description", {
                  path: target.path,
                })
              : null}
          </DialogDescription>
        </DialogHeader>

        {target?.resourceKind === "folder" && isMaintainer ? (
          <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
            <div className="flex items-start gap-2">
              <LockIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
              <div>
                <Label htmlFor="team-folder-restricted-switch" className="text-sm font-medium">
                  {t("access.restrictedTitle")}
                </Label>
                <p className="text-xs text-muted-foreground">{t("access.restrictedHint")}</p>
              </div>
            </div>
            <Switch
              id="team-folder-restricted-switch"
              checked={restricted}
              disabled={togglingRestricted}
              onCheckedChange={(checked) => void toggleRestricted(checked)}
              data-testid="team-folder-restricted-switch"
            />
          </div>
        ) : null}

        <Tabs value={isMaintainer ? tab : "grants"} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="grants" data-testid="team-access-tab-grants">
              {t("access.tabs.people")}
            </TabsTrigger>
            {isMaintainer ? (
              <TabsTrigger value="requests" data-testid="team-access-tab-requests">
                {t("access.tabs.requests")}
                {requests.value?.length ? (
                  <Badge variant="secondary" className="ml-1.5 h-4 px-1 text-[10px]">
                    {requests.value.length}
                  </Badge>
                ) : null}
              </TabsTrigger>
            ) : null}
          </TabsList>

          <TabsContent value="grants" className="mt-3 flex flex-col gap-4">
            {session === null || !access.settled ? null : !mayShare ? (
              <p
                className="rounded-lg border p-3 text-sm text-muted-foreground"
                data-testid="team-access-cannot-share"
              >
                {t(
                  access.value?.restrictedFolderId && !isMaintainer
                    ? "access.cannotShareRestricted"
                    : access.value?.access === "read"
                      ? "access.cannotShareReadOnly"
                      : "access.cannotShareNow"
                )}
              </p>
            ) : (
              <div className="flex flex-col gap-2 rounded-lg border p-3">
                <Label htmlFor="team-access-recipient-input">{t("access.addPersonLabel")}</Label>
                <Input
                  id="team-access-recipient-input"
                  value={recipientQuery}
                  placeholder={t("access.recipientPlaceholder")}
                  onChange={(e) => {
                    setRecipientQuery(e.target.value)
                    setSelectedGranteeId("")
                  }}
                  data-testid="team-access-recipient-input"
                />
                {recipients.length > 0 ? (
                  <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
                    {recipients.map((person) => (
                      <Button
                        key={person.userId}
                        type="button"
                        size="sm"
                        variant={selectedGranteeId === person.userId ? "secondary" : "outline"}
                        className="h-6 px-2 text-xs"
                        onClick={() => {
                          setSelectedGranteeId(person.userId)
                          setRecipientQuery(recipientLabels.get(person.userId)!)
                        }}
                        data-testid={`team-access-recipient-${person.userId}`}
                      >
                        {recipientLabels.get(person.userId)}
                      </Button>
                    ))}
                  </div>
                ) : null}
                {recipients.length >= RECIPIENT_LIMIT ? (
                  <p
                    className="text-xs text-muted-foreground"
                    data-testid="team-access-recipients-more"
                  >
                    {t("access.moreRecipients")}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Select
                    value={permission}
                    onValueChange={(value) => setPermission(value as TeamFileGrantPermission)}
                  >
                    <SelectTrigger className="w-32" data-testid="team-access-permission">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="read">{t("access.permissions.read")}</SelectItem>
                      <SelectItem value="write">{t("access.permissions.write")}</SelectItem>
                    </SelectContent>
                  </Select>

                  <Select value={expiryDays} onValueChange={setExpiryDays}>
                    <SelectTrigger className="w-36" data-testid="team-access-expiry">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="never">{t("access.expiry.never")}</SelectItem>
                      <SelectItem value="7">{t("access.expiry.days", { days: 7 })}</SelectItem>
                      <SelectItem value="30">{t("access.expiry.days", { days: 30 })}</SelectItem>
                      <SelectItem value="90">{t("access.expiry.days", { days: 90 })}</SelectItem>
                    </SelectContent>
                  </Select>

                  <Button
                    size="sm"
                    disabled={submittingGrant || !(selectedGranteeId || recipientQuery).trim()}
                    onClick={() => void addGrant()}
                    data-testid="team-access-grant-submit"
                  >
                    <UserPlusIcon className="mr-1.5 size-3.5" aria-hidden />
                    {t("access.grantButton")}
                  </Button>
                </div>
              </div>
            )}

            {shownRevoked ? (
              <RemainingAccess
                person={shownRevoked.person}
                read={remaining}
                resourceId={shownRevoked.from.resourceId}
              />
            ) : null}

            <ServerList
              read={grants}
              testId="team-access-grants"
              emptyText={t("access.noGrants")}
              signedOut={session === null}
              codeText={codeText}
            >
              {(items) => (
                <ul className="flex flex-col gap-2" data-testid="team-access-grants-list">
                  {items.map((grant) => (
                    <li
                      key={grant.id}
                      className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm"
                      data-testid={`team-access-grant-${grant.id}`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-medium" title={grant.granteeUserId}>
                            {granteeNames.get(grant.granteeUserId) ?? grant.granteeUserId}
                          </span>
                          <Badge variant="outline">
                            {t(`access.permissions.${grant.permission}`)}
                          </Badge>
                        </div>
                        {grant.expiresAt ? (
                          <p className="text-xs text-muted-foreground">
                            {t("settings.tokens.expiresAt", {
                              date: format.dateTime(grant.expiresAt, { dateStyle: "medium" }),
                            })}
                          </p>
                        ) : null}
                      </div>
                      {mayRevoke(grant) ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-destructive hover:text-destructive"
                          onClick={() => void revoke(grant)}
                          aria-label={t("access.revokeButton")}
                          data-testid={`team-access-grant-revoke-${grant.id}`}
                        >
                          <Trash2Icon className="size-3.5" aria-hidden />
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </ServerList>
          </TabsContent>

          {isMaintainer ? (
            <TabsContent value="requests" className="mt-3 flex flex-col gap-2">
              <ServerList
                read={requests}
                testId="team-access-requests"
                emptyText={t("access.noRequests")}
                signedOut={session === null}
                codeText={codeText}
              >
                {(items) => (
                  <ul className="flex flex-col gap-2" data-testid="team-access-requests-list">
                    {items.map((req) => (
                      <li key={req.id} data-testid={`team-access-request-${req.id}`}>
                        <AccessRequestReview
                          request={req}
                          requesterName={requesterNames.get(req.requesterUserId)}
                          busy={reviewingId !== null}
                          onDecide={(decision) => void review(req.id, decision)}
                        />
                      </li>
                    ))}
                  </ul>
                )}
              </ServerList>
            </TabsContent>
          ) : null}
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
