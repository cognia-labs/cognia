import {
  BookmarkIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  CircleDotIcon,
  CirclePauseIcon,
  CircleSlashIcon,
  ClockIcon,
  EyeIcon,
  HandIcon,
  HourglassIcon,
  XCircleIcon,
  type LucideIcon,
} from "lucide-react"

import type { AtlasMemberState, AtlasTaskState } from "@/lib/execution/atlas/model"
import { cn } from "@/lib/utils"

/**
 * Every state has its own icon and its own word next to it; the colour only
 * groups them (needs someone, went wrong, moving, waiting, finished).
 */
export const TASK_ICONS: Record<AtlasTaskState, LucideIcon> = {
  needs_person: HandIcon,
  failed: XCircleIcon,
  running: CircleDotIcon,
  review: EyeIcon,
  queued: ClockIcon,
  claimed: BookmarkIcon,
  paused: CirclePauseIcon,
  ready: CircleDashedIcon,
  blocked: HourglassIcon,
  stopped: CircleSlashIcon,
  done: CheckCircle2Icon,
}

const TASK_TONES: Record<AtlasTaskState, { text: string; bar: string; dot: string }> = {
  needs_person: { text: "text-warning-ink", bar: "border-l-warning", dot: "bg-warning" },
  failed: { text: "text-destructive", bar: "border-l-destructive", dot: "bg-destructive" },
  running: { text: "text-info-ink", bar: "border-l-info", dot: "bg-info" },
  review: { text: "text-info-ink", bar: "border-l-info", dot: "bg-info" },
  queued: { text: "text-info-ink", bar: "border-l-info/50", dot: "bg-info/50" },
  claimed: { text: "text-info-ink", bar: "border-l-info/50", dot: "bg-info/50" },
  paused: { text: "text-warning-ink", bar: "border-l-warning", dot: "bg-warning" },
  ready: { text: "text-foreground", bar: "border-l-foreground/40", dot: "bg-foreground/40" },
  blocked: {
    text: "text-muted-foreground",
    bar: "border-l-muted-foreground/40",
    dot: "bg-muted-foreground/40",
  },
  stopped: {
    text: "text-muted-foreground",
    bar: "border-l-muted-foreground/40",
    dot: "bg-muted-foreground/40",
  },
  done: { text: "text-success-ink", bar: "border-l-success", dot: "bg-success" },
}

export const taskTone = (state: AtlasTaskState) => TASK_TONES[state]

export const MEMBER_DOTS: Record<AtlasMemberState, string> = {
  needs_person: "bg-warning",
  working: "bg-info",
  waiting: "bg-info/50",
  idle: "bg-muted-foreground/40",
}

/** White initials read on every one of these, in both themes. */
const MEMBER_COLORS = [
  "#5b6b73",
  "#2a7391",
  "#a94d28",
  "#7a4aa0",
  "#3a744b",
  "#9a3f6b",
  "#4a63b0",
  "#80621b",
] as const

/** A member keeps the colour of their place in the roster in every view. */
export function memberColor(index: number): string {
  return MEMBER_COLORS[Math.max(0, index) % MEMBER_COLORS.length]
}

export const initialOf = (name: string): string => [...name.trim()].at(0)?.toUpperCase() ?? "?"

export function TaskStateLabel({
  state,
  label,
  className,
}: {
  state: AtlasTaskState
  label: string
  className?: string
}) {
  const Icon = TASK_ICONS[state]
  return (
    <span className={cn("inline-flex items-center gap-1", taskTone(state).text, className)}>
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate">{label}</span>
    </span>
  )
}

export function MemberAvatar({
  name,
  index,
  state,
  size = 24,
}: {
  name: string
  index: number
  state?: AtlasMemberState
  size?: number
}) {
  return (
    <span
      aria-hidden="true"
      className="relative inline-grid shrink-0 place-items-center rounded-full font-semibold text-white"
      style={{ background: memberColor(index), width: size, height: size, fontSize: size * 0.42 }}
    >
      {initialOf(name)}
      {state && (
        <span
          className={cn(
            "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-card",
            MEMBER_DOTS[state]
          )}
        />
      )}
    </span>
  )
}
