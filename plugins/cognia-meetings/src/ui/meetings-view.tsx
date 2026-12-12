"use client"

import { useEffect, useMemo, useState } from "react"
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CalendarClock,
  ExternalLink,
  FileInput,
  KeyRound,
  Link2,
  Plug,
  Plus,
  Search,
  UserCheck,
  Video,
} from "lucide-react"
import type { PluginViewProps } from "@cognia/plugin-sdk"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import {
  Badge,
  Button,
  Card,
  CardContent,
  Fade,
  Input,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  cn,
} from "@cognia/plugin-ui"
import { PLUGIN_ID } from "../env"
import { parseMeetingInputOrInvitation } from "../invite-parser"
import { isActiveOrUnresolvedAttendance, isQuarantinedAttendance } from "../state-machine"
import { formatSegmentTime } from "../summary"
import type { MeetingRuntime } from "../runtime"
import type { MeetingSession, TranscriptSearchHit } from "../types"
import { ActiveMeetingBanner } from "./active-banner"
import { ConnectionPanel } from "./connection-panel"
import { CreateSessionDialog } from "./create-session-dialog"
import { ImportTranscriptDialog } from "./import-transcript-dialog"
import { PersonalEntryPanel } from "./personal-entry-panel"
import { SchedulePanel } from "./schedule-panel"
import { SessionDetail } from "./session-detail"
import {
  ArtifactBadge,
  AttendanceBadge,
  CaptureBadge,
  ModeBadge,
  PersonalEvidenceBadge,
} from "./status-badges"
import {
  useActiveMeetingState,
  useFeishuBotConnections,
  useMeetingSchedules,
  useMeetingSessions,
} from "./use-meetings"

type SessionFilter = "all" | "active" | "bot" | "personal" | "imported" | "alerts"

