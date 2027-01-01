"use client"

/**
 * Side sheet of a conversation's sharing: starting it from a private one
 * (`shared-session-share.tsx`), and for a shared one its run, members,
 * invitations, files, approvals, audit and the way out. The server holds all of
 * the latter (`useSharedRoomControls`); each action asks again only for what it
 * changed.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import Dexie from "dexie"
import { useLiveQuery } from "dexie-react-hooks"
import { CheckIcon, LockIcon, UsersIcon } from "lucide-react"
import { useNow, useTranslations } from "next-intl"
import { toast } from "sonner"
import type { ApprovalRequest, ChatSession, SessionEvent } from "@cognia/agent-config-types"
import {
  RevokeShareLinksOption,
  useRevokeShareLinksAfterDelete,
} from "@/components/share/revoke-share-links-option"
import { Badge } from "@/components/ui/badge"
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
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { Surface } from "@/components/surface/surface"
import { useCollabFeature } from "@/hooks/collab/use-collab-feature"
import { useSharedChatAvailability } from "@/hooks/collab/use-shared-chat-enabled"
import { useSharedRoomControls } from "@/hooks/collab/use-shared-room-controls"
import {
  keepsSharedChatRunning,
  sharedChatInertMessageKey,
} from "@/lib/collab/shared-chat-availability"
import { ROOM_SILENCE_AUDIT_ACTION } from "@/lib/collab/shared-room-settings"
import { resolveRoomSettings } from "@/lib/chat/room/settings"
import { resolveCurrentCollabContext, type CurrentCollabContext } from "@/lib/collab/runtime-client"
import { sharedChatCacheKey } from "@/lib/collab/shared-chat-sync"
import {
  deleteSharedRoom,
  leaveSharedRoom,
  removeSharedRoomCopy,
  type SharedRoomExit,
  type SharedRoomRef,
} from "@/lib/collab/shared-room-exit"
import { getDb } from "@/lib/db/schema"
import { useChatStore } from "@/stores/chat"

import { SharedRoomInvites, type CreatedInvite } from "./shared-room-invites"
import { SharedRoomMembers } from "./shared-room-members"
import { SharedSessionFiles } from "./shared-session-files"
import { SharedInviteTokenForm } from "./shared-session-join"
import {
  SharedSessionShareForm,
  SharedSessionShareReview,
  useSharedSessionShare,
} from "./shared-session-share"
import { SharedToolDetailSetting } from "./shared-tool-detail-setting"

/** What to say about a copy that outlived its person's place in the room. */
const ENDED_KEYS = { left: "endedLeft", deleted: "endedDeleted", lost: "endedLost" } as const

interface Props {
  session: ChatSession
  /**
   * Open the sheet from outside (controlled). With `open` given, the panel's
   * own state steps aside and `onOpenChange` hears every change — the phone's
   * ⋮ menu opens it that way, so a private conversation does not need a row of
   * chrome for one lock button.
   */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /**
   * `inline` (default): the status badge, Request AI and the lock / users
   * trigger render where the panel is mounted. `none`: only the sheet — the
   * caller owns the way in.
   */
  trigger?: "inline" | "none"
}

