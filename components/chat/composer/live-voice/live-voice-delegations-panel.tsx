"use client"

import { ListChecksIcon } from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { LiveVoiceDelegationRecord } from "@/lib/voice/live/delegation"
import type { LiveVoiceTranslate } from "./live-voice-transparency-bar"

const DELEGATION_STATUS_KEYS: Record<LiveVoiceDelegationRecord["status"], string> = {
  running: "delegation.statusRunning",
  queued: "delegation.statusRunning",
  waiting: "delegation.statusWaiting",
  paused: "delegation.statusWaiting",
  recovery_required: "delegation.statusWaiting",
  completed: "delegation.statusCompleted",
  cancelled: "delegation.statusCancelled",
  failed: "delegation.statusFailed",
}

export function shortRunId(runId: string): string {
  const tail = runId.split(":").pop() ?? runId
  return tail.length > 10 ? tail.slice(-10) : tail
}

export interface LiveVoiceDelegationsPanelProps {
  delegations: readonly LiveVoiceDelegationRecord[]
  onCancelDelegation: (runId: string) => void
  t: LiveVoiceTranslate
}

export function LiveVoiceDelegationsPanel({
  delegations,
  onCancelDelegation,
  t,
}: LiveVoiceDelegationsPanelProps) {
  if (delegations.length === 0) return null

  return (
    <div
      className="space-y-1.5 border-t bg-muted/20 px-4 py-2.5"
      data-testid="live-voice-delegations"
    >
      <p className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
        <ListChecksIcon className="size-3.5" />
        {t("delegation.activeTitle")}
      </p>
      <div className="space-y-1">
        {delegations.slice(0, 3).map((item) => (
          <Surface
            key={item.runId}
            className="flex items-center justify-between gap-2 border px-2.5 py-1.5 text-xs"
            layer="raised"
            radius="control"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <p className="truncate font-medium">{item.summary}</p>
                {(item.pendingApprovals ?? 0) > 0 && (
                  <Badge className="shrink-0 text-[10px]" variant="secondary">
                    {t("delegation.pendingApprovals", { count: item.pendingApprovals! })}
                  </Badge>
                )}
              </div>
              <p className="truncate text-[10px] text-muted-foreground">
                {shortRunId(item.runId)} · {t(DELEGATION_STATUS_KEYS[item.status])}
                {item.latestDetail ? ` · ${item.latestDetail}` : ""}
              </p>
            </div>
            {(item.status === "running" ||
              item.status === "waiting" ||
              item.status === "queued") && (
              <Button
                onClick={() => onCancelDelegation(item.runId)}
                size="sm"
                type="button"
                variant="ghost"
              >
                {t("delegation.cancelTask")}
              </Button>
            )}
          </Surface>
        ))}
      </div>
    </div>
  )
}