function SessionListItem({
  session,
  onSelect,
}: {
  session: MeetingSession
  onSelect: (id: string) => void
}) {
  const t = usePluginTranslations(PLUGIN_ID)
  const isBot = session.mode === "participant-bot"
  const isPersonal = session.mode === "personal-entry"
  const quarantined = isQuarantinedAttendance(session.attendance)
  const isLive = isBot && session.attendance === "joined"

  return (
    <Card
      className={cn(
        "cursor-pointer shadow-none transition-colors hover:border-border hover:bg-accent/30",
        quarantined && "border-l-2 border-l-destructive",
        isLive && "border-l-2 border-l-emerald-500"
      )}
    >
      <CardContent className="p-2.5">
        <button
          type="button"
          className="flex w-full flex-col gap-1.5 text-left"
          onClick={() => onSelect(session.id)}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs font-medium">
              {session.ref.topic ?? session.ref.number ?? session.id}
            </span>
            <Badge variant="outline" className="shrink-0 text-[10px]">
              {t(`provider.${session.provider}`)}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <ModeBadge mode={session.mode} />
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
          </div>
          <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span className="truncate font-mono text-[10px]">
              {session.ref.number
                ? `#${session.ref.number}`
                : (session.ref.importSource ?? session.ref.officialUrl ?? "")}
            </span>
            <span className="shrink-0 tabular-nums">
              {session.coverage.segmentCount > 0
                ? t("sessions.segmentCount", { count: session.coverage.segmentCount })
                : new Date(session.updatedAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
            </span>
          </div>
        </button>
      </CardContent>
    </Card>
  )
}

export function MeetingsView(_props: PluginViewProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const { runtime } = useActiveMeetingState()
  const sessions = useMeetingSessions(runtime)
  const schedules = useMeetingSchedules(runtime)
  const botConnections = useFeishuBotConnections(runtime)

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  const [selectedSegmentId, setSelectedSegmentId] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState("sessions")
  const [createOpen, setCreateOpen] = useState(false)
  const [createInitialTarget, setCreateInitialTarget] = useState<string | undefined>(undefined)
  const [createInitialTopic, setCreateInitialTopic] = useState<string | undefined>(undefined)
  const [createInitialPassword, setCreateInitialPassword] = useState<string | undefined>(undefined)
  const [importOpen, setImportOpen] = useState(false)
  const [quickInput, setQuickInput] = useState("")
  const [quickBusy, setQuickBusy] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [filter, setFilter] = useState<SessionFilter>("all")
  const [transcriptSearch, setTranscriptSearch] = useState<{
    runtime: MeetingRuntime
    term: string
    hits: TranscriptSearchHit[]
  } | null>(null)

  const quickParsed = useMemo(() => {
    const trimmed = quickInput.trim()
    if (!trimmed) return null
    try {
      const invitation = parseMeetingInputOrInvitation(trimmed)
      return { ok: true as const, invitation }
    } catch {
      return { ok: false as const }
    }
  }, [quickInput])

  // Debounced cross-meeting transcript search. Only a settled search sets
  // state; whether one is pending is derived from the query it answered.
  const searchTerm = searchQuery.trim()
  const searchable = runtime !== null && searchTerm.length >= 2
  useEffect(() => {
    if (!runtime || searchTerm.length < 2) return
    let alive = true
    const timer = setTimeout(() => {
      void runtime
        .searchTranscripts(searchTerm, 15)
        .catch((): TranscriptSearchHit[] => [])
        .then((hits) => {
          if (alive) setTranscriptSearch({ runtime, term: searchTerm, hits })
        })
    }, 150)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [runtime, searchTerm])
  const searchOfRuntime = transcriptSearch?.runtime === runtime ? transcriptSearch : null
  // The previous hits stay listed while the next search is pending.
  const transcriptHits = searchable ? (searchOfRuntime?.hits ?? []) : []
  const searchingHits = searchable && searchOfRuntime?.term !== searchTerm

  const metrics = useMemo(() => {
    const list = sessions ?? []
    const upcoming = (schedules ?? []).filter(
      (s) => s.status === "upcoming" || s.status === "notified"
    ).length
    const active = list.filter(
      (s) => s.mode === "participant-bot" && isActiveOrUnresolvedAttendance(s.attendance)
    )
    const alerts = list.filter((s) => isQuarantinedAttendance(s.attendance)).length
    const transcripts = list.reduce((sum, s) => sum + s.coverage.segmentCount, 0)
    const summaries = list.filter((s) => s.artifact === "ready" || s.artifact === "partial").length
    return { active, upcoming, alerts, transcripts, summaries }
  }, [sessions, schedules])

  const filteredSessions = useMemo(() => {
    const list = sessions ?? []
    const needle = searchQuery.trim().toLowerCase()
    return list.filter((s) => {
      if (filter === "active" && !isActiveOrUnresolvedAttendance(s.attendance)) return false
      if (filter === "bot" && s.mode !== "participant-bot") return false
      if (filter === "personal" && s.mode !== "personal-entry") return false
      if (filter === "imported" && s.mode !== "artifact-import") return false
      if (filter === "alerts" && !isQuarantinedAttendance(s.attendance)) return false
      if (!needle) return true
      return (
        (s.ref.topic ?? "").toLowerCase().includes(needle) ||
        (s.ref.number ?? "").toLowerCase().includes(needle) ||
        (s.ref.importSource ?? "").toLowerCase().includes(needle) ||
        (s.notes ?? "").toLowerCase().includes(needle) ||
        s.provider.toLowerCase().includes(needle)
      )
    })
  }, [sessions, searchQuery, filter])

  const openSession = (sessionId: string, segmentId?: string | null) => {
    setSelectedSessionId(sessionId)
    setSelectedSegmentId(segmentId ?? null)
  }

  if (!runtime) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
        <Video className="size-6" aria-hidden="true" />
        <p>{t("ui.inactive")}</p>
      </div>
    )
  }

  const selectedSession = selectedSessionId
    ? sessions?.find((s) => s.id === selectedSessionId)
    : undefined

  if (selectedSession) {
    return (
      <Fade key={selectedSession.id} duration="fast">
        <SessionDetail
          runtime={runtime}
          session={selectedSession}
          initialHighlightedSegmentId={selectedSegmentId}
          onBack={() => {
            setSelectedSessionId(null)
            setSelectedSegmentId(null)
          }}
        />
      </Fade>
    )
  }

  const handleQuickPersonalOpen = async () => {
    if (!quickParsed?.ok) return
    setQuickBusy(true)
    try {
      const res = await runtime.openPersonalEntry({
        target: quickInput.trim(),
        topic: quickParsed.invitation.topic,
        preferDeepLink: true,
      })
      setQuickInput("")
      openSession(res.session.id)
    } finally {
      setQuickBusy(false)
    }
  }

  const handleQuickPrepareBot = () => {
    if (!quickParsed?.ok) return
    setCreateInitialTarget(
      quickParsed.invitation.link.meetingNumber ?? quickParsed.invitation.link.officialUrl
    )
    setCreateInitialTopic(quickParsed.invitation.topic ?? "")
    setCreateInitialPassword(quickParsed.invitation.transientPassword ?? "")
    setQuickInput("")
    setCreateOpen(true)
  }

  const filterChips: Array<{ id: SessionFilter; labelKey: string; badge?: number }> = [
    { id: "all", labelKey: "filter.all" },
    { id: "active", labelKey: "filter.active", badge: metrics.active.length || undefined },
    { id: "bot", labelKey: "filter.bot" },
    { id: "personal", labelKey: "filter.personal" },
    { id: "imported", labelKey: "filter.imported" },
    ...(metrics.alerts > 0
      ? [{ id: "alerts" as const, labelKey: "filter.alerts", badge: metrics.alerts }]
      : []),
  ]

  return (
    <div className="@container flex min-h-full flex-col gap-2.5 p-2.5" data-testid="meetings-view">
      {/* Compact Header (host header hidden via manifest hideHeader: true) */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Video className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <h1 className="truncate text-sm font-semibold tracking-tight">{t("ui.title")}</h1>
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1 px-2 text-[11px]"
            onClick={() => setImportOpen(true)}
          >
            <FileInput className="size-3.5" aria-hidden="true" />
            <span className="truncate">{t("actions.importTranscript")}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1 px-2 text-[11px]"
            onClick={() => {
              setCreateInitialTarget(undefined)
              setCreateInitialTopic(undefined)
              setCreateInitialPassword(undefined)
              setCreateOpen(true)
            }}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            <span className="truncate">{t("actions.newBotMeeting")}</span>
          </Button>
        </div>
      </div>

      {/* Pinned Active / Quarantined Live Banner(s) */}
      {metrics.active.map((activeSession) => (
        <ActiveMeetingBanner
          key={activeSession.id}
          runtime={runtime}
          session={activeSession}
          onOpen={(id) => openSession(id)}
        />
      ))}

      {/* Compact KPI Summary Strip (2x2 on 256px narrow rail, 4x1 on wider panels) */}
      <div className="grid grid-cols-2 gap-1.5 @md:grid-cols-4">
        {[
          { label: t("kpi.active"), value: metrics.active.length, alert: metrics.alerts > 0 },
          { label: t("kpi.upcoming"), value: metrics.upcoming },
          { label: t("kpi.segments"), value: metrics.transcripts },
          { label: t("kpi.summaries"), value: metrics.summaries },
        ].map((stat) => (
          <div
            key={stat.label}
            className={cn(
              "flex flex-col rounded-lg border bg-card px-2.5 py-1.5",
              stat.alert && "border-destructive/50 bg-destructive/5"
            )}
          >
            <span className="truncate text-[10px] text-muted-foreground">{stat.label}</span>
            <span className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
              {stat.value}
            </span>
          </div>
        ))}
      </div>

      {/* Quick Paste Bar (supports single links, 9-digit numbers, AND full multi-line invitations) */}
      <div className="flex flex-col gap-1.5 rounded-lg border bg-muted/30 p-2">
        <div className="relative">
          <Link2
            className="pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground"
            aria-hidden="true"
          />
          <Textarea
            rows={1}
            value={quickInput}
            onChange={(e) => setQuickInput(e.target.value)}
            placeholder={t("quickBar.placeholder")}
            aria-label={t("quickBar.placeholder")}
            className="min-h-8 max-h-24 resize-none bg-background py-1.5 pl-8 text-xs leading-snug"
          />
        </div>
        {quickParsed && (
          <div className="flex flex-col gap-1.5 text-[11px]">
            {quickParsed.ok ? (
              <>
                <div className="flex flex-wrap items-center gap-1">
                  <Badge variant="secondary" className="text-[10px]">
                    {t(`provider.${quickParsed.invitation.link.provider}`)}
                  </Badge>
                  {quickParsed.invitation.link.meetingNumber && (
                    <span className="font-mono text-[10px] text-muted-foreground">
                      #{quickParsed.invitation.link.meetingNumber}
                    </span>
                  )}
                  {quickParsed.invitation.topic && (
                    <Badge variant="outline" className="max-w-full truncate text-[10px]">
                      {quickParsed.invitation.topic}
                    </Badge>
                  )}
                  {quickParsed.invitation.transientPassword && (
                    <Badge variant="outline" className="gap-0.5 text-[10px]">
                      <KeyRound className="size-2.5" aria-hidden="true" />
                      {t("quickBar.pinDetected")}
                    </Badge>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {quickParsed.invitation.link.provider === "feishu" && (
                    <Button
                      type="button"
                      size="sm"
                      className="h-6 px-2 text-[11px]"
                      onClick={handleQuickPrepareBot}
                    >
                      <Bot className="size-3" aria-hidden="true" />
                      {t("quickBar.joinAsBot")}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[11px]"
                    disabled={quickBusy}
                    onClick={() => void handleQuickPersonalOpen()}
                  >
                    <ExternalLink className="size-3" aria-hidden="true" />
                    {t("quickBar.openMyself")}
                  </Button>
                </div>
              </>
            ) : (
              <span className="flex items-center gap-1 text-destructive">
                <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
                {t("quickBar.invalid")}
              </span>
            )}
          </div>
        )}
      </div>

      {/* 4 Navigation Tabs (2x2 on 256px narrow rail, 4x1 on wider panels) */}
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList className="grid h-auto w-full grid-cols-2 gap-1 p-1 @md:grid-cols-4">
          <TabsTrigger value="sessions" className="h-7 gap-1 px-2 text-[11px]">
            <Bot className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{t("tabs.sessions")}</span>
          </TabsTrigger>
          <TabsTrigger value="upcoming" className="h-7 gap-1 px-2 text-[11px]">
            <CalendarClock className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {t("tabs.upcoming")}
              {metrics.upcoming > 0 ? ` (${metrics.upcoming})` : ""}
            </span>
          </TabsTrigger>
          <TabsTrigger value="personal" className="h-7 gap-1 px-2 text-[11px]">
            <UserCheck className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{t("tabs.personal")}</span>
          </TabsTrigger>
          <TabsTrigger value="connections" className="h-7 gap-1 px-2 text-[11px]">
            <Plug className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{t("tabs.connections")}</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="sessions" className="mt-2.5 flex flex-col gap-2">
          {(sessions?.length ?? 0) > 0 && (
            <div className="flex flex-col gap-1.5">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t("sessions.searchPlaceholder")}
                  aria-label={t("sessions.searchPlaceholder")}
                  className="h-8 pl-8 text-xs"
                />
              </div>
              <div className="flex flex-wrap gap-1">
                {filterChips.map((chip) => (
                  <Button
                    key={chip.id}
                    type="button"
                    size="sm"
                    variant={filter === chip.id ? "default" : "outline"}
                    className="h-6 px-2 text-[10px]"
                    onClick={() => setFilter(chip.id)}
                  >
                    {t(chip.labelKey)}
                    {chip.badge !== undefined ? ` (${chip.badge})` : ""}
                  </Button>
                ))}
              </div>
            </div>
          )}

          {/* Cross-Meeting Transcript Search Hits */}
          {searchQuery.trim().length >= 2 && (searchingHits || transcriptHits.length > 0) && (
            <div className="flex flex-col gap-1.5 rounded-lg border bg-muted/20 p-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                {searchingHits
                  ? t("search.searching")
                  : t("search.transcriptHitsTitle", { count: transcriptHits.length })}
              </span>
              {transcriptHits.map((hit) => {
                const time = formatSegmentTime(hit.startTimeMs ?? hit.receivedAt)
                return (
                  <button
                    key={hit.segmentId}
                    type="button"
                    onClick={() => openSession(hit.sessionId, hit.segmentId)}
                    className="flex flex-col gap-0.5 rounded-md border bg-background p-2 text-left text-xs transition-colors hover:bg-accent/40"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate font-medium">{hit.sessionTopic}</span>
                      <span className="flex shrink-0 items-center gap-0.5 text-[10px] text-primary">
                        {time ?? "—"}
                        <ArrowUpRight className="size-3" aria-hidden="true" />
                      </span>
                    </div>
                    <p className="line-clamp-2 text-[11px] text-muted-foreground">
                      <strong className="font-medium text-foreground">{hit.displayName}:</strong>{" "}
                      {hit.text}
                    </p>
                  </button>
                )
              })}
            </div>
          )}

          {sessions === undefined ? (
            <p className="text-xs text-muted-foreground">{t("ui.loading")}</p>
          ) : filteredSessions.length === 0 ? (
            <div className="flex flex-col items-start gap-2 rounded-lg border border-dashed p-3.5 text-xs">
              <p className="text-muted-foreground">
                {sessions.length === 0 ? t("sessions.empty") : t("sessions.noFilterMatch")}
              </p>
              {sessions.length === 0 && (
                <div className="flex flex-wrap gap-1.5">
                  <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
                    <Plus className="size-3.5" aria-hidden="true" />
                    {t("actions.newBotMeeting")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setImportOpen(true)}
                  >
                    <FileInput className="size-3.5" aria-hidden="true" />
                    {t("actions.importTranscript")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setActiveTab("personal")}
                  >
                    <UserCheck className="size-3.5" aria-hidden="true" />
                    {t("tabs.personal")}
                  </Button>
                </div>
              )}
            </div>
          ) : (
            filteredSessions.map((session) => (
              <SessionListItem
                key={session.id}
                session={session}
                onSelect={(id) => openSession(id)}
              />
            ))
          )}
        </TabsContent>

        <TabsContent value="upcoming" className="mt-2.5">
          <SchedulePanel
            runtime={runtime}
            schedules={schedules}
            connections={botConnections.connections}
            onStarted={(session) => openSession(session.id)}
          />
        </TabsContent>

        <TabsContent value="personal" className="mt-2.5">
          <PersonalEntryPanel runtime={runtime} onOpened={(session) => openSession(session.id)} />
        </TabsContent>

        <TabsContent value="connections" className="mt-2.5">
          <ConnectionPanel
            runtime={runtime}
            connections={botConnections.connections}
            loading={botConnections.loading}
            error={botConnections.error}
            onRefresh={botConnections.refresh}
          />
        </TabsContent>
      </Tabs>

      <CreateSessionDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        runtime={runtime}
        connections={botConnections.connections}
        initialTarget={createInitialTarget}
        initialTopic={createInitialTopic}
        initialPassword={createInitialPassword}
        onCreated={(session) => openSession(session.id)}
      />

      <ImportTranscriptDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        runtime={runtime}
        onImported={(session) => openSession(session.id)}
      />
    </div>
  )
}
