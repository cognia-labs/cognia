"use client"

import {
  AlertTriangle,
  Bot,
  CalendarClock,
  CheckCircle2,
  Clock,
  FileInput,
  FileText,
  HelpCircle,
  Loader2,
  Radio,
  ShieldAlert,
  User,
  XCircle,
} from "lucide-react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Badge, cn } from "@cognia/plugin-ui"
import { PLUGIN_ID } from "../env"
import type {
  ArtifactStatus,
  AttendanceStatus,
  CapabilitySupport,
  CaptureStatus,
  MeetingMode,
  PersonalEntryEvidence,
  ScheduledMeetingStatus,
} from "../types"

type BadgeVariant = "default" | "secondary" | "destructive" | "outline"

const ATTENDANCE_STYLE: Record<AttendanceStatus, { variant: BadgeVariant; className?: string }> = {
  prepared: { variant: "outline" },
  joining: { variant: "secondary" },
  waiting: {
    variant: "secondary",
    className: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  joined: {
    variant: "default",
    className: "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  },
  join_unknown: { variant: "destructive" },
  stopping: { variant: "secondary" },
  left: { variant: "outline" },
  leave_unconfirmed: { variant: "destructive" },
  needs_operator: { variant: "destructive" },
  cancelled: { variant: "outline" },
  failed: { variant: "destructive" },
}

export function AttendanceBadge({ status }: { status: AttendanceStatus }) {
  const t = usePluginTranslations(PLUGIN_ID)
  const style = ATTENDANCE_STYLE[status]
  const isLive = status === "joined"
  const Icon =
    status === "joining" || status === "stopping"
      ? Loader2
      : status === "waiting"
        ? Clock
        : status === "join_unknown" || status === "leave_unconfirmed" || status === "needs_operator"
          ? AlertTriangle
          : status === "failed"
            ? XCircle
            : CheckCircle2

  return (
    <Badge variant={style.variant} className={cn("gap-1 text-[11px] font-medium", style.className)}>
      {isLive ? (
        <span
          className="size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500"
          aria-hidden="true"
        />
      ) : (
        <Icon
          className={cn(
            "size-3 shrink-0",
            (status === "joining" || status === "stopping") && "animate-spin"
          )}
          aria-hidden="true"
        />
      )}
      <span>{t(`status.attendance.${status}`)}</span>
    </Badge>
  )
}

export function CaptureBadge({ status }: { status: CaptureStatus }) {
  const t = usePluginTranslations(PLUGIN_ID)
  const variant: BadgeVariant =
    status === "live"
      ? "secondary"
      : status === "degraded"
        ? "destructive"
        : status === "catching-up"
          ? "secondary"
          : "outline"
  return (
    <Badge variant={variant} className="gap-1 text-[11px]">
      <Radio
        className={cn(
          "size-3 shrink-0",
          status === "live" && "text-emerald-600 dark:text-emerald-400"
        )}
        aria-hidden="true"
      />
      <span>{t(`status.capture.${status}`)}</span>
    </Badge>
  )
}

export function ArtifactBadge({ status }: { status: ArtifactStatus }) {
  const t = usePluginTranslations(PLUGIN_ID)
  if (status === "none") return null
  const variant: BadgeVariant =
    status === "ready"
      ? "secondary"
      : status === "partial"
        ? "outline"
        : status === "failed"
          ? "destructive"
          : "outline"
  return (
    <Badge variant={variant} className="gap-1 text-[11px]">
      <FileText className="size-3 shrink-0" aria-hidden="true" />
      <span>{t(`status.artifact.${status}`)}</span>
    </Badge>
  )
}

export function ModeBadge({ mode }: { mode: MeetingMode }) {
  const t = usePluginTranslations(PLUGIN_ID)
  const Icon = mode === "participant-bot" ? Bot : mode === "artifact-import" ? FileInput : User
  return (
    <Badge variant="outline" className="gap-1 text-[11px] text-muted-foreground">
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      <span>{t(`mode.${mode}`)}</span>
    </Badge>
  )
}

export function PersonalEvidenceBadge({ evidence }: { evidence: PersonalEntryEvidence }) {
  const t = usePluginTranslations(PLUGIN_ID)
  if (evidence === "none") return null
  const variant: BadgeVariant =
    evidence === "provider-confirmed"
      ? "default"
      : evidence === "user-confirmed"
        ? "secondary"
        : "outline"
  return (
    <Badge variant={variant} className="gap-1 text-[11px]">
      {evidence === "guided" ? (
        <ShieldAlert className="size-3 shrink-0" aria-hidden="true" />
      ) : (
        <User className="size-3 shrink-0" aria-hidden="true" />
      )}
      <span>{t(`evidence.${evidence}`)}</span>
    </Badge>
  )
}

export function ScheduleStatusBadge({ status }: { status: ScheduledMeetingStatus }) {
  const t = usePluginTranslations(PLUGIN_ID)
  const variant: BadgeVariant =
    status === "notified"
      ? "default"
      : status === "expired"
        ? "destructive"
        : status === "started"
          ? "secondary"
          : "outline"
  return (
    <Badge variant={variant} className="gap-1 text-[10px]">
      <CalendarClock className="size-2.5 shrink-0" aria-hidden="true" />
      <span>{t(`schedule.status.${status}`)}</span>
    </Badge>
  )
}

export function CapabilityBadge({ support }: { support: CapabilitySupport }) {
  const t = usePluginTranslations(PLUGIN_ID)
  const variant: BadgeVariant =
    support === "supported" ? "default" : support === "unverified" ? "secondary" : "outline"
  return (
    <Badge variant={variant} className="gap-1 text-[10px]">
      {support === "unverified" && <HelpCircle className="size-2.5 shrink-0" aria-hidden="true" />}
      <span>{t(`capability.${support}`)}</span>
    </Badge>
  )
}
