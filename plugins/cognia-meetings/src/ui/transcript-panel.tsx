"use client"

import { useEffect, useMemo, useState } from "react"
import {
  AlertTriangle,
  Check,
  ChevronDown,
  FileWarning,
  Pencil,
  Search,
  Star,
  Users,
  X,
} from "lucide-react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Avatar,
  AvatarFallback,
  Badge,
  Button,
  Card,
  CardContent,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  CopyFeedbackIcon,
  Input,
  Progress,
  useCopy,
  cn,
} from "@cognia/plugin-ui"
import { PLUGIN_ID } from "../env"
import { computeSpeakerStats, speakerInitials } from "../export"
import { formatSegmentTime } from "../summary"
import type { MeetingSession, TranscriptSegment } from "../types"

interface TranscriptPanelProps {
  session: MeetingSession
  segments: readonly TranscriptSegment[] | undefined
  highlightedSegmentId?: string | null
  highlightSeq?: number
  onToggleBookmark?: (segmentId: string) => Promise<unknown> | void
  onRenameSpeaker?: (
    match: { speakerId?: string; currentDisplayName: string },
    newDisplayName: string
  ) => Promise<unknown> | void
}

const AVATAR_TONES = [
  "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  "bg-teal-500/15 text-teal-700 dark:text-teal-300",
] as const

function speakerToneClass(key: string): string {
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0
  return AVATAR_TONES[hash % AVATAR_TONES.length]!
}

function SegmentCopyButton({ text }: { text: string }) {
  const t = usePluginTranslations(PLUGIN_ID)
  const { copied, copy } = useCopy()
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className="h-6 w-6 p-0 text-muted-foreground hover:text-foreground"
      aria-label={copied ? t("actions.copied") : t("actions.copy")}
      onClick={() => void copy(text)}
    >
      <CopyFeedbackIcon copied={copied} className="size-3" />
    </Button>
  )
}

