import {
  ActivityIcon,
  BotIcon,
  CalendarClockIcon,
  CogIcon,
  HandshakeIcon,
  ListChecksIcon,
  MessageSquareIcon,
  PawPrintIcon,
  PlugIcon,
  RouteIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TargetIcon,
  UsersIcon,
  WorkflowIcon,
  type LucideIcon,
} from "lucide-react"

import { runKindLabelKey } from "@/lib/execution/cockpit-model"
import type { UnifiedExecutionRow, UnifiedExecutionStatus } from "@/lib/execution/monitor-model"
import { cn } from "@/lib/utils"

/** Keyed like the kind's own label, so an icon and a word never disagree. */
export const RUN_KIND_ICONS: Record<string, LucideIcon> = {
  agentTurn: MessageSquareIcon,
  bot: BotIcon,
  chat: MessageSquareIcon,
  connector: PlugIcon,
  delegation: HandshakeIcon,
  fusion: RouteIcon,
  goal: TargetIcon,
  job: CogIcon,
  pet: PawPrintIcon,
  plan: ListChecksIcon,
  scheduled: CalendarClockIcon,
  securityScan: ShieldCheckIcon,
  subagent: SparklesIcon,
  team: UsersIcon,
  workflow: WorkflowIcon,
  workflowStep: WorkflowIcon,
  other: ActivityIcon,
}

const STATUS_DOTS: Record<UnifiedExecutionStatus, string> = {
  queued: "bg-muted-foreground/50",
  running: "animate-pulse bg-info motion-reduce:animate-none",
  waiting: "bg-warning",
  done: "bg-success",
  error: "bg-destructive",
  // The user asked for it; it did not go wrong.
  cancelled: "bg-muted-foreground/50",
}

/** What a run is and how it stands, before its name. Both are written beside it, too. */
export function RunKindTile({ row, className }: { row: UnifiedExecutionRow; className?: string }) {
  const Icon = RUN_KIND_ICONS[runKindLabelKey(row)] ?? ActivityIcon
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground",
        className
      )}
    >
      <Icon className="size-4" />
      <span
        className={cn(
          "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-background",
          STATUS_DOTS[row.status]
        )}
      />
    </span>
  )
}
