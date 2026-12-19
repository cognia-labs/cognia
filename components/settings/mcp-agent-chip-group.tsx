"use client"

// Per-server external agent projection controls for the Detail Overview pane.
// Shows agents detected on this machine (including ones with a parse error) in
// a clean 2-column switch grid, with inline drift / parse-error indicators.

import { AlertTriangleIcon, Loader2Icon } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { useTranslations } from "next-intl"

import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { isTauri } from "@/lib/tauri"
import { updateMcpServer } from "@/lib/db/mcp-servers"
import { hasMcpSecretRefs } from "@/lib/mcp/credentials"
import type { AgentId, McpServer } from "@cognia/agent-config-types"
import type { AgentStatus, DriftInfo } from "@/hooks/agent/use-agent-status"

interface AgentChipGroupProps {
  server: McpServer
  statuses?: AgentStatus[]
  drift?: Partial<Record<AgentId, DriftInfo>>
  loading?: boolean
}

export function McpAgentChipGroup({
  server,
  statuses = [],
  drift = {},
  loading = false,
}: AgentChipGroupProps) {
  const t = useTranslations("mcp.chips")

  if (!isTauri()) {
    return <p className="text-xs text-muted-foreground">{t("desktopOnly")}</p>
  }

  const detected = statuses.filter((status) => status.exists || Boolean(status.parseError))

  if (loading && detected.length === 0) {
    return (
      <div className="flex items-center gap-1.5 py-1 text-xs text-muted-foreground">
        <Loader2Icon className="size-3.5 animate-spin" />
        <span>{t("detecting")}</span>
      </div>
    )
  }

  if (detected.length === 0) {
    return <p className="text-xs text-muted-foreground">{t("noneDetected")}</p>
  }

  return (
    <div
      className="grid grid-cols-1 gap-1.5 @[420px]/mcp-detail:grid-cols-2"
      data-testid="mcp-agent-chip-group"
    >
      {detected.map((status) => (
        <AgentToggleRow
          key={status.agent.id}
          status={status}
          server={server}
          hasDrift={Boolean(
            !status.parseError && drift[status.agent.id]?.missing.includes(server.name)
          )}
          loading={loading}
        />
      ))}
    </div>
  )
}

interface AgentToggleRowProps {
  status: AgentStatus
  server: McpServer
  hasDrift: boolean
  loading: boolean
}

function AgentToggleRow({ status, server, hasDrift, loading }: AgentToggleRowProps) {
  const t = useTranslations("mcp.chips")
  const tAgents = useTranslations("mcp.agents")
  const { agent, parseError } = status
  const projected = server.appsEnabled?.[agent.id] === true
  const [busy, setBusy] = useState(false)

  const inert = !agent.writable || !status.exists || Boolean(parseError) || loading

  const onToggle = async (nextValue: boolean) => {
    if (busy || inert) return
    setBusy(true)
    try {
      const next = { ...(server.appsEnabled ?? {}), [agent.id]: nextValue }
      await updateMcpServer(server.id, { appsEnabled: next })
      if (nextValue && hasMcpSecretRefs(server.config)) {
        toast.warning(t("plaintextCredentialWarning", { agent: agent.displayName }))
      }
      toast.success(
        nextValue
          ? t("addingToast", { agent: agent.displayName, name: server.name })
          : t("removingToast", { agent: agent.displayName, name: server.name })
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const tooltip = parseError
    ? tAgents("parseError", { error: parseError })
    : !agent.writable
      ? t("tooltipReadOnly", { name: agent.displayName })
      : projected
        ? t("tooltipRemove", { name: agent.displayName })
        : t("tooltipAdd", { name: agent.displayName })

  return (
    <div
      className={cn(
        "flex items-center justify-between gap-2 rounded-md border bg-background px-2.5 py-1.5 text-xs",
        (hasDrift || parseError) && "border-amber-500/40"
      )}
      title={tooltip}
      data-testid={`mcp-agent-row-${agent.id}`}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="truncate font-medium">{agent.displayName}</span>
        {!agent.writable && (
          <span className="shrink-0 rounded border border-dashed px-1 py-px text-[9px] uppercase text-muted-foreground">
            {tAgents("readOnly")}
          </span>
        )}
        {parseError ? (
          <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
            <AlertTriangleIcon className="size-3" aria-hidden />
            {t("parseErrorShort")}
          </span>
        ) : hasDrift ? (
          <span className="shrink-0 text-[10px] font-medium text-amber-600 dark:text-amber-400">
            {t("drifted")}
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {busy && <Loader2Icon className="size-3 animate-spin text-muted-foreground" />}
        <Switch
          checked={projected}
          onCheckedChange={(checked) => void onToggle(checked)}
          disabled={inert || busy}
          aria-label={agent.displayName}
        />
      </div>
    </div>
  )
}
