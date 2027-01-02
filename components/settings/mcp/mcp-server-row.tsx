"use client"

import { memo } from "react"
import { useTranslations } from "next-intl"
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  CopyIcon,
  GlobeIcon,
  Loader2Icon,
  MoreHorizontalIcon,
  PencilIcon,
  RadioIcon,
  ScrollTextIcon,
  ShareIcon,
  StarIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react"
import Link from "next/link"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { mcpServerLogsHref } from "@/hooks/mcp/use-mcp-server-logs"
import type { McpServer, McpTransport } from "@cognia/agent-config-types"
import type { ManagedMcpHold } from "@/lib/external-services/suspension"
import type { McpProbeState } from "@/lib/mcp/batch-discovery"
import { summarizeServer } from "./mcp-server-utils"

/** How much of each row is drawn — persisted as the panel's view preference. */
export type McpRowDensity = "comfortable" | "compact"

export interface McpServerRowProps {
  server: McpServer
  /** This row is the one open in the detail pane. */
  active: boolean
  /** This row is in the batch-action selection. */
  selected: boolean
  /** Whether the multi-select checkbox column is visible. */
  showCheckbox?: boolean
  favorite: boolean
  density: McpRowDensity
  /** Discovered tool count, or undefined when the server was never probed. */
  toolCount?: number
  /** How many of those tools the deny rules currently block. */
  deniedToolCount?: number
  /** Number of detected external agents this server is projected into. */
  agentCount?: number
  /** Latest on-demand connectivity probe state (invalidated on config change). */
  probeState?: McpProbeState
  /** Why a managed server is not being used, whatever its own switch says. */
  hold?: ManagedMcpHold
  /**
   * Roving tabindex slot. Exactly one row in the rail carries `0`; the rest
   * carry `-1`, so Tab enters the list once and the arrow keys move within it.
   */
  tabIndex: number
  onOpen: (id: string) => void
  onToggleSelect: (id: string) => void
  onToggleFavorite: (id: string) => void
  onToggle: (server: McpServer, enabled: boolean) => void | Promise<void>
  onEdit: (id: string) => void
  onClone: (server: McpServer) => void
  onExport: (server: McpServer) => void
  onDelete: (server: McpServer) => void
}

function TransportGlyph({ transport }: { transport: McpTransport }) {
  if (transport === "stdio") return <TerminalIcon className="size-3.5" aria-hidden />
  if (transport === "sse") return <RadioIcon className="size-3.5" aria-hidden />
  return <GlobeIcon className="size-3.5" aria-hidden />
}

/**
 * One row in the master list: transport glyph + live status dot, server name +
 * favorite star + single high-signal status badge, clean metadata sub-line,
 * enable switch, and overflow menu. Checkboxes render on-demand in multi-select
 * mode so the default rail stays calm and legible at 240–268px.
 */
