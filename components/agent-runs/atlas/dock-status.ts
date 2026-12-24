import type { useTranslations } from "next-intl"

import type { RunDock } from "@/lib/execution/run-collaboration-source"

/** Every status a linked run or a peer message can hold, folded to the words shown. */
const DOCK_STATUS = {
  stored: "delivered",
  accepted: "waiting",
  awaiting_approval: "approval",
  approved: "waiting",
  starting: "waiting",
  queued: "waiting",
  waiting: "attention",
  paused: "attention",
  recovery_required: "attention",
  running: "running",
  completed: "completed",
  failed: "failed",
  declined: "declined",
  expired: "expired",
  cancelled: "cancelled",
} as const

export function dockStatusLabel(
  t: ReturnType<typeof useTranslations<"runAtlas">>,
  dock: Pick<RunDock, "status">
): string {
  const known = DOCK_STATUS[dock.status as keyof typeof DOCK_STATUS]
  return t(`dockStatus.${known ?? "unknown"}`)
}
