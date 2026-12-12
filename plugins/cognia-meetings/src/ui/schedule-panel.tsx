"use client"

import { useEffect, useState, type FormEvent } from "react"
import { CalendarPlus, ChevronDown, Play, Trash2, X } from "lucide-react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  cn,
} from "@cognia/plugin-ui"
import { PLUGIN_ID } from "../env"
import { parseMeetingInputOrInvitation } from "../invite-parser"
import type { BotConnectionSummary } from "../feishu-connection"
import type { MeetingRuntime } from "../runtime"
import type { MeetingSession, ScheduledMeeting } from "../types"
import { ModeBadge, ScheduleStatusBadge } from "./status-badges"

interface SchedulePanelProps {
  runtime: MeetingRuntime
  schedules: readonly ScheduledMeeting[] | undefined
  connections: readonly BotConnectionSummary[]
  onStarted: (session: MeetingSession) => void
}

function defaultStartLocalValue(): string {
  const d = new Date(Date.now() + 15 * 60 * 1000)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatCountdown(startAt: number, now: number): string {
  const diffMin = Math.round((startAt - now) / 60_000)
  if (diffMin > 60) {
    const h = Math.floor(diffMin / 60)
    const m = diffMin % 60
    return m > 0 ? `+${h}h ${m}m` : `+${h}h`
  }
  if (diffMin > 0) return `+${diffMin}m`
  if (diffMin >= -10) return "now"
  return `${diffMin}m`
}

export function SchedulePanel({ runtime, schedules, connections, onStarted }: SchedulePanelProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const connectedBots = connections.filter((c) => c.status === "connected")
  const [formOpen, setFormOpen] = useState(false)
  const [title, setTitle] = useState("")
  const [target, setTarget] = useState("")
  const [mode, setMode] = useState<"personal-entry" | "participant-bot">("personal-entry")
  const [startValue, setStartValue] = useState(defaultStartLocalValue)
  const [durationMinutes, setDurationMinutes] = useState("60")
  const [connectionRef, setConnectionRef] = useState<string>(connectedBots[0]?.ref ?? "")
  const [notes, setNotes] = useState("")
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  const handleTargetChange = (value: string) => {
    setTarget(value)
    if (value.includes("\n")) {
      try {
        const parsed = parseMeetingInputOrInvitation(value)
        if (!title.trim() && parsed.topic) setTitle(parsed.topic)
        if (parsed.durationMinutes) setDurationMinutes(String(parsed.durationMinutes))
        if (parsed.startAt) {
          const d = new Date(parsed.startAt)
          const pad = (n: number) => String(n).padStart(2, "0")
          setStartValue(
            `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
          )
        }
      } catch {
        // Ignore partial paste
      }
    }
  }

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault()
    const startAt = Date.parse(startValue)
    if (!Number.isFinite(startAt)) {
      setError(t("schedule.error.invalidTime"))
      return
    }
    setBusyId("create")
    setError(null)
    try {
      await runtime.createSchedule({
        title,
        target,
        mode,
        startAt,
        durationMinutes: Number(durationMinutes) || 60,
        connectionRef:
          mode === "participant-bot" ? connectionRef || connectedBots[0]?.ref : undefined,
        notes: notes || undefined,
      })
      setTitle("")
      setTarget("")
      setNotes("")
      setFormOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleStart = async (item: ScheduledMeeting) => {
    setBusyId(item.id)
    setError(null)
    try {
      const res = await runtime.startFromSchedule(item.id, { joinImmediately: false })
      onStarted(res.session)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  // live countdown ticker updated every 30s

  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <div>
              <CardTitle className="text-sm">{t("schedule.title")}</CardTitle>
              <CardDescription className="text-xs">{t("schedule.description")}</CardDescription>
            </div>
            <Button
              type="button"
              size="sm"
              variant={formOpen ? "secondary" : "default"}
              onClick={() => setFormOpen((v) => !v)}
            >
              <CalendarPlus className="size-3.5" aria-hidden="true" />
              {t("schedule.addButton")}
            </Button>
          </div>
        </CardHeader>

        <CardContent className="flex flex-col gap-2.5">
          {error && (
            <Alert variant="destructive">
              <AlertDescription className="text-xs">{error}</AlertDescription>
            </Alert>
          )}

          <Collapsible open={formOpen} onOpenChange={setFormOpen}>
            <CollapsibleTrigger asChild>
              <button type="button" className="sr-only">
                <ChevronDown />
              </button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <form
                onSubmit={(e) => void handleCreate(e)}
                className="mb-2 flex flex-col gap-2.5 rounded-lg border bg-muted/30 p-3"
              >
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="sched-title" className="text-xs">
                      {t("schedule.titleLabel")}
                    </Label>
                    <Input
                      id="sched-title"
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder={t("schedule.titlePlaceholder")}
                      required
                      className="h-8 text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="sched-mode" className="text-xs">
                      {t("schedule.modeLabel")}
                    </Label>
                    <Select
                      value={mode}
                      onValueChange={(v) => setMode(v as "personal-entry" | "participant-bot")}
                    >
                      <SelectTrigger id="sched-mode" className="h-8 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="personal-entry" className="text-xs">
                          {t("mode.personal-entry")}
                        </SelectItem>
                        <SelectItem value="participant-bot" className="text-xs">
                          {t("mode.participant-bot")}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <Label htmlFor="sched-target" className="text-xs">
                    {t("schedule.targetLabel")}
                  </Label>
                  <Input
                    id="sched-target"
                    value={target}
                    onChange={(e) => handleTargetChange(e.target.value)}
                    placeholder={t("personal.targetPlaceholder")}
                    required
                    className="h-8 text-xs"
                  />
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="sched-start" className="text-xs">
                      {t("schedule.startLabel")}
                    </Label>
                    <Input
                      id="sched-start"
                      type="datetime-local"
                      value={startValue}
                      onChange={(e) => setStartValue(e.target.value)}
                      required
                      className="h-8 text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="sched-duration" className="text-xs">
                      {t("schedule.durationLabel")}
                    </Label>
                    <Input
                      id="sched-duration"
                      type="number"
                      min={15}
                      max={480}
                      value={durationMinutes}
                      onChange={(e) => setDurationMinutes(e.target.value)}
                      className="h-8 text-xs"
                    />
                  </div>
                </div>

                {mode === "participant-bot" && connectedBots.length > 0 && (
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="sched-bot" className="text-xs">
                      {t("create.botLabel")}
                    </Label>
                    <Select
                      value={connectionRef || connectedBots[0]!.ref}
                      onValueChange={setConnectionRef}
                    >
                      <SelectTrigger id="sched-bot" className="h-8 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {connectedBots.map((c) => (
                          <SelectItem key={c.ref} value={c.ref} className="text-xs">
                            {c.botDisplayName ?? c.accountLabel}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}

                <div className="flex flex-col gap-1">
                  <Label htmlFor="sched-notes" className="text-xs">
                    {t("schedule.agendaLabel")}
                  </Label>
                  <Textarea
                    id="sched-notes"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder={t("schedule.agendaPlaceholder")}
                    rows={2}
                    className="text-xs"
                  />
                </div>

                <div className="flex justify-end gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setFormOpen(false)}
                  >
                    {t("actions.cancel")}
                  </Button>
                  <Button type="submit" size="sm" disabled={busyId === "create"}>
                    {t("schedule.saveButton")}
                  </Button>
                </div>
              </form>
            </CollapsibleContent>
          </Collapsible>

          {schedules === undefined ? (
            <p className="text-xs text-muted-foreground">{t("ui.loading")}</p>
          ) : schedules.length === 0 ? (
            <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
              {t("schedule.empty")}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {schedules.map((item) => {
                const actionable = item.status === "upcoming" || item.status === "notified"
                const countdown = formatCountdown(item.startAt, now)
                return (
                  <div
                    key={item.id}
                    className={cn(
                      "flex flex-col gap-1.5 rounded-lg border p-2.5 text-xs transition-colors",
                      item.status === "notified" && "border-primary/40 bg-primary/5"
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-medium">{item.title}</span>
                          <ScheduleStatusBadge status={item.status} />
                          <ModeBadge mode={item.mode} />
                          <Badge variant="outline" className="text-[10px]">
                            {t(`provider.${item.provider}`)}
                          </Badge>
                        </div>
                        <p className="mt-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                          {new Date(item.startAt).toLocaleString()} · {item.durationMinutes}m ·{" "}
                          {countdown}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {actionable && (
                          <Button
                            type="button"
                            size="sm"
                            className="h-7 px-2 text-xs"
                            disabled={busyId === item.id}
                            onClick={() => void handleStart(item)}
                          >
                            <Play className="size-3" aria-hidden="true" />
                            {t("schedule.startNow")}
                          </Button>
                        )}
                        {actionable ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-7 w-7 p-0"
                            aria-label={t("actions.cancel")}
                            onClick={() => void runtime.cancelSchedule(item.id)}
                          >
                            <X className="size-3.5" aria-hidden="true" />
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-7 w-7 p-0 text-muted-foreground hover:text-destructive"
                            aria-label={t("actions.delete")}
                            onClick={() => void runtime.deleteSchedule(item.id)}
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                    </div>
                    {item.notes && (
                      <p className="line-clamp-2 text-[11px] text-muted-foreground">{item.notes}</p>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          <p className="text-[11px] text-muted-foreground">{t("schedule.expiryNotice")}</p>
        </CardContent>
      </Card>
    </div>
  )
}
