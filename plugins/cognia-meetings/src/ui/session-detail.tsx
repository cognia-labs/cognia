"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  FolderOutput,
  MoreHorizontal,
  Play,
  RefreshCw,
  Save,
  Send,
  Square,
  Trash2,
} from "lucide-react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Label,
  Progress,
  Separator,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "@cognia/plugin-ui"
import { FEISHU_VC_REACTIONS, PLUGIN_ID, type FeishuVcReactionKey } from "../env"
import { openValidatedExternalUrl } from "../host-compat"
import type { MeetingRuntime } from "../runtime"
import { isQuarantinedAttendance, isTerminalAttendance } from "../state-machine"
import type { MeetingSession } from "../types"
import { ActionItemsPanel } from "./action-items-panel"
import { ArtifactPanel } from "./artifact-panel"
import { AskPanel } from "./ask-panel"
import { detectPluginLocale } from "./locale"
import {
  ArtifactBadge,
  AttendanceBadge,
  CaptureBadge,
  ModeBadge,
  PersonalEvidenceBadge,
} from "./status-badges"
import { TranscriptPanel } from "./transcript-panel"
import {
  useActiveMeetingState,
  useElapsedClock,
  useMeetingArtifacts,
  useMeetingOperations,
  useMeetingSegments,
} from "./use-meetings"

const NOTES_AUTOSAVE_DEBOUNCE_MS = 800

interface SessionDetailProps {
  runtime: MeetingRuntime
  session: MeetingSession
  initialHighlightedSegmentId?: string | null
  onBack: () => void
}

