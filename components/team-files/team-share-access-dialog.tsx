"use client"

/**
 * Direct recipient sharing, restricted folder toggle, and access request review
 * dialog for Team Files entries and persistent folders (F11b).
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"
import { CheckIcon, LockIcon, ShieldIcon, Trash2Icon, UserPlusIcon, XIcon } from "lucide-react"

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
import { useTeamFilesSession } from "@/hooks/team-files/use-team-files-client"
import { useTeamWorkspaces } from "@/hooks/team-files/use-team-workspaces"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { teamFilesErrorCode } from "@/lib/team-files/files-entries"
import type { TeamShareAccessDialogProps } from "@/types/modules/ports/team-files"
import type {
  TeamFileAccessRequest,
  TeamFileGrant,
  TeamFileGrantPermission,
  TeamFileRecipient,
} from "@/types/team-files"

const DAY_MS = 24 * 60 * 60 * 1000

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
  const isMaintainer = workspace?.role === "maintainer"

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

  const [grantsState, setGrantsState] = useState<{
    for: string
    items: TeamFileGrant[]
  } | null>(null)
  const [grantsReload, setGrantsReload] = useState(0)
  const [recipientQuery, setRecipientQuery] = useState("")
  const [recipients, setRecipients] = useState<TeamFileRecipient[]>([])
  const [selectedGranteeId, setSelectedGranteeId] = useState("")
  const [permission, setPermission] = useState<TeamFileGrantPermission>("read")
  const [expiryDays, setExpiryDays] = useState("never")
  const [submittingGrant, setSubmittingGrant] = useState(false)

  const [requestsState, setRequestsState] = useState<{
    for: string
    items: TeamFileAccessRequest[]
  } | null>(null)
  const [requestsReload, setRequestsReload] = useState(0)
  const [reviewingId, setReviewingId] = useState<string | null>(null)

  const grants = grantsState?.for === targetKey ? grantsState.items : []
  const grantsLoading = open && Boolean(session && targetKey) && grantsState?.for !== targetKey
  const requests = requestsState?.for === targetKey ? requestsState.items : []
  const requestsLoading =
    open && isMaintainer && Boolean(session && targetKey) && requestsState?.for !== targetKey

  const targetWorkspaceId = target?.workspaceId ?? null
  const targetKind = target?.resourceKind ?? null
  const targetResourceId = target?.resourceId ?? null

  const tFilesRef = useRef(tFiles)
  useEffect(() => {
    tFilesRef.current = tFiles
  }, [tFiles])

  const errorText = useCallback((error: unknown) => {
    const code = teamFilesErrorCode(error)
    const translate = tFilesRef.current
    return translate.has(`errors.${code}`)
      ? translate(`errors.${code}`)
      : translate("errors.unknown")
  }, [])

  useEffect(() => {
    if (!open || !session || !targetWorkspaceId || !targetKind || !targetResourceId || !targetKey)
      return
    let cancelled = false
    session.client
      .listGrants(targetWorkspaceId, {
        resourceKind: targetKind,
        resourceId: targetResourceId,
      })
      .then((list) => {
        if (!cancelled) setGrantsState({ for: targetKey, items: list })
      })
      .catch((error: unknown) => {
        if (!cancelled) toast.error(errorText(error))
      })
    return () => {
      cancelled = true
    }
  }, [
    open,
    session,
    targetWorkspaceId,
    targetKind,
    targetResourceId,
    targetKey,
    grantsReload,
    errorText,
  ])

  useEffect(() => {
    if (
      !open ||
      !session ||
      !targetWorkspaceId ||
      !targetKind ||
      !targetResourceId ||
      !targetKey ||
      !isMaintainer
    )
      return
    let cancelled = false
    session.client
      .listAccessRequests(targetWorkspaceId, { status: "pending" })
      .then((list) => {
        if (cancelled) return
        setRequestsState({
          for: targetKey,
          items: list.filter(
            (req) => req.resourceKind === targetKind && req.resourceId === targetResourceId
          ),
        })
      })
      .catch((error: unknown) => {
        if (!cancelled) toast.error(errorText(error))
      })
    return () => {
      cancelled = true
    }
  }, [
    open,
    session,
    targetWorkspaceId,
    targetKind,
    targetResourceId,
    targetKey,
    isMaintainer,
    requestsReload,
    errorText,
  ])

  useEffect(() => {
    if (!open || !session) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void session.client
        .listRecipients({
          q: recipientQuery.trim() || undefined,
          limit: 20,
          signal: controller.signal,
        })
        .then((list) => {
          if (!controller.signal.aborted) setRecipients(list)
        })
        .catch(() => undefined)
    }, 150)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [open, session, recipientQuery])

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
      onChanged?.()
    } catch (error) {
      toast.error(errorText(error))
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
      setGrantsReload((n) => n + 1)
      onChanged?.()
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setSubmittingGrant(false)
    }
  }

  const revoke = async (grantId: string) => {
    if (!session || !target) return
    try {
      await session.client.revokeGrant(target.workspaceId, grantId)
      toast.success(t("access.grantRevoked"))
      setGrantsReload((n) => n + 1)
      onChanged?.()
    } catch (error) {
      toast.error(errorText(error))
    }
  }

  const review = async (requestId: string, decision: "approve" | "deny") => {
    if (!session || !target) return
    setReviewingId(requestId)
    try {
      await session.client.reviewAccessRequest(target.workspaceId, requestId, { decision })
      toast.success(
        decision === "approve" ? t("access.requestApproved") : t("access.requestDenied")
      )
      setRequestsReload((n) => n + 1)
      setGrantsReload((n) => n + 1)
      onChanged?.()
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setReviewingId(null)
    }
  }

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
            {target ? t("access.description", { path: target.path }) : null}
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

        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="grants" data-testid="team-access-tab-grants">
              {t("access.tabs.people")}
            </TabsTrigger>
            {isMaintainer ? (
              <TabsTrigger value="requests" data-testid="team-access-tab-requests">
                {t("access.tabs.requests")}
                {requests.length > 0 ? (
                  <Badge variant="secondary" className="ml-1.5 h-4 px-1 text-[10px]">
                    {requests.length}
                  </Badge>
                ) : null}
              </TabsTrigger>
            ) : null}
          </TabsList>

          <TabsContent value="grants" className="mt-3 flex flex-col gap-4">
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
                <div className="flex flex-wrap gap-1">
                  {recipients.slice(0, 6).map((person) => (
                    <Button
                      key={person.userId}
                      type="button"
                      size="sm"
                      variant={selectedGranteeId === person.userId ? "secondary" : "outline"}
                      className="h-6 px-2 text-xs"
                      onClick={() => {
                        setSelectedGranteeId(person.userId)
                        setRecipientQuery(person.displayName)
                      }}
                      data-testid={`team-access-recipient-${person.userId}`}
                    >
                      {person.displayName}
                    </Button>
                  ))}
                </div>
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

            {grantsLoading ? (
              <p className="text-sm text-muted-foreground">{t("places.loading")}</p>
            ) : grants.length === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="team-access-grants-empty">
                {t("access.noGrants")}
              </p>
            ) : (
              <ul className="flex flex-col gap-2" data-testid="team-access-grants-list">
                {grants.map((grant) => (
                  <li
                    key={grant.id}
                    className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm"
                    data-testid={`team-access-grant-${grant.id}`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium">{grant.granteeUserId}</span>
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
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-destructive hover:text-destructive"
                      onClick={() => void revoke(grant.id)}
                      aria-label={t("access.revokeButton")}
                      data-testid={`team-access-grant-revoke-${grant.id}`}
                    >
                      <Trash2Icon className="size-3.5" aria-hidden />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </TabsContent>

          {isMaintainer ? (
            <TabsContent value="requests" className="mt-3 flex flex-col gap-2">
              {requestsLoading ? (
                <p className="text-sm text-muted-foreground">{t("places.loading")}</p>
              ) : requests.length === 0 ? (
                <p
                  className="text-sm text-muted-foreground"
                  data-testid="team-access-requests-empty"
                >
                  {t("access.noRequests")}
                </p>
              ) : (
                <ul className="flex flex-col gap-2" data-testid="team-access-requests-list">
                  {requests.map((req) => (
                    <li
                      key={req.id}
                      className="flex items-start justify-between gap-2 rounded-md border p-3 text-sm"
                      data-testid={`team-access-request-${req.id}`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-medium">{req.requesterUserId}</span>
                          <Badge variant="outline">
                            {t(`access.permissions.${req.requestedPermission}`)}
                          </Badge>
                        </div>
                        {req.reason ? (
                          <p className="mt-1 text-xs text-muted-foreground">{req.reason}</p>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={reviewingId !== null}
                          onClick={() => void review(req.id, "approve")}
                          data-testid={`team-access-approve-${req.id}`}
                        >
                          <CheckIcon className="mr-1 size-3.5" aria-hidden />
                          {t("access.approve")}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={reviewingId !== null}
                          onClick={() => void review(req.id, "deny")}
                          data-testid={`team-access-deny-${req.id}`}
                        >
                          <XIcon className="mr-1 size-3.5" aria-hidden />
                          {t("access.deny")}
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </TabsContent>
          ) : null}
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
