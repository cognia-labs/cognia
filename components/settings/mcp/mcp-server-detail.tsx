"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import { toast } from "sonner"
import {
  CheckCircle2Icon,
  CheckIcon,
  CopyIcon,
  FolderIcon,
  GlobeIcon,
  KeyRoundIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlayIcon,
  RadioIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  SearchIcon,
  ShareIcon,
  ShieldCheckIcon,
  StarIcon,
  TerminalIcon,
  Trash2Icon,
  XCircleIcon,
  XIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { cn } from "@/lib/utils"
import { isTauri } from "@/lib/tauri"
import { useSurfaceReach } from "@/hooks/platform/use-surface-reach"
import { loggers } from "@cognia/logging"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { ManagedMcpHold } from "@/lib/external-services/suspension"
import { testMcpServer, type McpDiscoveryResult } from "@/lib/mcp/discovery"
import { unapprovedLocalNetworkHost } from "@/lib/mcp/policy"
import { McpLocalNetworkApprovalRequired, reviewMcpServer } from "@/lib/db/mcp-servers"
import { loadMcpServerOperations } from "@/lib/mcp/operations"
import { mcpOAuthAuthenticate } from "@/lib/mcp/oauth-tauri"
import { useMcpPanelStore, type McpDetailSubTab } from "@/stores/mcp/mcp-panel-store"
import { mcpPromptSlashCommand, mcpResourceMention } from "@/lib/mcp/server-definition"
import { resolveDeniedToolNames } from "@/lib/mcp/tool-rules"
import { externalServicesHref } from "@/lib/settings/deep-link"
import {
  buildMcpInstallCommand,
  buildMcpTransferJson,
  requiresPortableMcpJson,
} from "@/lib/mcp/config-transfer"
import { mcpServerLogsHref, useMcpServerLogs } from "@/hooks/mcp/use-mcp-server-logs"
import { useMcpServerTools } from "@/hooks/mcp/use-mcp-server-tools"
import { useMcpOAuthStatus } from "@/hooks/mcp/use-mcp-oauth-status"
import type { AgentStatus, DriftInfo } from "@/hooks/agent/use-agent-status"
import type { AgentId, McpServer, McpTransport } from "@cognia/agent-config-types"
import type { McpProbeState } from "@/lib/mcp/batch-discovery"
import { McpAgentChipGroup } from "../mcp-agent-chip-group"
import { McpAuthButton } from "./mcp-auth-button"
import { McpToolRulesCard } from "./mcp-tool-rules-card"
import { summarizeServer } from "./mcp-server-utils"

interface Props {
  server: McpServer
  favorite: boolean
  agentStatuses: AgentStatus[]
  agentDrift?: Partial<Record<AgentId, DriftInfo>>
  agentStatusesLoading: boolean
  probeState?: McpProbeState
  /** Why a managed server is not being used. It is not tested or connected while this is set. */
  hold?: ManagedMcpHold
  /** Sync manual test results back to the rail's probe state map. */
  onProbeResult?: (server: McpServer, result: McpDiscoveryResult) => void
  /** Clear a stale probe error in the rail after OAuth re-authentication succeeds. */
  onClearProbeError?: (serverId: string) => void
  onManageAgents?: () => void
  onToggle: (server: McpServer, enabled: boolean) => void | Promise<void>
  onToggleFavorite: (id: string) => void
  onEdit: (id: string) => void
  onClone: (server: McpServer) => void
  onExport: (server: McpServer) => void
  onDelete: (server: McpServer) => void
}

const KNOWN_ORIGINS = new Set([
  "manual",
  "preset",
  "agent-import",
  "project-import",
  "plugin",
  "builtin",
])

function formatOrigin(origin: string | undefined, t: ReturnType<typeof useTranslations>): string {
  const key = origin ?? "manual"
  return KNOWN_ORIGINS.has(key) ? t(`origin.${key}`) : key
}

const TRUST_BADGE: Record<string, string> = {
  trusted: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  pending: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  blocked: "bg-destructive/10 text-destructive",
  legacy: "bg-muted text-muted-foreground",
}

function TransportAvatarIcon({ transport }: { transport: McpTransport }) {
  if (transport === "stdio") return <TerminalIcon className="size-4" aria-hidden />
  if (transport === "sse") return <RadioIcon className="size-4" aria-hidden />
  return <GlobeIcon className="size-4" aria-hidden />
}

/**
 * Container-queried 4-sub-tab detail workspace for one MCP server.
 */
export function McpServerDetail({
  server,
  favorite,
  agentStatuses,
  agentDrift,
  agentStatusesLoading,
  probeState,
  hold,
  onProbeResult,
  onClearProbeError,
  onManageAgents,
  onToggle,
  onToggleFavorite,
  onEdit,
  onClone,
  onExport,
  onDelete,
}: Props) {
  const t = useTranslations("mcp.detail")
  const tAuth = useTranslations("mcp.auth")
  const tExport = useTranslations("mcp.export")
  const tList = useTranslations("mcp.list")
  const tRow = useTranslations("mcp.row")
  const tCard = useTranslations("mcp.card")
  const tTest = useTranslations("mcp.test")
  const tTools = useTranslations("mcp.tools")
  const tReach = useTranslations("surfaceReach")
  const tHold = useTranslations("mcp.hold")

  const subTab = useMcpPanelStore((s) => s.detailSubTab)
  const setSubTab = useMcpPanelStore((s) => s.setDetailSubTab)
  const [rpQuery, setRpQuery] = useState("")
  const [testing, setTesting] = useState(false)
  const [reviewing, setReviewing] = useState(false)
  const [authenticating, setAuthenticating] = useState(false)
  const [testResult, setTestResult] = useState<McpDiscoveryResult | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const toolsState = useMcpServerTools(server, hold)
  // Poll live logs only while the Logs & Metrics sub-tab is visible; one initial
  // read still drives the error count badge without spawning 2s polling timers
  // on every server click.
  const { logs, errorCount } = useMcpServerLogs(server.name, {
    limit: 30,
    autoRefresh: subTab === "logs",
  })

  const descriptor = useMemo(
    () => ({ transport: server.transport, config: server.config }),
    [server.transport, server.config]
  )
  const oauth = useMcpOAuthStatus(server.id, server.transport, server.name, descriptor)

  const serverOpsQuery = useLiveQuery(
    () => (subTab === "logs" ? loadMcpServerOperations(server.id) : Promise.resolve(undefined)),
    [subTab, server.id]
  )
  const opsLoading = subTab === "logs" && serverOpsQuery === undefined
  const serverOps = serverOpsQuery ?? null

  const testReach = useSurfaceReach({ capability: "sidecar", requirement: "desktop-shell" })
  const label = server.displayName?.trim() || server.name
  const trustState = server.trust?.state ?? "legacy"
  const reviewable = hold !== "vendor-pending"
  const needsTrustReview = reviewable && (trustState === "pending" || trustState === "legacy")
  // Trusting a server is not leave to reach this computer or the private
  // network. Every later check refuses the address until the user has seen it
  // and allowed it for this server.
  const localHost =
    reviewable && trustState !== "blocked" ? unapprovedLocalNetworkHost(server) : null
  const needsReview = needsTrustReview || localHost !== null
  const packageTurnsOff = server.managedBy?.declaration?.disallowedTools ?? []
  const oauthExpired = server.transport !== "stdio" && oauth.status === "expired"
  const config = server.config as Record<string, unknown>
  const cwdValue =
    server.transport === "stdio" && typeof config.cwd === "string" && config.cwd.trim().length > 0
      ? config.cwd.trim()
      : null
  const allowPrivateNetwork = server.transport !== "stdio" && config.allowPrivateNetwork === true
  const oauthScope =
    server.transport !== "stdio" &&
    typeof config.scope === "string" &&
    config.scope.trim().length > 0
      ? config.scope.trim()
      : null
  const clientMetadataUrl =
    server.transport !== "stdio" &&
    typeof config.clientMetadataUrl === "string" &&
    config.clientMetadataUrl.trim().length > 0
      ? config.clientMetadataUrl.trim()
      : null
  const portableOnly = requiresPortableMcpJson(server)
  const summaryLine = summarizeServer(server)

  function describeFailure(result: McpDiscoveryResult): string {
    return result.refusal
      ? tHold(`reason.${result.refusal}`)
      : (result.error ?? tTest("unknownError"))
  }

  // Surface any active failure from either a manual test or a batch connectivity probe.
  const latestFailureError =
    testResult && !testResult.ok
      ? describeFailure(testResult)
      : probeState?.status === "error"
        ? (probeState.error ?? tRow("probeDiscoveryFailed"))
        : null

  const activeIssues = useMemo(() => {
    const list: string[] = []
    if (localHost) {
      list.push(t(needsTrustReview ? "localReviewBody" : "localAccessBody", { host: localHost }))
    } else if (needsTrustReview) {
      list.push(t("issueTrustReview", { revision: server.revision ?? 1 }))
    }
    if (oauthExpired) list.push(t("issueOAuthExpired"))
    if (latestFailureError) list.push(t("issueProbeFailed", { error: latestFailureError }))
    return list
  }, [needsTrustReview, localHost, oauthExpired, latestFailureError, server.revision, t])

  const deniedToolCount = useMemo(() => {
    if (toolsState.tools.length === 0) return 0
    const denied = new Set(
      resolveDeniedToolNames(
        server,
        toolsState.tools.map((tool) => tool.name)
      )
    )
    return toolsState.tools.filter((tool) => denied.has(tool.name)).length
  }, [server, toolsState.tools])

  const detectedAgents = useMemo(
    () => agentStatuses.filter((status) => status.exists || Boolean(status.parseError)),
    [agentStatuses]
  )
  const projectedDetectedCount = useMemo(
    () => detectedAgents.filter((status) => server.appsEnabled?.[status.agent.id] === true).length,
    [detectedAgents, server.appsEnabled]
  )

  const filteredResources = useMemo(() => {
    const q = rpQuery.trim().toLowerCase()
    if (!q) return toolsState.resources
    return toolsState.resources.filter((r) =>
      [r.name ?? "", r.uri, r.description ?? "", r.mimeType ?? ""].some((s) =>
        s.toLowerCase().includes(q)
      )
    )
  }, [toolsState.resources, rpQuery])

  const filteredPrompts = useMemo(() => {
    const q = rpQuery.trim().toLowerCase()
    if (!q) return toolsState.prompts
    return toolsState.prompts.filter((p) =>
      [
        p.name,
        p.description ?? "",
        ...(p.arguments?.map((a) => `${a.name} ${a.description ?? ""}`) ?? []),
      ].some((s) => s.toLowerCase().includes(q))
    )
  }, [toolsState.prompts, rpQuery])

  const runTest = async () => {
    if (testing) return
    if (hold) {
      toast.error(tHold(`reason.${hold}`))
      return
    }
    if (!testReach.available) {
      toast.error(tReach(`block.${testReach.block}`))
      return
    }
    setTesting(true)
    try {
      const result = await testMcpServer(server, {
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      })
      setTestResult(result)
      onProbeResult?.(server, result)
      if (result.ok) {
        toast.success(tTest("success", { name: label, count: result.toolCount }))
      } else {
        toast.error(tTest("error", { name: label, error: describeFailure(result) }))
      }
      loggers.mcp.info("settings.serverTestResult", { id: server.id, ok: result.ok })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      loggers.mcp.error("settings.serverTestThrew", err)
      toast.error(tTest("error", { name: label, error: message }))
    } finally {
      setTesting(false)
    }
  }

  const runReview = async (allowLocalNetwork = false) => {
    if (reviewing) return
    setReviewing(true)
    try {
      await reviewMcpServer(server.id, true, { allowLocalNetwork })
      toast.success(tCard("reviewed", { name: label }))
    } catch (err) {
      toast.error(
        err instanceof McpLocalNetworkApprovalRequired
          ? t("localAccessTitle", { host: err.host })
          : err instanceof Error
            ? err.message
            : String(err)
      )
    } finally {
      setReviewing(false)
    }
  }

  const runReauth = async () => {
    if (authenticating) return
    if (!isTauri()) {
      toast.error(tAuth("desktopOnly"))
      return
    }
    setAuthenticating(true)
    try {
      const res = await mcpOAuthAuthenticate(server.id, descriptor)
      if (res.ok) {
        toast.success(tAuth("success", { name: server.name }))
        setTestResult((prev) => (prev && !prev.ok ? null : prev))
        onClearProbeError?.(server.id)
      } else if (res.status === "denied") {
        toast.error(tAuth("denied", { name: server.name }))
      } else {
        toast.error(tAuth("error", { name: server.name, message: res.message }))
      }
      await oauth.refetch()
    } catch (err) {
      toast.error(
        tAuth("error", {
          name: server.name,
          message: err instanceof Error ? err.message : String(err),
        })
      )
    } finally {
      setAuthenticating(false)
    }
  }

  const copy = async (key: string, value: string, message: string) => {
    try {
      await writeClipboardText(value)
      setCopiedKey(key)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopiedKey(null), 1500)
      toast.success(message)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const secretCount = Object.keys((config.env ?? config.headers ?? {}) as object).length
  const rpTotal = toolsState.resourceCount + toolsState.promptCount
  const updatedDate = server.updatedAt ? new Date(server.updatedAt).toLocaleDateString() : "—"

  return (
    <div
      className="@container/mcp-detail flex h-full min-h-0 flex-col overflow-hidden"
      data-testid="mcp-server-detail"
    >
      {/* Compact Detail Header: Identity + 4 actions (Switch, Smart CTA, Edit, More) */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-foreground">
            <TransportAvatarIcon transport={server.transport} />
          </span>
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <h2 className="truncate text-sm font-semibold">{label}</h2>
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
                {server.transport}
              </span>
              <span
                className={cn(
                  "rounded px-1.5 py-0.5 text-[10px] font-medium",
                  TRUST_BADGE[trustState]
                )}
              >
                {tCard(`trust.${trustState}`)}
              </span>
              {hold && (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {tHold(`badge.${hold}`)}
                </span>
              )}
              {oauthExpired && (
                <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
                  {t("oauthExpiredBadge")}
                </span>
              )}
              {testResult && (
                <span
                  title={testResult.ok ? undefined : describeFailure(testResult)}
                  className={cn(
                    "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px]",
                    testResult.ok
                      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                      : "bg-destructive/10 text-destructive"
                  )}
                >
                  {testResult.ok ? (
                    <>
                      <CheckCircle2Icon className="size-3" />
                      {testResult.toolCount === 1
                        ? tRow("toolsOne", { count: testResult.toolCount })
                        : tRow("toolsOther", { count: testResult.toolCount })}
                    </>
                  ) : (
                    <>
                      <XCircleIcon className="size-3" />
                      {tRow("failed")}
                    </>
                  )}
                </span>
              )}
            </div>
            <p className="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground">
              {server.displayName?.trim() && server.displayName.trim() !== server.name
                ? `${server.name}${summaryLine ? ` · ${summaryLine}` : ""}`
                : summaryLine || server.name}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Switch
            checked={server.enabled}
            disabled={!reviewable && !server.enabled}
            onCheckedChange={(value) => void onToggle(server, value)}
            aria-label={
              server.enabled
                ? tRow("disableSwitch", { name: label })
                : tRow("enableSwitch", { name: label })
            }
          />
          {needsReview ? (
            <Button
              size="sm"
              className="h-8 text-xs"
              disabled={reviewing}
              // The address is named on the overview, next to the choice to allow it.
              onClick={() => (localHost ? setSubTab("overview") : void runReview())}
            >
              {reviewing ? (
                <Spinner className="size-3.5 sm:mr-1.5" />
              ) : (
                <ShieldCheckIcon className="size-3.5 sm:mr-1.5" />
              )}
              <span>{tCard("reviewTrust")}</span>
            </Button>
          ) : oauthExpired ? (
            <Button
              size="sm"
              className="h-8 text-xs"
              disabled={authenticating}
              onClick={() => void runReauth()}
            >
              {authenticating ? (
                <Spinner className="size-3.5 sm:mr-1.5" />
              ) : (
                <KeyRoundIcon className="size-3.5 sm:mr-1.5" />
              )}
              <span>{tAuth("reauthenticate")}</span>
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-xs"
              onClick={() => void runTest()}
              disabled={testing || Boolean(hold) || !testReach.available}
              title={
                hold
                  ? tHold(`reason.${hold}`)
                  : testReach.available
                    ? tRow("testTooltip")
                    : tReach(`block.${testReach.block}`)
              }
            >
              {testing ? (
                <Spinner className="size-3.5 sm:mr-1.5" />
              ) : (
                <PlayIcon className="size-3.5 sm:mr-1.5" />
              )}
              <span>{t("test")}</span>
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs"
            onClick={() => onEdit(server.id)}
          >
            <PencilIcon className="size-3.5 sm:mr-1.5" />
            <span>{t("edit")}</span>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="size-8"
                aria-label={tRow("moreActions", { name: label })}
                data-testid="mcp-detail-more"
              >
                <MoreHorizontalIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              {needsReview && oauthExpired && (
                <DropdownMenuItem disabled={authenticating} onSelect={() => void runReauth()}>
                  <KeyRoundIcon className="size-3.5" />
                  {tAuth("reauthenticate")}
                </DropdownMenuItem>
              )}
              {(needsReview || oauthExpired) && (
                <DropdownMenuItem
                  disabled={testing || Boolean(hold) || !testReach.available}
                  onSelect={() => void runTest()}
                >
                  <PlayIcon className="size-3.5" />
                  {t("test")}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => onToggleFavorite(server.id)}>
                <StarIcon className={cn("size-3.5", favorite && "fill-current text-amber-500")} />
                {favorite
                  ? tCard("unfavorite", { name: label })
                  : tCard("favorite", { name: label })}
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
        </div>
      </div>

      {/* 4 Detail Sub-Tabs directly under Header */}
      <Tabs
        value={subTab}
        onValueChange={(next) => setSubTab(next as McpDetailSubTab)}
        className="flex min-h-0 flex-1 flex-col gap-0 overflow-hidden"
      >
        <div className="shrink-0 overflow-x-auto border-b px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <TabsList
            variant="line"
            aria-label={t("subTabsAria")}
            className="h-9 gap-4 p-0 group-data-[orientation=horizontal]/tabs:h-9"
          >
            <TabsTrigger
              value="overview"
              data-testid="mcp-subtab-overview"
              className="flex-none px-0.5 text-xs"
            >
              {t("subTabOverview")}
            </TabsTrigger>
            <TabsTrigger
              value="tools"
              data-testid="mcp-subtab-tools"
              className="flex-none gap-1.5 px-0.5 text-xs"
            >
              <span>{t("subTabTools")}</span>
              {toolsState.tools.length > 0 && (
                <span className="rounded-full bg-muted px-1.5 py-px text-[10px] font-normal tabular-nums text-muted-foreground">
                  {deniedToolCount > 0
                    ? t("subTabToolsDeniedCount", {
                        denied: deniedToolCount,
                        total: toolsState.tools.length,
                      })
                    : toolsState.tools.length}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger
              value="rp"
              data-testid="mcp-subtab-rp"
              className="flex-none gap-1.5 px-0.5 text-xs"
            >
              <span>{t("subTabResourcesPrompts")}</span>
              {rpTotal > 0 && (
                <span className="rounded-full bg-muted px-1.5 py-px text-[10px] font-normal tabular-nums text-muted-foreground">
                  {toolsState.resourceCount} · {toolsState.promptCount}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger
              value="logs"
              data-testid="mcp-subtab-logs"
              className="flex-none gap-1.5 px-0.5 text-xs"
            >
              <span>{t("subTabLogs")}</span>
              {errorCount > 0 && (
                <span className="rounded-full bg-destructive/10 px-1.5 py-px text-[10px] font-medium tabular-nums text-destructive">
                  {t("subTabErrorsBadge", { count: errorCount })}
                </span>
              )}
            </TabsTrigger>
          </TabsList>
        </div>

        {/* ── SUB-TAB 1: OVERVIEW ── */}
        <TabsContent
          value="overview"
          className="mt-0 min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3"
          data-testid="mcp-detail-overview"
        >
          {hold && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/60 px-3 py-2.5"
              data-testid="mcp-detail-hold-banner"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-xs font-medium">{tHold("title")}</p>
                <p className="text-[11px] text-muted-foreground">{tHold(`reason.${hold}`)}</p>
              </div>
              <Button asChild size="sm" variant="outline" className="h-7 shrink-0 text-xs">
                <Link href={externalServicesHref(server.managedBy?.serviceId)}>
                  {tHold("openServices")}
                </Link>
              </Button>
            </div>
          )}

          {activeIssues.length > 0 && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5"
              data-testid="mcp-detail-action-banner"
            >
              <div className="min-w-0 space-y-0.5">
                {activeIssues.length === 1 ? (
                  <>
                    <p className="text-xs font-medium">
                      {localHost
                        ? t(needsTrustReview ? "localReviewTitle" : "localAccessTitle", {
                            host: localHost,
                          })
                        : needsTrustReview
                          ? t("reviewTitle")
                          : oauthExpired
                            ? t("oauthExpiredTitle")
                            : t("probeErrorTitle")}
                    </p>
                    <p className="text-[11px] text-muted-foreground">
                      {localHost
                        ? activeIssues[0]
                        : needsTrustReview
                          ? t("reviewBody")
                          : oauthExpired
                            ? t("oauthExpiredBody")
                            : latestFailureError}
                    </p>
                  </>
                ) : (
                  <>
                    <p className="text-xs font-medium">
                      {t("multiIssueTitle", { count: activeIssues.length })}
                    </p>
                    <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground">
                      {activeIssues.map((issue) => (
                        <li key={issue}>{issue}</li>
                      ))}
                    </ul>
                  </>
                )}
                {needsTrustReview && packageTurnsOff.length > 0 && (
                  <p className="text-[11px] text-muted-foreground">
                    {t("packageTurnsOff", { tools: packageTurnsOff.join(", ") })}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {needsReview && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={reviewing}
                    data-testid="mcp-detail-review"
                    onClick={() => void runReview(localHost !== null)}
                  >
                    {reviewing ? (
                      <Spinner className="mr-1 size-3" />
                    ) : (
                      <ShieldCheckIcon className="mr-1 size-3" />
                    )}
                    {localHost
                      ? t(needsTrustReview ? "trustAndAllowLocal" : "allowLocal", {
                          host: localHost,
                        })
                      : tCard("reviewTrust")}
                  </Button>
                )}
                {oauthExpired && (
                  <Button
                    size="sm"
                    className="h-7 text-xs"
                    disabled={authenticating}
                    onClick={() => void runReauth()}
                  >
                    {tAuth("reauthenticate")}
                  </Button>
                )}
                {latestFailureError && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={testing || Boolean(hold) || !testReach.available}
                    onClick={() => void runTest()}
                  >
                    {t("retryTest")}
                  </Button>
                )}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 @[660px]/mcp-detail:grid-cols-2">
            {/* Box 1: Connection & Credentials */}
            <div className="flex flex-col gap-2.5 rounded-lg border bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold">{t("connectionTitle")}</h3>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    variant="outline"
                    size="sm"
                    className={cn(
                      "h-6 gap-1 px-2 text-[11px]",
                      copiedKey === "json" &&
                        "border-emerald-500/40 text-emerald-700 dark:text-emerald-300"
                    )}
                    onClick={() =>
                      void copy(
                        "json",
                        buildMcpTransferJson([
                          { name: server.name, transport: server.transport, config },
                        ]),
                        t("copiedJson")
                      )
                    }
                  >
                    {copiedKey === "json" && <CheckIcon className="size-3" aria-hidden />}
                    {t("copyJson")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className={cn(
                      "h-6 gap-1 px-2 text-[11px]",
                      copiedKey === "cmd" &&
                        "border-emerald-500/40 text-emerald-700 dark:text-emerald-300"
                    )}
                    disabled={portableOnly}
                    onClick={() =>
                      void copy(
                        "cmd",
                        buildMcpInstallCommand(
                          { name: server.name, transport: server.transport, config },
                          "claude-code"
                        ),
                        t("copiedCommand")
                      )
                    }
                  >
                    {copiedKey === "cmd" && <CheckIcon className="size-3" aria-hidden />}
                    {t("copyCommand")}
                  </Button>
                </div>
              </div>
              {portableOnly && (
                <p className="text-[11px] text-muted-foreground">{tExport("scopeRequiresJson")}</p>
              )}
              <pre className="overflow-x-auto rounded-md bg-muted/60 px-2.5 py-2 font-mono text-[11px] leading-relaxed">
                {summaryLine || t("nothingConfigured")}
              </pre>
              {(cwdValue || allowPrivateNetwork || oauthScope || clientMetadataUrl) && (
                <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
                  {cwdValue && (
                    <span
                      className="inline-flex min-w-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono"
                      data-testid="mcp-detail-cwd"
                      title={cwdValue}
                    >
                      <FolderIcon className="size-3 shrink-0" aria-hidden />
                      <span className="truncate">{cwdValue}</span>
                    </span>
                  )}
                  {allowPrivateNetwork && (
                    <Badge
                      variant="secondary"
                      className="h-5 px-1.5 text-[10px]"
                      data-testid="mcp-detail-private-net"
                    >
                      {t("privateNetworkAllowed")}
                    </Badge>
                  )}
                  {oauthScope && (
                    <Badge
                      variant="outline"
                      className="h-5 max-w-full truncate px-1.5 font-mono text-[10px]"
                      data-testid="mcp-detail-oauth-scope"
                      title={oauthScope}
                    >
                      {t("oauthScopeBadge", { scope: oauthScope })}
                    </Badge>
                  )}
                  {clientMetadataUrl && (
                    <Badge
                      variant="outline"
                      className="h-5 max-w-full truncate px-1.5 font-mono text-[10px]"
                      data-testid="mcp-detail-cimd"
                      title={clientMetadataUrl}
                    >
                      {t("cimdBadge")}
                    </Badge>
                  )}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span>
                  {t("metaInline", {
                    origin: formatOrigin(server.origin, t),
                    revision: server.revision ?? 1,
                    secrets: secretCount,
                    updated: updatedDate,
                  })}
                </span>
                <McpAuthButton
                  server={server}
                  oauthState={{
                    status: oauth.status,
                    refetch: oauth.refetch,
                    busy: authenticating,
                    onAuthenticate: runReauth,
                  }}
                />
              </div>
            </div>

            {/* Box 2: Detected Agent Projection */}
            <div className="flex flex-col gap-2.5 rounded-lg border bg-card p-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold">
                  {t("agentsDetectedHeader", {
                    projected: projectedDetectedCount,
                    total: detectedAgents.length,
                  })}
                </h3>
                {onManageAgents && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-1.5 text-[11px] text-muted-foreground"
                    onClick={onManageAgents}
                    data-testid="mcp-manage-all-agents"
                  >
                    {t("manageAllAgents", { count: agentStatuses.length })}
                  </Button>
                )}
              </div>
              <McpAgentChipGroup
                server={server}
                statuses={agentStatuses}
                drift={agentDrift}
                loading={agentStatusesLoading}
              />
            </div>
          </div>
        </TabsContent>

        {/* ── SUB-TAB 2: TOOLS & RULES ── */}
        <TabsContent
          value="tools"
          className="mt-0 min-h-0 flex-1 overflow-y-auto px-4 py-3"
          data-testid="mcp-detail-tools"
        >
          <McpToolRulesCard server={server} embedded toolsState={toolsState} />
        </TabsContent>

        {/* ── SUB-TAB 3: RESOURCES & PROMPTS ── */}
        <TabsContent
          value="rp"
          className="mt-0 min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3"
          data-testid="mcp-detail-rp"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">{t("rpSubtitle")}</p>
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              disabled={!toolsState.canDiscover || toolsState.discovering}
              title={
                toolsState.canDiscover
                  ? t("rpRefreshTooltip")
                  : hold
                    ? tHold(`reason.${hold}`)
                    : tTools("desktopOnly")
              }
              onClick={() => void toolsState.discover()}
            >
              {toolsState.discovering ? (
                <Spinner className="mr-1.5 size-3" />
              ) : (
                <RefreshCwIcon className="mr-1.5 size-3" />
              )}
              {t("rpRefresh")}
            </Button>
          </div>

          {toolsState.error && (
            <p className="text-xs text-destructive" data-testid="mcp-rp-error">
              {toolsState.error}
            </p>
          )}

          {rpTotal === 0 ? (
            <div className="rounded-lg border border-dashed bg-card p-6 text-center">
              <p className="text-xs text-muted-foreground">
                {toolsState.loading
                  ? t("rpLoading")
                  : toolsState.canDiscover
                    ? t("rpEmpty")
                    : hold
                      ? tHold(`reason.${hold}`)
                      : tTools("desktopOnly")}
              </p>
            </div>
          ) : (
            <>
              <div className="relative">
                <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={rpQuery}
                  onChange={(event) => setRpQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && rpQuery) {
                      event.preventDefault()
                      setRpQuery("")
                    }
                  }}
                  placeholder={t("rpSearchPlaceholder")}
                  aria-label={t("rpSearchPlaceholder")}
                  className={cn("h-8 pl-8 text-xs", rpQuery && "pr-7")}
                />
                {rpQuery && (
                  <button
                    type="button"
                    onClick={() => setRpQuery("")}
                    aria-label={tList("clearSearch")}
                    className="absolute right-1.5 top-1/2 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <XIcon className="size-3" />
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 @[560px]/mcp-detail:grid-cols-2">
                {/* Resources column */}
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold">
                    {t("rpResourcesHeading", { count: filteredResources.length })}
                  </h3>
                  {filteredResources.length === 0 ? (
                    <p className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
                      {rpQuery.trim() ? t("rpNoMatch") : t("rpNoResources")}
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {filteredResources.map((resource) => {
                        const mention = mcpResourceMention(server, resource.uri)
                        return (
                          <div
                            key={resource.uri}
                            className="flex items-start justify-between gap-2 rounded-lg border bg-card p-2.5"
                            data-testid={`mcp-resource-row-${resource.uri}`}
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate text-xs font-medium">
                                  {resource.name || resource.uri}
                                </span>
                                {resource.mimeType && (
                                  <Badge
                                    variant="secondary"
                                    className="h-4 px-1 font-mono text-[9px]"
                                  >
                                    {resource.mimeType}
                                  </Badge>
                                )}
                              </div>
                              <p className="truncate font-mono text-[10px] text-muted-foreground">
                                {mention}
                              </p>
                              {resource.description && (
                                <p className="line-clamp-2 text-[10.5px] text-muted-foreground">
                                  {resource.description}
                                </p>
                              )}
                            </div>
                            <Button
                              variant="outline"
                              size="sm"
                              className={cn(
                                "h-6 shrink-0 gap-1 px-2 text-[10.5px]",
                                copiedKey === `res:${resource.uri}` &&
                                  "border-emerald-500/40 text-emerald-700 dark:text-emerald-300"
                              )}
                              onClick={() =>
                                void copy(`res:${resource.uri}`, mention, t("copiedMention"))
                              }
                            >
                              {copiedKey === `res:${resource.uri}` && (
                                <CheckIcon className="size-3" aria-hidden />
                              )}
                              {t("copyMention")}
                            </Button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                {/* Prompts column */}
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold">
                    {t("rpPromptsHeading", { count: filteredPrompts.length })}
                  </h3>
                  {filteredPrompts.length === 0 ? (
                    <p className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
                      {rpQuery.trim() ? t("rpNoMatch") : t("rpNoPrompts")}
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {filteredPrompts.map((prompt) => {
                        const slash = mcpPromptSlashCommand(server, prompt.name)
                        return (
                          <div
                            key={prompt.name}
                            className="flex items-start justify-between gap-2 rounded-lg border bg-card p-2.5"
                            data-testid={`mcp-prompt-row-${prompt.name}`}
                          >
                            <div className="min-w-0 space-y-1">
                              <p className="truncate font-mono text-[11.5px] font-semibold">
                                {slash}
                              </p>
                              {prompt.description && (
                                <p className="line-clamp-2 text-[10.5px] text-muted-foreground">
                                  {prompt.description}
                                </p>
                              )}
                              {prompt.arguments && prompt.arguments.length > 0 && (
                                <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                                  <span>{t("rpArgsLabel")}</span>
                                  {prompt.arguments.map((arg) => (
                                    <code
                                      key={arg.name}
                                      className="rounded bg-muted px-1 py-px font-mono text-[10px]"
                                    >
                                      {arg.name}
                                      {arg.required ? "*" : ""}
                                    </code>
                                  ))}
                                </div>
                              )}
                            </div>
                            <Button
                              variant="outline"
                              size="sm"
                              className={cn(
                                "h-6 shrink-0 gap-1 px-2 text-[10.5px]",
                                copiedKey === `prompt:${prompt.name}` &&
                                  "border-emerald-500/40 text-emerald-700 dark:text-emerald-300"
                              )}
                              onClick={() =>
                                void copy(`prompt:${prompt.name}`, slash, t("copiedPrompt"))
                              }
                            >
                              {copiedKey === `prompt:${prompt.name}` && (
                                <CheckIcon className="size-3" aria-hidden />
                              )}
                              {t("copyPrompt")}
                            </Button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </TabsContent>

        {/* ── SUB-TAB 4: LOGS & METRICS ── */}
        <TabsContent
          value="logs"
          className="mt-0 min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3"
          data-testid="mcp-detail-logs"
        >
          <div className="grid grid-cols-2 gap-2 @[480px]/mcp-detail:grid-cols-4">
            <MetricBox
              label={t("metricEvents")}
              value={opsLoading ? "—" : String(serverOps?.events ?? 0)}
            />
            <MetricBox
              label={t("metricFailureRate")}
              value={
                opsLoading
                  ? "—"
                  : new Intl.NumberFormat(undefined, {
                      style: "percent",
                      maximumFractionDigits: 1,
                    }).format(serverOps?.failureRate ?? 0)
              }
              danger={!opsLoading && (serverOps?.failures ?? 0) > 0}
            />
            <MetricBox
              label={t("metricConnectP95")}
              value={
                opsLoading || serverOps?.connectP95Ms === undefined
                  ? "—"
                  : `${serverOps.connectP95Ms}ms`
              }
            />
            <MetricBox
              label={t("metricLastError")}
              value={opsLoading ? "—" : (serverOps?.lastErrorCode ?? "—")}
              mono
            />
          </div>

          <div className="rounded-lg border bg-card p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="space-y-0.5">
                <h3 className="text-xs font-semibold">{t("logsTitle")}</h3>
                <p className="text-[11px] text-muted-foreground">{t("logsSubtitle")}</p>
              </div>
              <Button asChild variant="outline" size="sm" className="h-7 shrink-0 text-[11px]">
                <Link href={mcpServerLogsHref(server.name)}>{t("openLogs")}</Link>
              </Button>
            </div>
            {logs.length === 0 ? (
              <p className="py-3 text-center text-xs text-muted-foreground">{t("logsEmpty")}</p>
            ) : (
              <ul className="space-y-1 font-mono text-[11px]">
                {logs.map((entry, index) => (
                  <li key={`${entry.timestamp}-${index}`} className="flex items-baseline gap-2">
                    <span className="shrink-0 text-muted-foreground">
                      {new Date(entry.timestamp).toLocaleTimeString()}
                    </span>
                    <Badge
                      variant="outline"
                      className={cn(
                        "h-4 shrink-0 px-1 text-[9px] uppercase",
                        (entry.level === "error" || entry.level === "fatal") &&
                          "border-destructive/40 text-destructive"
                      )}
                    >
                      {entry.level}
                    </Badge>
                    <span className="min-w-0 flex-1 break-all" title={entry.message}>
                      {entry.message}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </TabsContent>
      </Tabs>
    </div>
  )
}

function MetricBox({
  label,
  value,
  danger = false,
  mono = false,
}: {
  label: string
  value: string
  danger?: boolean
  mono?: boolean
}) {
  return (
    <div className="rounded-lg border bg-card px-2.5 py-2">
      <p className="truncate text-[10px] text-muted-foreground">{label}</p>
      <p
        className={cn(
          "mt-0.5 truncate text-sm font-semibold tabular-nums",
          danger && "text-destructive",
          mono && "font-mono text-xs"
        )}
      >
        {value}
      </p>
    </div>
  )
}
