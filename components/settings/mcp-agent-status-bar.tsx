"use client"

// Top-level agent status list inside the Agent Sync tab. Detected agents
// (or any agent with a config parse error) appear upfront; undetected and
// read-only adapters collapse behind an expandable section so users don't
// have to wade through 9 missing adapters before seeing active ones.

import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderXIcon,
  Loader2Icon,
  RefreshCwIcon,
} from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { SurfaceUnavailableNotice } from "@/components/platform/surface-unavailable-notice"
import { useSurfaceReach } from "@/hooks/platform/use-surface-reach"
import { cn } from "@/lib/utils"
import { syncToAgent, type SyncResult } from "@/lib/mcp/agent-config-sync"
import {
  hasProjectionDrift,
  useAgentStatuses,
  type AgentStatus,
} from "@/hooks/agent/use-agent-status"
import type { AgentId, McpServer } from "@cognia/agent-config-types"

interface McpAgentStatusBarProps {
  /** Optional parent-owned server snapshot to avoid duplicating listMcpServers() queries. */
  servers?: McpServer[]
}

export function McpAgentStatusBar({ servers }: McpAgentStatusBarProps) {
  const t = useTranslations("mcp.agents")
  const { statuses, projectedCount, drift, refresh, loading } = useAgentStatuses(servers)
  const [syncingAll, setSyncingAll] = useState(false)
  const [busy, setBusy] = useState<Set<AgentId>>(new Set())
  const [showOther, setShowOther] = useState(false)
  const reach = useSurfaceReach({ capability: "shell", requirement: "desktop-shell" })

  if (!reach.available) {
    return <SurfaceUnavailableNotice reach={reach} data-testid="mcp-agents-unavailable" />
  }

  // Partition by detected vs undetected (consistent with Tab 1 McpAgentChipGroup),
  // keeping detected read-only adapters upfront with their read-only badge.
  const detected = statuses.filter((s) => s.exists || Boolean(s.parseError))
  const undetected = statuses.filter((s) => !s.exists && !s.parseError)
  const undetectedWritableCount = undetected.filter((s) => s.agent.writable).length
  const undetectedReadonlyCount = undetected.filter((s) => !s.agent.writable).length
  const syncableDetected = detected.filter((s) => s.agent.writable && s.exists && !s.parseError)
  const secondaryExpanded = showOther || detected.length === 0

  const onSyncOne = async (agentId: AgentId, displayName: string) => {
    setBusy((b) => new Set(b).add(agentId))
    try {
      const r = await syncToAgent(agentId)
      announce(t, displayName, r)
      refresh()
    } finally {
      setBusy((b) => {
        const n = new Set(b)
        n.delete(agentId)
        return n
      })
    }
  }

  const onSyncAll = async () => {
    setSyncingAll(true)
    try {
      const results: Record<string, SyncResult> = {}
      await Promise.all(
        syncableDetected.map(async (s) => {
          results[s.agent.id] = await syncToAgent(s.agent.id)
        })
      )
      const synced = Object.values(results).filter((r) => r.ok).length
      const errors = Object.values(results).filter(
        (r) => !r.ok && !("skipped" in r && r.skipped)
      ).length
      toast.success(
        errors > 0
          ? t("syncedSummaryWithErrors", { synced, errors })
          : t("syncedSummary", { synced })
      )
      refresh()
    } finally {
      setSyncingAll(false)
    }
  }

  return (
    <div data-testid="mcp-agent-status-bar" className="space-y-2.5 rounded-lg border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <p className="text-xs font-semibold">{t("titleWithCount", { count: detected.length })}</p>
          <p className="text-[11px] text-muted-foreground">{t("subtitle")}</p>
        </div>
        <Button
          size="sm"
          variant="outline"
          className="h-7 px-2.5 text-xs"
          onClick={() => void onSyncAll()}
          disabled={syncingAll || loading || syncableDetected.length === 0}
          title={t("syncAllTitle")}
        >
          {syncingAll ? (
            <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
          ) : (
            <RefreshCwIcon className="mr-1.5 size-3.5" />
          )}
          {t("syncAll")}
        </Button>
      </div>

      {detected.length > 0 && (
        <div className="divide-y rounded-md border bg-background">
          {detected.map((status) => {
            const hasDrift = hasProjectionDrift(drift[status.agent.id])
            return (
              <AgentRow
                key={status.agent.id}
                status={status}
                projected={projectedCount[status.agent.id] ?? 0}
                hasDrift={hasDrift}
                busy={busy.has(status.agent.id)}
                readOnly={!status.agent.writable}
                onSync={
                  status.agent.writable
                    ? () => void onSyncOne(status.agent.id, status.agent.displayName)
                    : undefined
                }
              />
            )
          })}
        </div>
      )}

      {undetected.length > 0 && (
        <div className="space-y-1.5">
          {detected.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-1.5 text-[11px] text-muted-foreground"
              aria-expanded={secondaryExpanded}
              data-testid="mcp-agents-toggle-other"
              onClick={() => setShowOther((prev) => !prev)}
            >
              {secondaryExpanded ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronRightIcon className="size-3.5" />
              )}
              {secondaryExpanded
                ? t("hideOtherAdapters")
                : t("showOtherAdapters", {
                    undetected: undetectedWritableCount,
                    readonly: undetectedReadonlyCount,
                  })}
            </Button>
          )}

          {secondaryExpanded && (
            <div
              className="divide-y rounded-md border bg-background/60"
              data-testid="mcp-agents-other-list"
            >
              {undetected.map((status) => (
                <AgentRow
                  key={status.agent.id}
                  status={status}
                  projected={projectedCount[status.agent.id] ?? 0}
                  hasDrift={false}
                  busy={busy.has(status.agent.id)}
                  readOnly={!status.agent.writable}
                  onSync={
                    status.agent.writable
                      ? () => void onSyncOne(status.agent.id, status.agent.displayName)
                      : undefined
                  }
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

interface AgentRowProps {
  status: AgentStatus
  projected: number
  hasDrift: boolean
  busy: boolean
  readOnly?: boolean
  onSync?: () => void
}

function AgentRow({ status, projected, hasDrift, busy, readOnly, onSync }: AgentRowProps) {
  const t = useTranslations("mcp.agents")
  const { agent, path, exists, parseError, inFileCount } = status
  // Only a projection missing from the file is drift; the user's own entries
  // make `inFileCount` exceed `projected` without anything to repair.
  const drift = exists && !parseError && hasDrift

  return (
    <div
      className={cn("flex items-center gap-3 px-3 py-2 text-xs", parseError && "bg-amber-500/5")}
    >
      <div className="flex size-6 shrink-0 items-center justify-center rounded">
        {parseError ? (
          <AlertTriangleIcon className="size-4 text-amber-500" />
        ) : exists ? (
          <CheckCircle2Icon className="size-4 text-emerald-600" />
        ) : (
          <FolderXIcon className="size-4 text-muted-foreground" />
        )}
      </div>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{agent.displayName}</span>
          {readOnly && (
            <span className="rounded border border-dashed px-1 py-0 text-[9px] uppercase tracking-wider text-muted-foreground">
              {t("readOnly")}
            </span>
          )}
          <span
            className={cn(
              "text-[10px]",
              drift ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground"
            )}
          >
            {!exists ? t("notDetected") : t("projectedInFile", { projected, inFile: inFileCount })}
          </span>
        </div>
        {path && <p className="truncate font-mono text-[10px] text-muted-foreground">{path}</p>}
        {parseError && (
          <p className="text-[10px] text-amber-700 dark:text-amber-300">
            {t("parseError", { error: parseError })}
          </p>
        )}
      </div>
      {!readOnly && (
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-2 text-[11px]"
          onClick={onSync}
          disabled={!exists || busy || !!parseError}
          aria-label={
            parseError
              ? t("syncTooltipParseError")
              : exists
                ? t("syncTooltipExists", { name: agent.displayName })
                : t("syncTooltipMissing", { name: agent.displayName })
          }
          title={
            parseError
              ? t("syncTooltipParseError")
              : exists
                ? t("syncTooltipExists", { name: agent.displayName })
                : t("syncTooltipMissing", { name: agent.displayName })
          }
        >
          {busy ? (
            <Loader2Icon className="size-3.5 animate-spin" />
          ) : (
            <RefreshCwIcon className="size-3.5" />
          )}
        </Button>
      )}
    </div>
  )
}

function announce(t: ReturnType<typeof useTranslations>, agentName: string, r: SyncResult): void {
  if (r.ok) {
    toast.success(t("syncedOk", { agent: agentName, count: r.count }))
    return
  }
  if (r.skipped) {
    if (r.reason === "agent-not-installed") {
      toast.message(t("syncSkippedNotInstalled", { agent: agentName }))
    } else if (r.reason === "no-path-on-os") {
      toast.message(t("syncSkippedUnsupported", { agent: agentName }))
    } else if (r.reason === "read-only") {
      toast.message(t("syncSkippedReadOnly", { agent: agentName }))
    } else {
      toast.message(t("syncSkippedGeneric", { agent: agentName, reason: r.reason }))
    }
    return
  }
  toast.error(t("syncFailed", { agent: agentName, error: r.error }))
}