export function SharedSessionPanel({
  session,
  open: openProp,
  onOpenChange,
  trigger = "inline",
}: Props) {
  const t = useTranslations("chatCollaboration")
  const now = useNow({ updateInterval: 60_000 }).getTime()
  const [online, setOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine)
  const [innerOpen, setInnerOpen] = useState(false)
  const open = openProp ?? innerOpen
  const onOpenChangeRef = useRef(onOpenChange)
  useEffect(() => {
    onOpenChangeRef.current = onOpenChange
  })
  const setOpen = useCallback((next: boolean) => {
    setInnerOpen(next)
    onOpenChangeRef.current?.(next)
  }, [])
  const [opened, setOpened] = useState<{ context: CurrentCollabContext | null } | null>(null)
  const [breakGlassReason, setBreakGlassReason] = useState("")
  const [rawEvents, setRawEvents] = useState<{
    sharedSessionId: string
    grantId: string
    events: SessionEvent[]
  } | null>(null)
  // One request, one operation id: a retry after a lost response reuses it,
  // so the server answers with the grant it already made instead of opening
  // a second one. A different reason is a different request.
  const breakGlassOperationRef = useRef<{ reason: string; id: string } | null>(null)
  const [createdInvite, setCreatedInvite] = useState<CreatedInvite | null>(null)
  const [confirming, setConfirming] = useState<"leave" | "delete" | null>(null)
  const [exiting, setExiting] = useState(false)
  const revokeShareLinks = useRevokeShareLinksAfterDelete()
  const [revokeLinkIds, setRevokeLinkIds] = useState<string[]>([])
  const confirmExit = (reason: "leave" | "delete" | null) => {
    setRevokeLinkIds([])
    setConfirming(reason)
  }
  const syncKey = session.collaboration
    ? sharedChatCacheKey(
        session.collaboration.orgId,
        session.collaboration.sessionId,
        session.collaboration.endpoint
      )
    : null
  const syncState = useLiveQuery(
    () => (syncKey ? getDb().collabChatSyncStates.get(syncKey) : undefined),
    [syncKey]
  )
  const latestUserMessage = useLiveQuery(async () => {
    if (!session.collaboration) return undefined
    // Corrections advance eventSequence without changing createdAt. Scan the
    // session newest-first for tie-breaking, retaining only the best match.
    let latest: { id: string; sequence: number } | undefined
    await getDb()
      .messages.where("[sessionId+createdAt]")
      .between([session.id, Dexie.minKey], [session.id, Dexie.maxKey])
      .reverse()
      .each(({ id, role, collaboration }) => {
        if (role !== "user" || !collaboration || collaboration.redactedAt) return
        const sequence = collaboration.eventSequence ?? 0
        if (!latest || sequence > latest.sequence) latest = { id, sequence }
      })
    return latest
  }, [session.id, Boolean(session.collaboration)])

  // An asleep room answers nobody, a request included (ADR-0177): the
  // button stays, inert, and says why. The server refuses it regardless.
  const roomAsleep = resolveRoomSettings(session).replyMode === "asleep"
  const requestAI = (takeover = false) => {
    if (!latestUserMessage || !navigator.onLine || roomAsleep) return
    window.dispatchEvent(
      new CustomEvent("cognia:shared-request-ai", {
        detail: { sessionId: session.id, messageId: latestUserMessage.id, takeover },
      })
    )
  }

  useEffect(() => {
    const updateOnline = () => setOnline(navigator.onLine)
    window.addEventListener("online", updateOnline)
    window.addEventListener("offline", updateOnline)
    return () => {
      window.removeEventListener("online", updateOnline)
      window.removeEventListener("offline", updateOnline)
    }
  }, [])

  // Usable while shared chat is offered, and while the server is only out of
  // reach: the panel already says "offline" and gates its own writes on it.
  // Otherwise the trigger stays, inert, and names the reason.
  const availability = useSharedChatAvailability()
  const featureEnabled = keepsSharedChatRunning(availability)
  const inertKey = sharedChatInertMessageKey(availability)
  const inertLabel = inertKey ? t(inertKey) : ""
  // Every opening asks who is signed in, whoever opened it: the inline trigger,
  // or a caller holding `open` (the phone's menu).
  const visible = open && featureEnabled
  useEffect(() => {
    if (!visible) return
    let cancelled = false
    void resolveCurrentCollabContext()
      .catch(() => null)
      .then((context) => {
        if (!cancelled) setOpened({ context })
      })
    return () => {
      cancelled = true
    }
  }, [visible])

  const binding = session.collaboration
  const signedIn = opened?.context ?? null
  const context =
    signedIn &&
    (!binding ||
      (binding.orgId === signedIn.orgId &&
        (!binding.endpoint || binding.endpoint === signedIn.client.baseUrl)))
      ? signedIn
      : null
  const ended = syncState?.ended
  const room = useSharedRoomControls(
    visible && !ended ? context : null,
    binding?.sessionId ?? null,
    roomAsleep
  )
  // Refused by the server, and the sync that removes such a copy has not run.
  const copyLeft = ended ?? (room.accessLost ? "lost" : null)
  const remote = room.session.value
  const title = remote?.title || session.title
  const members = room.members.value ?? []
  const queue = room.queue.value ?? []
  const pendingApprovals = (room.approvals.value ?? []).filter(
    (approval) => approval.status === "pending"
  )
  const audit = room.audit.value ?? []
  const canManage = room.may("session.manageMembers")
  const isLastOwner =
    room.me?.role === "owner" && members.filter((member) => member.role === "owner").length === 1

  const roomRef: SharedRoomRef | null = binding
    ? { localSessionId: session.id, orgId: binding.orgId, sharedSessionId: binding.sessionId }
    : null

  const closeCopy = () => {
    useChatStore.getState().closeSession(session.id)
    setOpen(false)
  }

  /** Run the server's half of an exit, and say how far the whole of it got. */
  const exit = async (
    reason: "left" | "deleted",
    step: () => Promise<SharedRoomExit>,
    messages: { done: string; failed: string }
  ) => {
    setExiting(true)
    try {
      const outcome = await step()
      // The snapshots made from this conversation outlive it on their own server.
      if (revokeLinkIds.length > 0) revokeShareLinks(revokeLinkIds)
      if (outcome === "gone") {
        toast.success(messages.done)
        closeCopy()
        return
      }
      // Shows the copy as left behind even when that could not be noted here.
      room.session.reload()
      toast.warning(t(ENDED_KEYS[reason]))
    } catch {
      toast.error(messages.failed)
    } finally {
      setExiting(false)
    }
  }

  const leaveConversation = () => {
    if (!context || !roomRef) return
    void exit("left", () => leaveSharedRoom(context.client, roomRef, context.userId), {
      done: t("leftConversation"),
      failed: t("leaveFailed"),
    })
  }

  const deleteSharedConversation = () => {
    if (!context || !roomRef || !remote) return
    void exit("deleted", () => deleteSharedRoom(context.client, roomRef, remote.revision), {
      done: t("deleteAccepted"),
      failed: t("deleteFailed"),
    })
  }

  const removeCopy = async () => {
    if (!roomRef) return
    setExiting(true)
    try {
      await removeSharedRoomCopy(roomRef, binding?.endpoint)
      toast.success(t("copyRemoved"))
      closeCopy()
    } catch {
      toast.error(t("removeCopyFailed"))
    } finally {
      setExiting(false)
    }
  }

  // A character-team room writes its turns locally through `useTeamChat`, and
  // a shared session's turns come from the server. Converting one leaves the
  // row as both, with nothing reconciling the two writers.
  const isTeamRoom = session.kind === "team"
  const share = useSharedSessionShare({ session, context, onShared: () => setOpen(false) })

  const resolveApproval = async (approval: ApprovalRequest, status: "approved" | "denied") => {
    if (!context || !session.collaboration) return
    try {
      await context.client.resolveSessionApproval(
        session.collaboration.orgId,
        session.collaboration.sessionId,
        approval.id,
        { status, baseRevision: approval.revision }
      )
      room.approvals.reload()
      room.audit.reload()
    } catch {
      room.approvals.reload()
      toast.error(t("approvalFailed"))
    }
  }

  const cancelQueueItem = async (itemId: string) => {
    if (!context || !session.collaboration) return
    try {
      await context.client.cancelSessionRunQueueItem(
        session.collaboration.orgId,
        session.collaboration.sessionId,
        itemId
      )
    } catch {
      toast.error(t("queueUpdateFailed"))
    }
    room.queue.reload()
  }

  const handleBreakGlass = async () => {
    const reason = breakGlassReason.trim()
    if (!context || !session.collaboration || reason.length < 8) return
    if (breakGlassOperationRef.current?.reason !== reason) {
      breakGlassOperationRef.current = { reason, id: `break-glass:${crypto.randomUUID()}` }
    }
    const operationId = breakGlassOperationRef.current.id
    try {
      const { orgId, sessionId } = session.collaboration
      const grant = await context.client.createSessionBreakGlassGrant(orgId, sessionId, {
        reason,
        durationMs: 15 * 60_000,
        operationId,
      })
      breakGlassOperationRef.current = null
      setBreakGlassReason("")
      toast.success(t("breakGlassGranted"))
      room.grants.reload()
      room.audit.reload()
      setRawEvents({
        sharedSessionId: sessionId,
        grantId: grant.id,
        events: await context.client.listSessionBreakGlassEvents(orgId, sessionId, grant.id),
      })
    } catch {
      toast.error(t("breakGlassFailed"))
    }
  }

  const endBreakGlass = async (grantId: string) => {
    if (!context || !session.collaboration) return
    try {
      const { orgId, sessionId } = session.collaboration
      await context.client.revokeSessionBreakGlassGrant(orgId, sessionId, grantId)
      setRawEvents((held) => (held?.grantId === grantId ? null : held))
      toast.success(t("breakGlassEnded"))
      room.audit.reload()
    } catch {
      toast.error(t("breakGlassEndFailed"))
    }
    room.grants.reload()
  }

  const openBreakGlassGrants = (room.grants.value ?? []).filter(
    (grant) => grant.revokedAt == null && grant.expiresAt > now
  )
  const breakGlassEvents =
    rawEvents && rawEvents.sharedSessionId === binding?.sessionId ? rawEvents.events : []

  const isShared = Boolean(session.collaboration)
  // The server's rollout decision for this org and workspace. It can only
  // narrow what detection and the preference allow, and the server re-checks
  // every write regardless; these gates say why before the click, not after.
  const collabWorkspaceId = session.collaboration?.workspaceId ?? session.projectId ?? null
  const chatGate = useCollabFeature("shared-chat", collabWorkspaceId)
  const runGate = useCollabFeature("shared-chat-execution", collabWorkspaceId)
  const tCaps = useTranslations("collabCapabilities")
  const gateReason = (gate: typeof chatGate) =>
    gate.decision?.reason ? tCaps(`reason.${gate.decision.reason}`) : undefined
  return (
    <Sheet
      open={visible}
      onOpenChange={(nextOpen) => {
        if (!featureEnabled) return
        setOpen(nextOpen)
      }}
    >
      {trigger === "inline" && isShared && featureEnabled ? (
        <>
          <Badge variant={syncState?.connected ? "secondary" : "outline"} role="status">
            {syncState?.connected ? t("connected") : t("connectionStale")}
          </Badge>
          <Button
            variant="outline"
            size="sm"
            disabled={!latestUserMessage || !runGate.canStart || roomAsleep}
            title={
              roomAsleep ? t("roomAsleep") : runGate.canStart ? undefined : gateReason(runGate)
            }
            data-unavailable={
              roomAsleep ? "room_asleep" : runGate.canStart ? undefined : runGate.decision?.reason
            }
            onClick={() => requestAI()}
          >
            {t("requestAI")}
          </Button>
        </>
      ) : null}
      {trigger === "inline" ? (
        <SheetTrigger asChild>
          {/* Icon-only. This trigger sits in the conversation header, which on
            desktop is projected into the title bar next to the workspace pill
            and the route history — and it was the one control there carrying a
            permanent text label. In the default state that label is the word
            for "nothing is shared", and with shared chat not offered it grew
            to a whole disabled sentence, so the bar's widest chunk
            of chrome was also its least informative. The lock / users icon
            already carries the state; the words moved to `title`, which is
            where every other control in that row keeps them. */}
          <Button
            variant="ghost"
            size="icon"
            className="size-7 shrink-0 text-muted-foreground"
            disabled={!featureEnabled}
            title={featureEnabled ? (isShared ? t("shared") : t("private")) : inertLabel}
            aria-label={
              featureEnabled
                ? isShared
                  ? t("openSharedSession")
                  : t("openPrivateSession")
                : inertLabel
            }
            data-unavailable={
              featureEnabled
                ? undefined
                : availability.state === "unavailable"
                  ? availability.reason
                  : "checking"
            }
          >
            {isShared ? <UsersIcon className="size-3.5" /> : <LockIcon className="size-3.5" />}
          </Button>
        </SheetTrigger>
      ) : null}
      <SheetContent className="sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>{isShared ? t("sharedTitle") : t("privateTitle")}</SheetTitle>
          <SheetDescription>
            {isShared ? t("sharedDescription") : t("privateDescription")}
          </SheetDescription>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1 px-4 pb-6">
          {roomRef && copyLeft ? (
            <div className="space-y-4 py-4" data-testid="shared-copy-left">
              <p className="text-sm">{t(ENDED_KEYS[copyLeft])}</p>
              <Button
                variant="outline"
                className="w-full"
                disabled={exiting}
                onClick={() => void removeCopy()}
              >
                {t("removeCopy")}
              </Button>
            </div>
          ) : !opened || room.loading ? (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Spinner className="size-4" /> {t("loading")}
            </div>
          ) : !context ? (
            <p className="py-6 text-sm text-muted-foreground">{t("notConfigured")}</p>
          ) : !isShared ? (
            <div className="space-y-4 py-4">
              <SharedSessionShareForm share={share} disabled={isTeamRoom || !chatGate.canStart} />
              <Surface className="rounded-lg border border-transparent bg-muted/50 p-3">
                <SharedInviteTokenForm variant="outline" onJoined={() => setOpen(false)} />
              </Surface>
              {!online ? <p className="text-sm text-muted-foreground">{t("offlineHint")}</p> : null}
              {isTeamRoom ? (
                <p className="text-sm text-muted-foreground">{t("teamRoomConversion")}</p>
              ) : null}
              {/* Disabled and explained rather than hidden: a missing button
                  cannot distinguish "not for this conversation" from "broken". */}
              {!chatGate.canStart ? (
                <p
                  className="text-sm text-muted-foreground"
                  data-testid="shared-convert-unavailable"
                >
                  {gateReason(chatGate)}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="space-y-6 py-4">
              {room.failed ? (
                <div className="flex items-center gap-2 text-sm" role="alert">
                  <span className="min-w-0 flex-1">{t("loadFailed")}</span>
                  <Button size="sm" variant="outline" onClick={room.retry}>
                    {t("retry")}
                  </Button>
                </div>
              ) : null}
              <section className="space-y-3" aria-labelledby="shared-run-heading">
                <h3 id="shared-run-heading" className="text-sm font-semibold">
                  {t("runCoordination")}
                </h3>
                {room.lease.value ? (
                  <Surface className="rounded-lg border border-transparent bg-muted/50 p-3 text-sm">
                    <div className="flex items-center gap-2">
                      <Badge>{t("running")}</Badge>
                      <span className="truncate">
                        {t("runHost", { user: room.lease.value.holderUserId })}
                      </span>
                    </div>
                  </Surface>
                ) : (
                  <p className="text-sm text-muted-foreground">{t("noActiveRun")}</p>
                )}
                {queue.length ? (
                  <div className="space-y-2">
                    {queue.map((item) => (
                      <Surface
                        key={item.id}
                        className="flex items-center gap-2 rounded-lg border border-transparent bg-muted/50 p-2 text-sm"
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {t("queuedBy", {
                            position: item.position,
                            user: item.requestedByUserId,
                          })}
                        </span>
                        {(item.requestedByUserId === context.userId || canManage) &&
                        item.status === "queued" ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void cancelQueueItem(item.id)}
                          >
                            {t("cancelQueued")}
                          </Button>
                        ) : null}
                      </Surface>
                    ))}
                  </div>
                ) : null}
                {room.me &&
                room.me.role !== "viewer" &&
                queue.some((item) => item.status === "queued") ? (
                  <Button
                    variant="outline"
                    disabled={!latestUserMessage || !runGate.canStart}
                    title={runGate.canStart ? undefined : gateReason(runGate)}
                    onClick={() => requestAI(true)}
                  >
                    {t("takeoverExecution")}
                  </Button>
                ) : null}
              </section>

              <section className="space-y-3" aria-labelledby="shared-members-heading">
                {binding ? (
                  <SharedRoomMembers
                    client={context.client}
                    orgId={binding.orgId}
                    sessionId={binding.sessionId}
                    title={title}
                    members={room.members}
                    me={room.me}
                    canManage={canManage}
                  />
                ) : null}
                {remote && session.collaboration ? (
                  <SharedToolDetailSetting
                    client={context.client}
                    orgId={session.collaboration.orgId}
                    session={remote}
                    canChange={room.may("session.manageSettings")}
                    onChanged={(next) => room.session.revise(() => next)}
                  />
                ) : null}
              </section>

              {room.may("files.readLive") && session.collaboration ? (
                <SharedSessionFiles
                  key={`${session.collaboration.orgId}/${session.collaboration.sessionId}`}
                  client={context.client}
                  orgId={session.collaboration.orgId}
                  sessionId={session.collaboration.sessionId}
                  role={room.me?.role ?? null}
                  canRemoveHost={room.may("files.share")}
                />
              ) : null}

              {canManage && binding ? (
                <SharedRoomInvites
                  client={context.client}
                  orgId={binding.orgId}
                  sessionId={binding.sessionId}
                  invites={room.invites}
                  created={createdInvite}
                  onCreated={setCreatedInvite}
                  blocked={chatGate.canStart ? undefined : { reason: gateReason(chatGate) }}
                />
              ) : null}

              <section className="space-y-3" aria-labelledby="shared-approvals-heading">
                <h3 id="shared-approvals-heading" className="text-sm font-semibold">
                  {t("approvals")}
                </h3>
                {pendingApprovals.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t("noPendingApprovals")}</p>
                ) : (
                  pendingApprovals.map((approval) => {
                    const allowed = room.may(
                      approval.risk === "high" ? "run.approveHighRisk" : "run.approveOrdinary"
                    )
                    return (
                      <Surface
                        key={approval.id}
                        className="rounded-lg border border-transparent bg-muted/50 p-3 text-sm"
                      >
                        <div className="flex items-center gap-2">
                          <span className="min-w-0 flex-1 truncate font-medium">
                            {approval.action}
                          </span>
                          <Badge variant={approval.risk === "high" ? "destructive" : "secondary"}>
                            {t(`risk.${approval.risk}`)}
                          </Badge>
                        </div>
                        {allowed ? (
                          <div className="mt-3 flex gap-2">
                            <Button
                              size="sm"
                              className="gap-1"
                              onClick={() => void resolveApproval(approval, "approved")}
                            >
                              <CheckIcon className="size-3.5" /> {t("approve")}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => void resolveApproval(approval, "denied")}
                            >
                              {t("deny")}
                            </Button>
                          </div>
                        ) : null}
                      </Surface>
                    )
                  })
                )}
              </section>

              {audit.length ? (
                <section className="space-y-3" aria-labelledby="shared-audit-heading">
                  <h3 id="shared-audit-heading" className="text-sm font-semibold">
                    {t("audit")}
                  </h3>
                  <div className="space-y-2">
                    {audit.slice(0, 20).map((event) => (
                      <Surface
                        key={event.id}
                        className="rounded-lg border border-transparent bg-muted/50 p-2 text-xs"
                      >
                        {event.action === ROOM_SILENCE_AUDIT_ACTION ? (
                          // A silence verdict is no authorization decision:
                          // it says the room stayed quiet, and why.
                          <>
                            <div className="flex items-center gap-2">
                              <Badge variant="outline">{t("silenceVerdict")}</Badge>
                              <span className="truncate font-medium">{event.action}</span>
                            </div>
                            <p
                              className="mt-1 text-muted-foreground"
                              data-testid="shared-audit-silence"
                            >
                              {t(
                                event.trigger === "request"
                                  ? "silenceVerdictRequest"
                                  : "silenceVerdictMessage",
                                { user: event.actorUserId }
                              )}
                            </p>
                          </>
                        ) : (
                          <>
                            <div className="flex items-center gap-2">
                              <Badge variant={event.allowed ? "secondary" : "destructive"}>
                                {event.allowed ? t("allowed") : t("denied")}
                              </Badge>
                              <span className="truncate font-medium">{event.action}</span>
                            </div>
                            <p className="mt-1 text-muted-foreground">
                              {t("auditActor", { user: event.actorUserId, reason: event.reason })}
                            </p>
                          </>
                        )}
                      </Surface>
                    ))}
                  </div>
                </section>
              ) : null}

              {room.isOrgAdmin ? (
                <section className="space-y-3" aria-labelledby="shared-break-glass-heading">
                  <h3 id="shared-break-glass-heading" className="text-sm font-semibold">
                    {t("breakGlass")}
                  </h3>
                  <div className="space-y-2 rounded-lg border border-destructive/40 p-3">
                    <p className="text-xs text-muted-foreground">{t("breakGlassWarning")}</p>
                    <Label htmlFor="break-glass-reason">{t("breakGlassReason")}</Label>
                    <Input
                      id="break-glass-reason"
                      value={breakGlassReason}
                      onChange={(event) => setBreakGlassReason(event.target.value)}
                    />
                    <Button
                      variant="destructive"
                      className="w-full"
                      disabled={breakGlassReason.trim().length < 8}
                      onClick={() => void handleBreakGlass()}
                    >
                      {t("breakGlassAction")}
                    </Button>
                    {openBreakGlassGrants.length ? (
                      <ul className="space-y-1" aria-label={t("breakGlassOpenGrants")}>
                        {openBreakGlassGrants.map((grant) => (
                          <li key={grant.id} className="flex items-center gap-2 text-xs">
                            <span className="flex-1">
                              {t("breakGlassOpenUntil", {
                                user: grant.grantedToUserId,
                                date: new Date(grant.expiresAt).toLocaleString(),
                              })}
                            </span>
                            <Button
                              size="sm"
                              variant="outline"
                              aria-label={t("breakGlassEndLabel", { user: grant.grantedToUserId })}
                              onClick={() => void endBreakGlass(grant.id)}
                            >
                              {t("breakGlassEnd")}
                            </Button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {breakGlassEvents.length ? (
                      <div className="max-h-64 space-y-2 overflow-auto" aria-label={t("rawEvents")}>
                        {breakGlassEvents.map((event) => (
                          <pre
                            key={event.id}
                            className="whitespace-pre-wrap rounded bg-muted p-2 text-xs"
                          >
                            {JSON.stringify(event, null, 2)}
                          </pre>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </section>
              ) : null}

              {room.me ? (
                <div className="space-y-2">
                  {isLastOwner ? (
                    <p className="text-sm text-muted-foreground">{t("transferBeforeLeaving")}</p>
                  ) : null}
                  <Button
                    variant="outline"
                    className="w-full"
                    disabled={isLastOwner || exiting}
                    onClick={() => confirmExit("leave")}
                  >
                    {t("leaveConversation")}
                  </Button>
                </div>
              ) : null}
              {room.may("session.delete") ? (
                <Button
                  variant="destructive"
                  className="w-full"
                  disabled={exiting}
                  onClick={() => confirmExit("delete")}
                >
                  {t("deleteConversation")}
                </Button>
              ) : null}
            </div>
          )}
        </ScrollArea>
      </SheetContent>
      <AlertDialog
        open={confirming !== null}
        onOpenChange={(next) => {
          if (!next) confirmExit(null)
        }}
      >
        {confirming ? (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {confirming === "leave" ? t("leaveTitle", { title }) : t("deleteTitle")}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t(confirming === "leave" ? "leaveWarning" : "deleteWarning")}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <RevokeShareLinksOption
              sessionIds={[session.id]}
              selected={revokeLinkIds}
              onSelectedChange={setRevokeLinkIds}
            />
            <AlertDialogFooter>
              <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={confirming === "leave" ? leaveConversation : deleteSharedConversation}
              >
                {t(confirming === "leave" ? "confirmLeave" : "confirmDelete")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>
      <SharedSessionShareReview share={share} />
    </Sheet>
  )
}