function triggerBrowserMarkdownDownload(filename: string, content: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

export function SessionDetail({
  runtime,
  session,
  initialHighlightedSegmentId,
  onBack,
}: SessionDetailProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const { context } = useActiveMeetingState()
  const segments = useMeetingSegments(runtime, session.id)
  const artifacts = useMeetingArtifacts(runtime, session.id)
  const operations = useMeetingOperations(runtime, session.id)

  const [tab, setTab] = useState(
    initialHighlightedSegmentId
      ? "transcript"
      : session.mode === "personal-entry" && session.coverage.segmentCount === 0
        ? "notes"
        : "transcript"
  )
  const [highlightedSegmentId, setHighlightedSegmentId] = useState<string | null>(
    initialHighlightedSegmentId ?? null
  )
  const [highlightSeq, setHighlightSeq] = useState(initialHighlightedSegmentId ? 1 : 0)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [statusToast, setStatusToast] = useState<string | null>(null)
  const [reconcileUserId, setReconcileUserId] = useState(session.readbackUserOpenId ?? "")
  const [manualInstanceId, setManualInstanceId] = useState(session.ref.instanceId ?? "")
  const [messageText, setMessageText] = useState("")
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)

  // P0-4: Debounced auto-save notes with dirtyRef so live polling never clobbers unsaved typing.
  const [notesDraft, setNotesDraft] = useState(session.notes ?? "")
  const [notesState, setNotesState] = useState<"saved" | "dirty" | "saving">("saved")
  const dirtyRef = useRef(false)
  const latestDraftRef = useRef(session.notes ?? "")
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sessionIdRef = useRef(session.id)

  // Reset draft only when switching to a different session.
  useEffect(() => {
    if (sessionIdRef.current !== session.id) {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      if (dirtyRef.current) {
        void runtime
          .updateNotes(sessionIdRef.current, latestDraftRef.current)
          .catch(() => undefined)
      }
      sessionIdRef.current = session.id
      dirtyRef.current = false
      const nextVal = session.notes ?? ""
      latestDraftRef.current = nextVal
      setNotesDraft(nextVal)
      setNotesState("saved")
    }
  }, [runtime, session.id, session.notes])

  // Sync external note updates ONLY when user has no unsaved local edits.
  useEffect(() => {
    if (!dirtyRef.current) {
      const incoming = session.notes ?? ""
      latestDraftRef.current = incoming
      setNotesDraft(incoming)
      setNotesState("saved")
    }
  }, [session.notes])

  // Flush pending dirty notes on unmount.
  useEffect(() => {
    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      if (dirtyRef.current) {
        void runtime
          .updateNotes(sessionIdRef.current, latestDraftRef.current)
          .catch(() => undefined)
      }
    }
  }, [runtime])

  // A new segment to open at (a search hit while this session is shown) opens
  // the transcript there; the initial one is already in the state above.
  const [openedAtSegmentId, setOpenedAtSegmentId] = useState(initialHighlightedSegmentId)
  if (openedAtSegmentId !== initialHighlightedSegmentId) {
    setOpenedAtSegmentId(initialHighlightedSegmentId)
    if (initialHighlightedSegmentId) {
      setTab("transcript")
      setHighlightedSegmentId(initialHighlightedSegmentId)
      setHighlightSeq((n) => n + 1)
    }
  }

  const persistNotesNow = useCallback(
    async (value: string, showFeedback = false) => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      setNotesState("saving")
      try {
        await runtime.updateNotes(session.id, value)
        if (latestDraftRef.current === value) {
          dirtyRef.current = false
          setNotesState("saved")
        }
        if (showFeedback) {
          const msg = t("notes.savedNotice")
          setStatusToast(msg)
          context?.ui?.showToast?.(msg, "success")
        }
      } catch (err) {
        setNotesState("dirty")
        setActionError(err instanceof Error ? err.message : String(err))
      }
    },
    [runtime, session.id, t, context]
  )

  const handleNotesChange = (value: string) => {
    setNotesDraft(value)
    latestDraftRef.current = value
    dirtyRef.current = true
    setNotesState("dirty")
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null
      void persistNotesNow(value, false)
    }, NOTES_AUTOSAVE_DEBOUNCE_MS)
  }

  const handleBack = () => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    if (dirtyRef.current) {
      dirtyRef.current = false
      void runtime.updateNotes(session.id, latestDraftRef.current).catch(() => undefined)
    }
    onBack()
  }

  const isBot = session.mode === "participant-bot"
  const isPersonal = session.mode === "personal-entry"
  const quarantined = isQuarantinedAttendance(session.attendance)
  const terminal = isTerminalAttendance(session.attendance)
  const isLive = isBot && session.attendance === "joined"
  const canSendText = isLive && runtime.getConfig().allowSendText
  const elapsed = useElapsedClock(
    session.coverage.captureStartedAt ?? session.updatedAt,
    isLive || (isBot && session.attendance === "waiting")
  )
  const capBytes = runtime.getConfig().maxRawBytesPerSession
  const capPercent = Math.min(100, Math.round((session.coverage.rawBytes / capBytes) * 100))
  const openTasksCount = (session.actionItems ?? []).filter((i) => !i.done).length

  const runAction = async (label: string, fn: () => Promise<unknown>, successNotice?: string) => {
    setBusyAction(label)
    setActionError(null)
    setStatusToast(null)
    try {
      await fn()
      if (successNotice) {
        setStatusToast(successNotice)
        context?.ui?.showToast?.(successNotice, "success")
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleSaveWorkspaceArtifact = async () => {
    await runAction(
      "export-artifact",
      () => runtime.exportToWorkspaceArtifact(session.id, detectPluginLocale()),
      t("export.savedToArtifacts")
    )
  }

  const handleDownloadMarkdown = async () => {
    await runAction("download-md", async () => {
      const md = await runtime.formatSessionMarkdown(session.id, detectPluginLocale())
      const slug = (session.ref.topic ?? session.ref.number ?? session.id)
        .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "-")
        .slice(0, 48)
      triggerBrowserMarkdownDownload(`${slug || "meeting"}.md`, md)
    })
  }

  const handleJumpToSegment = (segmentId: string) => {
    setTab("transcript")
    setHighlightedSegmentId(segmentId)
    setHighlightSeq((n) => n + 1)
  }

  const handleDelete = async (force: boolean) => {
    await runAction("delete", async () => {
      await runtime.deleteSession(session.id, { force })
      setDeleteDialogOpen(false)
      onBack()
    })
  }

  return (
    <div className="@container flex flex-col gap-3 p-2.5" data-testid="meeting-session-detail">
      {/* Top navigation & overflow menu */}
      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={handleBack}
          className="h-7 px-2 text-xs"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          {t("actions.back")}
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 w-7 p-0"
              aria-label={t("actions.more")}
              disabled={busyAction !== null}
            >
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48 text-xs">
            {isLive && (
              <>
                <DropdownMenuItem
                  onClick={() => void runAction("poll", () => runtime.pollSessionOnce(session.id))}
                >
                  <RefreshCw className="mr-2 size-3.5" aria-hidden="true" />
                  {t("actions.pollNow")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() =>
                    void runAction(
                      "extend",
                      () => runtime.extendDeadline(session.id, 30),
                      t("actions.extendedNotice")
                    )
                  }
                >
                  <Clock className="mr-2 size-3.5" aria-hidden="true" />
                  {t("actions.extend30m")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem onClick={() => void handleSaveWorkspaceArtifact()}>
              <FolderOutput className="mr-2 size-3.5" aria-hidden="true" />
              {t("export.saveArtifact")}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void handleDownloadMarkdown()}>
              <Download className="mr-2 size-3.5" aria-hidden="true" />
              {t("export.downloadMarkdown")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onClick={() => setDeleteDialogOpen(true)}
            >
              <Trash2 className="mr-2 size-3.5" aria-hidden="true" />
              {t("actions.delete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Title & Status Strip */}
      <div className="flex flex-col gap-1.5">
        <h2 className="truncate text-sm font-semibold tracking-tight">
          {session.ref.topic ?? session.ref.number ?? session.id}
        </h2>
        <div className="flex flex-wrap items-center gap-1" aria-live="polite">
          <ModeBadge mode={session.mode} />
          <Badge variant="outline" className="text-[10px]">
            {t(`provider.${session.provider}`)}
          </Badge>
          {isBot ? (
            <>
              <AttendanceBadge status={session.attendance} />
              <CaptureBadge status={session.capture} />
              <ArtifactBadge status={session.artifact} />
            </>
          ) : isPersonal ? (
            <PersonalEvidenceBadge evidence={session.personalEvidence} />
          ) : (
            <ArtifactBadge status={session.artifact} />
          )}
          {elapsed && (
            <Badge variant="outline" className="font-mono text-[10px] tabular-nums">
              {elapsed}
            </Badge>
          )}
        </div>
        <p className="truncate text-[11px] text-muted-foreground">
          {session.ref.number ? `#${session.ref.number}` : ""}
          {session.ref.instanceId ? ` · id ${session.ref.instanceId}` : ""}
          {session.ref.botDisplayName ? ` · ${session.ref.botDisplayName}` : ""}
          {session.ref.importSource ? ` · ${session.ref.importSource}` : ""}
          {isBot ? ` · gen ${session.generation}` : ""}
        </p>

        {isLive && (
          <div className="mt-0.5 flex items-center gap-2 text-[10px] text-muted-foreground">
            <Progress value={capPercent} className="h-1 flex-1" />
            <span className="tabular-nums">
              {t("banner.capacityUsed", { percent: capPercent })}
            </span>
          </div>
        )}
      </div>

      {/* Primary Action Bar */}
      <div className="flex flex-wrap items-center gap-1.5">
        {isBot && session.attendance === "prepared" && (
          <Button
            type="button"
            size="sm"
            disabled={busyAction !== null}
            onClick={() =>
              void runAction("join", () =>
                runtime.joinSession(session.id, {
                  expectedControlRevision: session.controlRevision,
                })
              )
            }
          >
            <Play className="size-3.5" aria-hidden="true" />
            {t("actions.joinBot")}
          </Button>
        )}

        {isBot && !terminal && session.attendance !== "prepared" && (
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={busyAction !== null}
            onClick={() =>
              void runAction("stop", () => runtime.stopSession(session.id, "user-stop"))
            }
          >
            <Square className="size-3.5" aria-hidden="true" />
            {t("actions.stopBot")}
          </Button>
        )}

        {(isLive || (isBot && session.attendance === "waiting")) && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busyAction !== null}
            onClick={() => void runAction("poll", () => runtime.pollSessionOnce(session.id))}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            {t("actions.pollNow")}
          </Button>
        )}

        {isPersonal && session.ref.officialUrl && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void openValidatedExternalUrl(context, session.ref.officialUrl!)}
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
            {t("personal.reopenLink")}
          </Button>
        )}

        {isPersonal && session.personalEvidence !== "user-confirmed" && (
          <Button
            type="button"
            size="sm"
            disabled={busyAction !== null}
            onClick={() =>
              void runAction("confirm-personal", () => runtime.confirmPersonalJoined(session.id))
            }
          >
            <CheckCircle2 className="size-3.5" aria-hidden="true" />
            {t("personal.markSelfConfirmed")}
          </Button>
        )}
      </div>

      {statusToast && (
        <Alert>
          <AlertDescription className="text-xs">{statusToast}</AlertDescription>
        </Alert>
      )}

      {(actionError || session.lastError) && (
        <Alert variant="destructive">
          <AlertTriangle className="size-3.5" aria-hidden="true" />
          <AlertTitle className="text-xs">
            {session.lastError ? t(`errorCode.${session.lastError.code}`) : t("errors.title")}
          </AlertTitle>
          <AlertDescription className="text-xs">
            {actionError ?? session.lastError?.message}
          </AlertDescription>
        </Alert>
      )}

      {/* Quarantine / Operator Reconciliation Card */}
      {quarantined && (
        <Card className="border-destructive/60 bg-destructive/5 shadow-none">
          <CardHeader className="p-3 pb-2">
            <CardTitle className="flex items-center gap-1.5 text-xs text-destructive">
              <AlertTriangle className="size-3.5" aria-hidden="true" />
              {t("recovery.title")}
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2.5 p-3 pt-0 text-xs">
            <p className="text-[11px] text-muted-foreground">{t("recovery.description")}</p>
            <div className="grid grid-cols-1 gap-2 @md:grid-cols-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="reconcile-user-id" className="text-[11px]">
                  {t("recovery.userOpenIdLabel")}
                </Label>
                <Input
                  id="reconcile-user-id"
                  value={reconcileUserId}
                  onChange={(e) => setReconcileUserId(e.target.value)}
                  placeholder="ou_..."
                  className="h-8 text-xs"
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="reconcile-instance-id" className="text-[11px]">
                  {t("recovery.instanceIdLabel")}
                </Label>
                <Input
                  id="reconcile-instance-id"
                  value={manualInstanceId}
                  onChange={(e) => setManualInstanceId(e.target.value)}
                  placeholder="7453201511283036672"
                  className="h-8 text-xs"
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busyAction !== null}
                onClick={() =>
                  void runAction("reconcile", () =>
                    runtime.reconcileSession({
                      sessionId: session.id,
                      readbackUserOpenId: reconcileUserId || undefined,
                      manualInstanceId: manualInstanceId || undefined,
                      stopIfFound: true,
                    })
                  )
                }
              >
                {t("recovery.reconcileAndLeave")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busyAction !== null}
                onClick={() =>
                  void runAction("confirm-removed", () =>
                    runtime.reconcileSession({
                      sessionId: session.id,
                      confirmExternalAbsence: true,
                    })
                  )
                }
              >
                {t("recovery.confirmHostRemoved")}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Optional Gated In-Meeting Text & Quick Reactions (P1 default OFF) */}
      {canSendText && (
        <Card className="shadow-none">
          <CardContent className="flex flex-col gap-2 p-2.5">
            <div className="flex items-center gap-1.5">
              <Input
                value={messageText}
                onChange={(e) => setMessageText(e.target.value)}
                placeholder={t("sendText.placeholder")}
                aria-label={t("sendText.placeholder")}
                className="h-8 text-xs"
              />
              <Button
                type="button"
                size="sm"
                disabled={busyAction !== null || !messageText.trim()}
                onClick={() =>
                  void runAction("send-text", async () => {
                    await runtime.sendInMeetingText(session.id, messageText)
                    setMessageText("")
                  })
                }
              >
                <Send className="size-3.5" aria-hidden="true" />
                {t("sendText.send")}
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {FEISHU_VC_REACTIONS.map((reaction) => (
                <Button
                  key={reaction.key}
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-[10px]"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction(
                      `react-${reaction.key}`,
                      () =>
                        runtime.sendInMeetingReaction(
                          session.id,
                          reaction.key as FeishuVcReactionKey
                        ),
                      t(reaction.labelKey)
                    )
                  }
                >
                  {t(reaction.labelKey)}
                </Button>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      <Separator />

      {/* 6 Responsive Workspace Tabs (3x2 on 256px narrow rail, 6x1 on wide) */}
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="grid h-auto w-full grid-cols-3 gap-1 p-1 @md:grid-cols-6">
          <TabsTrigger value="transcript" className="h-7 px-1.5 text-[11px]">
            {t("tabs.transcript")} ({session.coverage.segmentCount})
          </TabsTrigger>
          <TabsTrigger value="ask" className="h-7 px-1.5 text-[11px]">
            {t("tabs.ask")}
          </TabsTrigger>
          <TabsTrigger value="summary" className="h-7 px-1.5 text-[11px]">
            {t("tabs.summary")} ({artifacts?.length ?? 0})
          </TabsTrigger>
          <TabsTrigger value="tasks" className="h-7 px-1.5 text-[11px]">
            {t("tabs.tasks")}
            {openTasksCount > 0 ? ` (${openTasksCount})` : ""}
          </TabsTrigger>
          <TabsTrigger value="notes" className="h-7 px-1.5 text-[11px]">
            {t("tabs.notes")}
          </TabsTrigger>
          <TabsTrigger value="operations" className="h-7 px-1.5 text-[11px]">
            {t("tabs.operations")} ({operations?.length ?? 0})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="transcript" className="mt-2.5">
          <TranscriptPanel
            session={session}
            segments={segments}
            highlightedSegmentId={highlightedSegmentId}
            highlightSeq={highlightSeq}
            onToggleBookmark={(segmentId) => runtime.toggleSegmentBookmark(segmentId)}
            onRenameSpeaker={(match, newName) => runtime.renameSpeaker(session.id, match, newName)}
          />
        </TabsContent>

        <TabsContent value="ask" className="mt-2.5">
          <AskPanel runtime={runtime} session={session} onJumpToSegment={handleJumpToSegment} />
        </TabsContent>

        <TabsContent value="summary" className="mt-2.5">
          <ArtifactPanel
            runtime={runtime}
            session={session}
            artifacts={artifacts}
            onJumpToSegment={handleJumpToSegment}
            onSaveWorkspaceArtifact={handleSaveWorkspaceArtifact}
            onDownloadMarkdown={handleDownloadMarkdown}
          />
        </TabsContent>

        <TabsContent value="tasks" className="mt-2.5">
          <ActionItemsPanel
            runtime={runtime}
            session={session}
            onJumpToSegment={handleJumpToSegment}
          />
        </TabsContent>

        <TabsContent value="notes" className="mt-2.5 flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="session-private-notes" className="text-xs font-medium">
              {t("notes.label")}
            </Label>
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] text-muted-foreground">
                {notesState === "saving"
                  ? t("notes.saving")
                  : notesState === "dirty"
                    ? t("notes.unsaved")
                    : t("notes.autosaved")}
              </span>
              <Button
                type="button"
                size="sm"
                variant={notesState === "dirty" ? "default" : "outline"}
                className="h-7 gap-1 px-2 text-xs"
                disabled={notesState !== "dirty"}
                onClick={() => void persistNotesNow(notesDraft, true)}
              >
                <Save className="size-3" aria-hidden="true" />
                {notesState === "saved" ? t("notes.saved") : t("notes.save")}
              </Button>
            </div>
          </div>
          <Textarea
            id="session-private-notes"
            value={notesDraft}
            onChange={(e) => handleNotesChange(e.target.value)}
            placeholder={t("notes.placeholder")}
            rows={10}
            className="text-xs leading-relaxed"
          />
          <p className="text-[11px] text-muted-foreground">{t("notes.encryptedHint")}</p>
        </TabsContent>

        <TabsContent value="operations" className="mt-2.5">
          {!operations || operations.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("operations.empty")}</p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {operations.map((op) => (
                <li
                  key={op.operationId}
                  className="flex flex-col gap-0.5 rounded-lg border p-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">
                      {op.kind} · gen {op.generation}
                    </span>
                    <Badge
                      variant={
                        op.status === "succeeded"
                          ? "outline"
                          : op.status === "failed" || op.status === "unknown"
                            ? "destructive"
                            : "secondary"
                      }
                      className="text-[10px]"
                    >
                      {op.status}
                    </Badge>
                  </div>
                  {op.detail && <p className="text-[11px] text-muted-foreground">{op.detail}</p>}
                  {op.error && <p className="text-[11px] text-destructive">{op.error.message}</p>}
                </li>
              ))}
            </ul>
          )}
        </TabsContent>
      </Tabs>

      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent className="sm:max-w-sm" closeLabel={t("actions.close")}>
          <DialogHeader>
            <DialogTitle className="text-sm">{t("delete.title")}</DialogTitle>
            <DialogDescription className="text-xs">
              {terminal ? t("delete.confirmTerminal") : t("delete.confirmActiveWarning")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-1.5" closeLabel={t("actions.close")}>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setDeleteDialogOpen(false)}
            >
              {t("actions.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              onClick={() => void handleDelete(!terminal)}
            >
              {terminal ? t("actions.delete") : t("delete.forceDelete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