export const McpServerRow = memo(function McpServerRow({
  server,
  active,
  selected,
  showCheckbox = false,
  favorite,
  density,
  toolCount,
  deniedToolCount = 0,
  agentCount,
  probeState,
  hold,
  tabIndex,
  onOpen,
  onToggleSelect,
  onToggleFavorite,
  onToggle,
  onEdit,
  onClone,
  onExport,
  onDelete,
}: McpServerRowProps) {
  const tRow = useTranslations("mcp.row")
  const tCard = useTranslations("mcp.card")
  const tHold = useTranslations("mcp.hold")
  const trustState = server.trust?.state ?? "legacy"
  const label = server.displayName?.trim() || server.name

  const statusDotClass =
    hold || !server.enabled
      ? "bg-muted-foreground/45"
      : probeState?.status === "error" || trustState === "blocked"
        ? "bg-destructive"
        : trustState === "pending" || trustState === "legacy"
          ? "bg-amber-500"
          : "bg-emerald-500"

  const badge = hold
    ? { label: tHold(`badge.${hold}`), cls: "bg-muted text-muted-foreground" }
    : !server.enabled
      ? { label: tRow("statusDisabled"), cls: "bg-muted text-muted-foreground" }
      : trustState === "blocked"
        ? { label: tCard("trust.blocked"), cls: "bg-destructive/10 text-destructive" }
        : trustState === "pending" || trustState === "legacy"
          ? {
              label: tCard(`trust.${trustState}`),
              cls: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
            }
          : {
              label: tRow("statusReady"),
              cls: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
            }

  return (
    <div
      role="option"
      aria-selected={active}
      tabIndex={tabIndex}
      onClick={() => onOpen(server.id)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          onOpen(server.id)
        }
      }}
      className={cn(
        "group flex w-full cursor-pointer items-center gap-2 rounded-md border border-transparent px-2 text-left transition-colors",
        density === "compact" ? "py-1" : "py-1.5",
        active ? "border-primary/25 bg-accent" : "hover:bg-accent/60",
        (hold || !server.enabled) && "opacity-65"
      )}
      data-testid="mcp-server-row"
      data-server-id={server.id}
      data-active={active}
    >
      {showCheckbox && (
        <span onClick={(event) => event.stopPropagation()} className="flex shrink-0 items-center">
          <Checkbox
            checked={selected}
            onCheckedChange={() => onToggleSelect(server.id)}
            aria-label={tCard("selectAria", { name: label })}
          />
        </span>
      )}

      <span className="relative grid size-6 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
        <TransportGlyph transport={server.transport} />
        <span
          className={cn(
            "absolute -bottom-0.5 -right-0.5 size-2 rounded-full border border-background",
            statusDotClass
          )}
          title={
            probeState?.status === "error"
              ? tRow("probeError", {
                  error: probeState.error ?? tRow("probeDiscoveryFailed"),
                })
              : hold
                ? tHold(`reason.${hold}`)
                : tCard(`trust.${trustState}`)
          }
          aria-hidden
        />
      </span>

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1">
          <span className="min-w-0 flex-1 truncate text-xs font-medium">{label}</span>
          {favorite && (
            <StarIcon className="size-3 shrink-0 fill-current text-amber-500" aria-hidden />
          )}
          {probeState?.status === "checking" && (
            <span
              role="img"
              title={tRow("probeChecking")}
              aria-label={tRow("probeChecking")}
              data-testid={`mcp-probe-status-${server.id}`}
              className="inline-flex shrink-0"
            >
              <Loader2Icon className="size-3 animate-spin text-muted-foreground" aria-hidden />
            </span>
          )}
          {probeState?.status === "ok" && (
            <span
              role="img"
              title={tRow("probeOk", { count: probeState.toolCount })}
              aria-label={tRow("probeOk", { count: probeState.toolCount })}
              data-testid={`mcp-probe-status-${server.id}`}
              className="inline-flex shrink-0"
            >
              <CheckCircle2Icon
                className="size-3 text-emerald-600 dark:text-emerald-400"
                aria-hidden
              />
            </span>
          )}
          {probeState?.status === "error" && (
            <span
              role="img"
              title={tRow("probeError", {
                error: probeState.error ?? tRow("probeDiscoveryFailed"),
              })}
              aria-label={tRow("probeError", {
                error: probeState.error ?? tRow("probeDiscoveryFailed"),
              })}
              data-testid={`mcp-probe-status-${server.id}`}
              className="inline-flex shrink-0"
            >
              <AlertCircleIcon className="size-3 text-destructive" aria-hidden />
            </span>
          )}
          <span
            className={cn(
              "shrink-0 rounded px-1.5 py-px text-[9.5px] font-medium leading-tight",
              badge.cls
            )}
          >
            {badge.label}
          </span>
        </div>

        {density === "comfortable" && (
          <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[10px] text-muted-foreground">
            <span className="shrink-0 font-mono uppercase">{server.transport}</span>
            {toolCount !== undefined ? (
              <>
                <span aria-hidden>·</span>
                <span
                  className={cn(
                    "shrink-0 tabular-nums",
                    deniedToolCount > 0 && "text-amber-600 dark:text-amber-400"
                  )}
                >
                  {deniedToolCount > 0
                    ? tRow("toolsWithDenied", { total: toolCount, denied: deniedToolCount })
                    : tRow("toolsCount", { count: toolCount })}
                </span>
              </>
            ) : (
              <>
                <span aria-hidden>·</span>
                <span className="min-w-0 flex-1 truncate font-mono">
                  {summarizeServer(server) || "—"}
                </span>
              </>
            )}
            {probeState?.status === "error" ? (
              <>
                <span aria-hidden>·</span>
                <span className="truncate text-destructive">{tRow("probeFailedShort")}</span>
              </>
            ) : agentCount && agentCount > 0 ? (
              <>
                <span aria-hidden>·</span>
                <span className="shrink-0 tabular-nums">
                  {tRow("agentsCount", { count: agentCount })}
                </span>
              </>
            ) : null}
          </div>
        )}
      </div>

      <span
        onClick={(event) => event.stopPropagation()}
        className="flex shrink-0 items-center gap-0.5"
      >
        <Switch
          checked={server.enabled}
          disabled={hold === "vendor-pending" && !server.enabled}
          onCheckedChange={(value) => void onToggle(server, value)}
          aria-label={
            server.enabled
              ? tRow("disableSwitch", { name: label })
              : tRow("enableSwitch", { name: label })
          }
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-6 opacity-100 transition-opacity focus-visible:opacity-100 data-[state=open]:opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100"
              aria-label={tRow("moreActions", { name: label })}
            >
              <MoreHorizontalIcon className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            <DropdownMenuItem onSelect={() => onToggleFavorite(server.id)}>
              <StarIcon className={cn("size-3.5", favorite && "fill-current text-amber-500")} />
              {favorite ? tCard("unfavorite", { name: label }) : tCard("favorite", { name: label })}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onEdit(server.id)}>
              <PencilIcon className="size-3.5" />
              {tRow("edit", { name: label })}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onClone(server)}>
              <CopyIcon className="size-3.5" />
              {tCard("clone", { name: label })}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onExport(server)}>
              <ShareIcon className="size-3.5" />
              {tRow("export", { name: label })}
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link href={mcpServerLogsHref(server.name)}>
                <ScrollTextIcon className="size-3.5" />
                {tRow("logs", { name: label })}
              </Link>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => onDelete(server)}>
              <Trash2Icon className="size-3.5" />
              {tRow("delete", { name: label })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </div>
  )
})
