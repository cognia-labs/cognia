"use client"

// Detect when Cognia's projection of a server doesn't match what's actually
// in an external agent's config file. Two flavors of drift surface here:
//
//   - "missing": a server is `appsEnabled[agent]=true` in Dexie but absent
//     from the file. Either the user edited the file by hand, or our last
//     sync silently failed. One-click "Re-sync" calls syncToAgent().
//   - "unmanaged" (informational only): the file contains entries Cognia
//     doesn't know about, usually the user's own servers. They never raise
//     the banner by themselves; on an agent that has drifted we also show
//     their count and offer "Import", which opens the existing import dialog.
//
// The banner is dismissible per-agent within the same session; we never
// auto-overwrite anything — every action that mutates a file requires a
// click here.

import { useState } from "react"
import { toast } from "sonner"
import { useTranslations } from "next-intl"
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DownloadIcon,
  Loader2Icon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { isTauri } from "@/lib/tauri"
import { syncToAgent } from "@/lib/mcp/agent-config-sync"
import { hasProjectionDrift, useAgentStatuses } from "@/hooks/agent/use-agent-status"
import type { AgentId, McpServer } from "@cognia/agent-config-types"
import { cn } from "@/lib/utils"

interface McpDriftBannerProps {
  /** Optional parent-owned server snapshot to avoid duplicating listMcpServers() queries. */
  servers?: McpServer[]
  /** Optional handler to open the import dialog pre-targeted to a drifting agent. */
  onImportAgent?: (agentId: AgentId) => void
}

export function McpDriftBanner({ servers, onImportAgent }: McpDriftBannerProps) {
  const t = useTranslations("mcp.drift")
  const tAgents = useTranslations("mcp.agents")
  const { statuses, drift, refresh } = useAgentStatuses(servers)
  const [dismissed, setDismissed] = useState<Set<AgentId>>(new Set())
  const [busy, setBusy] = useState<Set<AgentId>>(new Set())
  const [expanded, setExpanded] = useState<Set<AgentId>>(new Set())

  // Deliberately hidden rather than explained, unlike the status bar above it.
  // This is a conditional WARNING: even on the desktop it renders nothing
  // until a projection actually drifts. A permanent "agent sync needs the
  // desktop app" paragraph on a browser settings page would be noise where
  // there is, by construction, nothing to act on.
  if (!isTauri()) return null

  const drifters = statuses.filter((s) => {
    if (!s.agent.writable || !s.exists || s.parseError) return false
    if (dismissed.has(s.agent.id)) return false
    return hasProjectionDrift(drift[s.agent.id])
  })

  if (drifters.length === 0) return null

  const onResync = async (agentId: AgentId, displayName: string) => {
    setBusy((b) => new Set(b).add(agentId))
    try {
      const r = await syncToAgent(agentId)
      if (r.ok) {
        toast.success(t("resyncSuccess", { agent: displayName, count: r.count }))
      } else if ("skipped" in r && r.skipped) {
        toast.message(tAgents("syncSkippedGeneric", { agent: displayName, reason: r.reason }))
      } else if ("error" in r) {
        toast.error(tAgents("syncFailed", { agent: displayName, error: r.error }))
      }
      refresh()
    } finally {
      setBusy((b) => {
        const n = new Set(b)
        n.delete(agentId)
        return n
      })
    }
  }

  const toggleExpand = (id: AgentId) => {
    setExpanded((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  }

  return (
    <div className="space-y-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-amber-900 dark:text-amber-100">
      <div className="flex items-center gap-2 text-xs font-medium">
        <AlertTriangleIcon className="size-4" />
        {t("title")}
      </div>
      <p className="text-[11px] text-amber-800/80 dark:text-amber-100/80">{t("subtitle")}</p>
      <div className="space-y-1">
        {drifters.map((status) => {
          const d = drift[status.agent.id]!
          const isOpen = expanded.has(status.agent.id)
          const isBusy = busy.has(status.agent.id)
          return (
            <div
              key={status.agent.id}
              className="rounded border border-amber-500/30 bg-background/60 px-2.5 py-1.5"
            >
              <div className="flex items-center gap-2 text-xs">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={cn(
                    "h-auto gap-1 p-0 font-normal hover:bg-transparent hover:underline"
                  )}
                  onClick={() => toggleExpand(status.agent.id)}
                  aria-expanded={isOpen}
                >
                  {isOpen ? (
                    <ChevronDownIcon className="size-3" />
                  ) : (
                    <ChevronRightIcon className="size-3" />
                  )}
                  <span className="font-medium">{status.agent.displayName}</span>
                </Button>
                <span className="text-[10px] text-muted-foreground">
                  {[
                    d.missing.length > 0 ? t("missingCount", { count: d.missing.length }) : null,
                    d.unmanaged.length > 0
                      ? t("unmanagedCount", { count: d.unmanaged.length })
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <div className="flex-1" />
                {d.unmanaged.length > 0 && onImportAgent && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => onImportAgent(status.agent.id)}
                  >
                    <DownloadIcon className="mr-1 size-3" />
                    {t("importUnmanaged")}
                  </Button>
                )}
                {d.missing.length > 0 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => void onResync(status.agent.id, status.agent.displayName)}
                    disabled={isBusy}
                  >
                    {isBusy ? (
                      <Loader2Icon className="mr-1 size-3 animate-spin" />
                    ) : (
                      <RefreshCwIcon className="mr-1 size-3" />
                    )}
                    {t("resync")}
                  </Button>
                )}
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-6"
                  onClick={() => setDismissed((s) => new Set(s).add(status.agent.id))}
                  aria-label={t("dismiss")}
                  title={t("dismiss")}
                >
                  <XIcon className="size-3" />
                </Button>
              </div>
              {isOpen && (
                <div className="mt-1.5 space-y-1 pl-4 text-[11px]">
                  {d.missing.length > 0 && (
                    <div>
                      <span className="text-amber-800/80 dark:text-amber-100/80">
                        {t("missingHeading")}
                      </span>
                      <span className="ml-1 font-mono">{d.missing.join(", ")}</span>
                    </div>
                  )}
                  {d.unmanaged.length > 0 && (
                    <div>
                      <span className="text-muted-foreground">{t("unmanagedHeading")}</span>
                      <span className="ml-1 font-mono text-muted-foreground">
                        {d.unmanaged.join(", ")}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