export function TranscriptPanel({
  session,
  segments,
  highlightedSegmentId,
  highlightSeq = 0,
  onToggleBookmark,
  onRenameSpeaker,
}: TranscriptPanelProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const [query, setQuery] = useState("")
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false)
  const [selectedSpeakerKey, setSelectedSpeakerKey] = useState<string | null>(null)
  const [speakersOpen, setSpeakersOpen] = useState(false)
  const [renamingKey, setRenamingKey] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState("")
  const [renamingBusy, setRenamingBusy] = useState(false)

  const speakerStats = useMemo(() => computeSpeakerStats(segments ?? []), [segments])
  const bookmarkedCount = useMemo(
    () => (segments ?? []).filter((seg) => seg.bookmarked).length,
    [segments]
  )

  const filtered = useMemo(() => {
    if (!segments) return []
    const needle = query.trim().toLowerCase()
    return segments.filter((seg) => {
      if (bookmarkedOnly && !seg.bookmarked) return false
      if (selectedSpeakerKey) {
        const key = seg.speakerId ? `id:${seg.speakerId}` : `name:${seg.displayName}`
        if (key !== selectedSpeakerKey) return false
      }
      if (!needle) return true
      return (
        seg.text.toLowerCase().includes(needle) || seg.displayName.toLowerCase().includes(needle)
      )
    })
  }, [segments, query, bookmarkedOnly, selectedSpeakerKey])

  // P1-5: each jump request (a new highlightedSegmentId/highlightSeq) reveals its
  // segment once: the filters hiding it are cleared, then it is scrolled to.
  // Typing into the search or filters afterwards is never overwritten. The
  // request and the filter clearing are adjusted while rendering; only the
  // scroll, a DOM effect, runs after commit.
  const [jumpRequest, setJumpRequest] = useState({
    id: highlightedSegmentId ?? null,
    seq: highlightSeq,
  })
  const [pendingReveal, setPendingReveal] = useState<string | null>(highlightedSegmentId ?? null)
  const [scrollTarget, setScrollTarget] = useState<{ id: string } | null>(null)
  if (jumpRequest.id !== (highlightedSegmentId ?? null) || jumpRequest.seq !== highlightSeq) {
    setJumpRequest({ id: highlightedSegmentId ?? null, seq: highlightSeq })
    setPendingReveal(highlightedSegmentId ?? null)
  }
  if (pendingReveal && segments?.some((s) => s.id === pendingReveal)) {
    if (filtered.some((s) => s.id === pendingReveal)) {
      setPendingReveal(null)
      setScrollTarget({ id: pendingReveal })
    } else {
      if (query) setQuery("")
      if (bookmarkedOnly) setBookmarkedOnly(false)
      if (selectedSpeakerKey) setSelectedSpeakerKey(null)
    }
  }

  useEffect(() => {
    if (!scrollTarget) return
    const el = typeof document !== "undefined" ? document.getElementById(scrollTarget.id) : null
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "center" })
    }
  }, [scrollTarget])

  const commitRename = async (speakerId: string | undefined, currentDisplayName: string) => {
    const trimmed = renameDraft.trim()
    if (!trimmed || !onRenameSpeaker) {
      setRenamingKey(null)
      return
    }
    setRenamingBusy(true)
    try {
      await onRenameSpeaker({ speakerId, currentDisplayName }, trimmed)
      if (!speakerId && selectedSpeakerKey === `name:${currentDisplayName}`) {
        setSelectedSpeakerKey(`name:${trimmed}`)
      }
      setRenamingKey(null)
    } finally {
      setRenamingBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-2.5">
      {session.coverage.gaps.length > 0 && (
        <Alert>
          <AlertTriangle className="size-3.5" aria-hidden="true" />
          <AlertTitle className="text-xs">
            {t("transcript.gapsTitle", { count: session.coverage.gaps.length })}
          </AlertTitle>
          <AlertDescription className="text-[11px]">
            {session.coverage.gaps.map((gap) => gap.detail ?? gap.reason).join(" · ")}
          </AlertDescription>
        </Alert>
      )}

      {session.coverage.sharedDocuments.length > 0 && (
        <Card className="shadow-none">
          <CardContent className="flex flex-col gap-1.5 p-2.5">
            <div className="flex items-center gap-1.5 text-xs font-medium">
              <FileWarning className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span>{t("transcript.sharedDocsTitle")}</span>
            </div>
            <p className="text-[11px] text-muted-foreground">{t("transcript.sharedDocsNotice")}</p>
            <div className="flex flex-wrap gap-1.5">
              {session.coverage.sharedDocuments.map((doc) => (
                <Badge key={doc.shareId} variant="outline" className="text-[10px]">
                  {doc.title ?? doc.shareId} ({doc.accessStatus})
                </Badge>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Collapsible Speaker Analytics Breakdown + Inline Rename */}
      {speakerStats.length > 0 && (
        <Collapsible open={speakersOpen} onOpenChange={setSpeakersOpen}>
          <Card className="shadow-none">
            <CardContent className="p-2.5">
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex w-full items-center justify-between text-xs font-medium"
                >
                  <span className="flex items-center gap-1.5">
                    <Users className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    {t("transcript.speakersTitle", { count: speakerStats.length })}
                  </span>
                  <ChevronDown
                    className={cn(
                      "size-3.5 text-muted-foreground transition-transform",
                      speakersOpen && "rotate-180"
                    )}
                    aria-hidden="true"
                  />
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-2.5 flex flex-col gap-2">
                {speakerStats.map((stat) => {
                  const active = selectedSpeakerKey === stat.key
                  const editing = renamingKey === stat.key
                  return (
                    <div
                      key={stat.key}
                      className={cn(
                        "flex flex-col gap-1 rounded-md border p-2 text-left transition-colors",
                        active
                          ? "border-primary bg-primary/5"
                          : "border-transparent bg-muted/40 hover:bg-muted/70"
                      )}
                    >
                      {editing ? (
                        <form
                          className="flex items-center gap-1"
                          onSubmit={(e) => {
                            e.preventDefault()
                            void commitRename(stat.speakerId, stat.displayName)
                          }}
                        >
                          <Input
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            placeholder={t("speakers.renamePlaceholder")}
                            aria-label={t("speakers.renamePlaceholder")}
                            className="h-7 flex-1 text-xs"
                            disabled={renamingBusy}
                            autoFocus
                          />
                          <Button
                            type="submit"
                            size="sm"
                            variant="default"
                            className="h-7 w-7 shrink-0 p-0"
                            aria-label={t("speakers.saveName")}
                            disabled={renamingBusy || !renameDraft.trim()}
                          >
                            <Check className="size-3" aria-hidden="true" />
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-7 w-7 shrink-0 p-0"
                            aria-label={t("speakers.cancelRename")}
                            disabled={renamingBusy}
                            onClick={() => setRenamingKey(null)}
                          >
                            <X className="size-3" aria-hidden="true" />
                          </Button>
                        </form>
                      ) : (
                        <div className="flex items-center justify-between gap-1.5 text-xs">
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedSpeakerKey((prev) => (prev === stat.key ? null : stat.key))
                            }
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium"
                          >
                            <Avatar className="size-5 shrink-0">
                              <AvatarFallback
                                className={cn(
                                  "text-[9px] font-semibold",
                                  speakerToneClass(stat.key)
                                )}
                              >
                                {speakerInitials(stat.displayName)}
                              </AvatarFallback>
                            </Avatar>
                            <span className="truncate">{stat.displayName}</span>
                          </button>
                          <div className="flex shrink-0 items-center gap-1">
                            <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                              {stat.sharePercent}% · {stat.segmentCount}
                            </span>
                            {onRenameSpeaker && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="h-5 w-5 p-0 text-muted-foreground hover:text-foreground"
                                aria-label={`${t("speakers.rename")}: ${stat.displayName}`}
                                onClick={() => {
                                  setRenamingKey(stat.key)
                                  setRenameDraft(stat.displayName)
                                }}
                              >
                                <Pencil className="size-3" aria-hidden="true" />
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                      <Progress value={stat.sharePercent} className="h-1" />
                    </div>
                  )
                })}
              </CollapsibleContent>
            </CardContent>
          </Card>
        </Collapsible>
      )}

      {/* Search + Bookmarked filter bar */}
      <div className="flex items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("transcript.searchPlaceholder")}
            aria-label={t("transcript.searchPlaceholder")}
            className="h-8 pl-8 text-xs"
          />
        </div>
        <Button
          type="button"
          size="sm"
          variant={bookmarkedOnly ? "default" : "outline"}
          className="h-8 shrink-0 gap-1 px-2 text-xs"
          onClick={() => setBookmarkedOnly((v) => !v)}
        >
          <Star className={cn("size-3", bookmarkedOnly && "fill-current")} aria-hidden="true" />
          <span className="tabular-nums">{bookmarkedCount}</span>
        </Button>
        {selectedSpeakerKey && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8 shrink-0 gap-1 px-2 text-xs"
            onClick={() => setSelectedSpeakerKey(null)}
          >
            <X className="size-3" aria-hidden="true" />
            {t("transcript.clearSpeakerFilter")}
          </Button>
        )}
      </div>

      {/* Single-scroll transcript list (no nested ScrollArea trapping 256px sidebar) */}
      {segments === undefined ? (
        <p className="text-xs text-muted-foreground">{t("ui.loading")}</p>
      ) : filtered.length === 0 ? (
        <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
          {segments.length === 0 ? t("transcript.empty") : t("transcript.noMatches")}
        </div>
      ) : (
        <div className="rounded-lg border">
          <ol className="flex flex-col divide-y" aria-label={t("transcript.listLabel")}>
            {filtered.map((seg) => {
              const highlighted = highlightedSegmentId === seg.id
              const timeLabel = formatSegmentTime(seg.startTimeMs ?? seg.receivedAt)
              const key = seg.speakerId ? `id:${seg.speakerId}` : `name:${seg.displayName}`
              return (
                <li
                  key={seg.id}
                  id={seg.id}
                  className={cn(
                    "group flex gap-2 p-2.5 text-xs transition-colors hover:bg-muted/30",
                    highlighted && "bg-accent/60 ring-1 ring-inset ring-primary",
                    seg.bookmarked && "border-l-2 border-l-amber-500"
                  )}
                >
                  <Avatar className="mt-0.5 size-6 shrink-0">
                    <AvatarFallback
                      className={cn("text-[10px] font-semibold", speakerToneClass(key))}
                    >
                      {speakerInitials(seg.displayName)}
                    </AvatarFallback>
                  </Avatar>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-1">
                        <span className="truncate font-medium">{seg.displayName}</span>
                        {!seg.speakerId && (
                          <Badge variant="outline" className="text-[10px]">
                            {t("transcript.unknownSpeaker")}
                          </Badge>
                        )}
                        {seg.finality !== "unknown" && (
                          <Badge variant="secondary" className="text-[10px]">
                            {seg.finality}
                          </Badge>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                          {timeLabel ?? "—"}
                        </span>
                        {onToggleBookmark && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-6 w-6 p-0 text-muted-foreground hover:text-amber-500"
                            aria-label={
                              seg.bookmarked
                                ? t("transcript.removeBookmark")
                                : t("transcript.addBookmark")
                            }
                            onClick={() => void onToggleBookmark(seg.id)}
                          >
                            <Star
                              className={cn(
                                "size-3",
                                seg.bookmarked && "fill-amber-500 text-amber-500"
                              )}
                              aria-hidden="true"
                            />
                          </Button>
                        )}
                        <SegmentCopyButton text={`${seg.displayName}: ${seg.text}`} />
                      </div>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed text-foreground/90">
                      {seg.text}
                    </p>
                  </div>
                </li>
              )
            })}
          </ol>
        </div>
      )}
    </div>
  )
}
