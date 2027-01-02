"use client"

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import { toast } from "sonner"
import { ServerIcon } from "lucide-react"

import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { getDb } from "@/lib/db/schema"
import { listMcpServers, updateMcpServer } from "@/lib/db/mcp-servers"
import { loadManagedMcpHolds } from "@/lib/db/external-services"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { testMcpServer, type McpDiscoveryResult } from "@/lib/mcp/discovery"
import {
  activeProbeStateForServer,
  mcpServerConfigFingerprint,
  runBatchMcpDiscovery,
  type McpProbeState,
} from "@/lib/mcp/batch-discovery"
import { useSurfaceReach } from "@/hooks/platform/use-surface-reach"
import { resolveDeniedToolNames } from "@/lib/mcp/tool-rules"
import { useMcpPanelStore } from "@/stores/mcp/mcp-panel-store"
import { useMcpPanelView } from "@/hooks/mcp"
import { useIsMobile } from "@/hooks/ui/use-mobile"
import { useAgentStatuses, type AgentStatus, type DriftInfo } from "@/hooks/agent/use-agent-status"
import { loggers } from "@cognia/logging"
import type { AgentId, McpServer } from "@cognia/agent-config-types"
import { McpBatchActionsBar } from "./mcp-batch-actions-bar"
import { McpFilterSheet } from "./mcp-filter-sheet"
import { McpServerDetail } from "./mcp-server-detail"
import { McpServerListPane } from "./mcp-server-list-pane"
import { cloneServerDraft } from "./mcp-server-utils"
import { blankServerSeed } from "./server-seed"

/**
 * "My Servers" — a master-detail pane: the rail lists every configured server,
 * the detail half owns one server's tools, agent projection, auth and logs.
 *
 * Replaces a card grid whose tiles all showed the same four badges and hid
 * everything else behind a modal. On mobile the detail half becomes a Sheet,
 * because a 320px rail beside a detail pane does not fit a phone.
 *
 * Both halves render inside a fixed-height flex box and scroll independently,
 * so switching tabs or selecting a row never changes the panel's height.
 */
interface McpMyServersTabProps {
  /** Optional parent-owned server snapshot so McpPanel and this tab share one live query. */
  servers?: McpServer[]
  /** Optional parent-owned agent snapshot to avoid duplicate subscriptions. */
  agentStatuses?: AgentStatus[]
  agentDrift?: Partial<Record<AgentId, DriftInfo>>
  agentStatusesLoading?: boolean
}

export function McpMyServersTab({
  servers: serversProp,
  agentStatuses: agentStatusesProp,
  agentDrift: agentDriftProp,
  agentStatusesLoading: agentStatusesLoadingProp,
}: McpMyServersTabProps) {
  const hasParentCatalog = agentStatusesProp !== undefined
  if (hasParentCatalog) {
    return (
      <McpMyServersTabBody
        liveServers={serversProp}
        agentStatuses={agentStatusesProp}
        agentDrift={agentDriftProp ?? {}}
        agentStatusesLoading={agentStatusesLoadingProp ?? false}
      />
    )
  }
  return <McpMyServersTabStandalone />
}

function McpMyServersTabStandalone() {
  const liveServers = useLiveQuery(() => listMcpServers(), [])
  const servers = useMemo(() => liveServers ?? [], [liveServers])
  const { statuses, drift, loading } = useAgentStatuses(servers)
  return (
    <McpMyServersTabBody
      liveServers={liveServers}
      agentStatuses={statuses}
      agentDrift={drift}
      agentStatusesLoading={loading}
    />
  )
}

function McpMyServersTabBody({
  liveServers,
  agentStatuses,
  agentDrift,
  agentStatusesLoading,
}: {
  liveServers: McpServer[] | undefined
  agentStatuses: AgentStatus[]
  agentDrift: Partial<Record<AgentId, DriftInfo>>
  agentStatusesLoading: boolean
}) {
  const t = useTranslations("mcp")

  const search = useMcpPanelStore((s) => s.search)
  const transportFilter = useMcpPanelStore((s) => s.transportFilter)
  const statusFilter = useMcpPanelStore((s) => s.statusFilter)
  const trustFilter = useMcpPanelStore((s) => s.trustFilter)
  const selection = useMcpPanelStore((s) => s.selection)
  const multiSelectMode = useMcpPanelStore((s) => s.multiSelectMode)
  const toggleSelection = useMcpPanelStore((s) => s.toggleSelection)
  const selectAll = useMcpPanelStore((s) => s.selectAll)
  const clearSelection = useMcpPanelStore((s) => s.clearSelection)
  const setMultiSelectMode = useMcpPanelStore((s) => s.setMultiSelectMode)
  const openCreate = useMcpPanelStore((s) => s.openCreate)
  const openEdit = useMcpPanelStore((s) => s.openEdit)
  const setDeleteTarget = useMcpPanelStore((s) => s.setDeleteTarget)
  const setActiveTab = useMcpPanelStore((s) => s.setActiveTab)
  const detailServerId = useMcpPanelStore((s) => s.detailServerId)
  const openDetail = useMcpPanelStore((s) => s.openDetail)
  const closeDetail = useMcpPanelStore((s) => s.closeDetail)
  const openExport = useMcpPanelStore((s) => s.openExport)

  const isMobile = useIsMobile()
  const { view, groupBy, isFavorite, setView, setGroupBy, toggleFavorite } = useMcpPanelView()
  const density = view === "list" ? "compact" : "comfortable"

  const servers = useMemo(() => liveServers ?? [], [liveServers])

  // Which managed servers Cognia leaves alone, and why. Until this is read, no
  // managed server is known to be free, so the batch test waits for it.
  const holds = useLiveQuery(() => loadManagedMcpHolds(servers), [servers])

  const [rawProbeStates, setRawProbeStates] = useState<Map<string, McpProbeState>>(() => new Map())
  const [testingBatch, setTestingBatch] = useState(false)
  const probeAbortRef = useRef<AbortController | null>(null)
  const liveServersRef = useRef(servers)
  const holdsRef = useRef(holds)
  useEffect(() => {
    liveServersRef.current = servers
    holdsRef.current = holds
  }, [servers, holds])
  const testReach = useSurfaceReach({ capability: "sidecar", requirement: "desktop-shell" })

  useEffect(() => {
    return () => {
      probeAbortRef.current?.abort()
    }
  }, [])

  const probeStates = useMemo(() => {
    const active = new Map<string, McpProbeState>()
    for (const server of servers) {
      if (holds?.has(server.id)) continue
      const valid = activeProbeStateForServer(server, rawProbeStates.get(server.id))
      if (valid) active.set(server.id, valid)
    }
    return active
  }, [servers, rawProbeStates, holds])

  const enabledCount = useMemo(() => servers.filter((s) => s.enabled).length, [servers])
  const needsAttentionCount = useMemo(
    () =>
      servers.filter((s) => {
        // No review can admit a server whose vendor does not admit Cognia.
        if (holds?.get(s.id) === "vendor-pending") return false
        const st = s.trust?.state ?? "legacy"
        return (
          st === "pending" ||
          st === "legacy" ||
          st === "blocked" ||
          probeStates.get(s.id)?.status === "error"
        )
      }).length,
    [servers, probeStates, holds]
  )

  const agentCounts = useMemo(() => {
    const detectedIds = new Set(agentStatuses.filter((st) => st.exists).map((st) => st.agent.id))
    const map = new Map<string, number>()
    for (const server of servers) {
      if (holds?.has(server.id)) continue
      let count = 0
      for (const [id, on] of Object.entries(server.appsEnabled ?? {})) {
        if (on && detectedIds.has(id as never)) count += 1
      }
      if (count > 0) map.set(server.id, count)
    }
    return map
  }, [agentStatuses, servers, holds])

  // One capability query for the whole rail — the alternative (a hook per row)
  // is what made the old grid slow to open with many servers.
  const capabilityRows = useLiveQuery(() => getDb().mcpCapabilityCache.toArray(), [])
  const { toolNames, toolCounts, deniedToolCounts } = useMemo(() => {
    const freshest = new Map<string, string[]>()
    const seenAt = new Map<string, number>()
    for (const row of capabilityRows ?? []) {
      if ((seenAt.get(row.serverId) ?? -1) >= row.updatedAt) continue
      seenAt.set(row.serverId, row.updatedAt)
      freshest.set(
        row.serverId,
        row.tools.map((tool) => tool.name)
      )
    }
    const counts = new Map<string, number>()
    const denied = new Map<string, number>()
    for (const server of servers) {
      const tools = freshest.get(server.id)
      if (!tools) continue
      counts.set(server.id, tools.length)
      const deniedNames = new Set(resolveDeniedToolNames(server, tools))
      denied.set(server.id, tools.filter((tool) => deniedNames.has(tool)).length)
    }
    return { toolNames: freshest, toolCounts: counts, deniedToolCounts: denied }
  }, [capabilityRows, servers])

  const deferredSearch = useDeferredValue(search)

  const visibleServers = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase()
    return servers.filter((s) => {
      if (transportFilter !== "all" && s.transport !== transportFilter) return false
      if (statusFilter === "enabled" && !s.enabled) return false
      if (statusFilter === "disabled" && s.enabled) return false
      const rowTrust = s.trust?.state ?? "legacy"
      if (
        (trustFilter === "attention" || trustFilter === "needs-review") &&
        holds?.get(s.id) === "vendor-pending"
      )
        return false
      if (trustFilter === "attention") {
        const probeFailed = probeStates.get(s.id)?.status === "error"
        if (
          rowTrust !== "pending" &&
          rowTrust !== "legacy" &&
          rowTrust !== "blocked" &&
          !probeFailed
        ) {
          return false
        }
      } else if (trustFilter === "needs-review") {
        if (rowTrust !== "pending" && rowTrust !== "legacy") return false
      } else if (trustFilter !== "all" && rowTrust !== trustFilter) {
        return false
      }
      if (!q) return true
      const cfg = s.config as { command?: string; url?: string; args?: string[] }
      const haystack = [
        s.name,
        s.displayName ?? "",
        s.transport,
        cfg.command ?? "",
        cfg.url ?? "",
        (cfg.args ?? []).join(" "),
        (toolNames.get(s.id) ?? []).join(" "),
      ]
        .join(" ")
        .toLowerCase()
      return haystack.includes(q)
    })
  }, [
    servers,
    deferredSearch,
    transportFilter,
    statusFilter,
    trustFilter,
    toolNames,
    probeStates,
    holds,
  ])

  // Keep the detail pane pointed at a row that is actually visible. A still-
  // visible selection is left alone; otherwise the first visible server takes
  // over. Skipped on mobile so the Sheet never opens unprompted.
  useEffect(() => {
    // Dexie returns undefined until the first snapshot. An empty fallback
    // here would discard the server selected by a preset or a deep link.
    if (isMobile || liveServers === undefined) return
    const ids = visibleServers.map((s) => s.id)
    if (detailServerId && ids.includes(detailServerId)) return
    if (ids.length > 0) openDetail(ids[0])
    else closeDetail()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `detailServerId` is read but deliberately not a dep: re-running on selection writes would fight user clicks (mirrors skill-panel).
  }, [visibleServers, isMobile, liveServers])

  const activeServer = servers.find((s) => s.id === detailServerId) ?? null

  const allVisibleSelected =
    visibleServers.length > 0 && visibleServers.every((s) => selection.has(s.id))
  const toggleSelectAll = () => {
    if (allVisibleSelected) clearSelection()
    else selectAll(visibleServers.map((s) => s.id))
  }

  const testableServers = useMemo(
    () => (holds ? visibleServers.filter((s) => s.enabled && !holds.has(s.id)) : []),
    [visibleServers, holds]
  )

  const handleCancelBatchTest = useCallback(() => {
    probeAbortRef.current?.abort()
  }, [])

  const handleBatchTestEnabled = useCallback(async () => {
    if (
      probeAbortRef.current !== null ||
      testingBatch ||
      testableServers.length === 0 ||
      !testReach.available
    )
      return
    const controller = new AbortController()
    probeAbortRef.current = controller
    setTestingBatch(true)
    try {
      const summary = await runBatchMcpDiscovery(
        testableServers,
        (server, signal) =>
          testMcpServer(server, {
            credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
            signal,
          }),
        {
          signal: controller.signal,
          isStillValid: (server, fp) => {
            const current = liveServersRef.current.find((s) => s.id === server.id)
            return Boolean(
              current?.enabled &&
              !holdsRef.current?.has(server.id) &&
              mcpServerConfigFingerprint(current) === fp
            )
          },
          onUpdate: (serverId, state) => {
            setRawProbeStates((prev) => {
              const next = new Map(prev)
              if (state) next.set(serverId, state)
              else next.delete(serverId)
              return next
            })
          },
        }
      )
      if (!controller.signal.aborted) {
        toast.info(
          t("list.connectivitySummary", {
            passed: summary.passed,
            failed: summary.failed,
          })
        )
      }
    } finally {
      if (probeAbortRef.current === controller) {
        probeAbortRef.current = null
      }
      setTestingBatch(false)
    }
  }, [testingBatch, testableServers, testReach.available, t])

  const handleToggle = useCallback(async (server: McpServer, enabled: boolean) => {
    try {
      await updateMcpServer(server.id, { enabled })
      loggers.mcp.info("settings.serverToggled", { id: server.id, enabled })
    } catch (err) {
      loggers.mcp.error("settings.serverToggleFailed", err, { id: server.id })
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const handleToggleFavorite = useCallback(
    (id: string) => {
      void toggleFavorite(id)
    },
    [toggleFavorite]
  )

  const handleClone = useCallback(
    (server: McpServer) =>
      openCreate(
        cloneServerDraft(server, {
          existingNames: servers.map((s) => s.name),
          copyDisplayName: (displayName) => t("clone.displayName", { name: displayName }),
        })
      ),
    [openCreate, servers, t]
  )

  const handleExport = useCallback((server: McpServer) => openExport([server.id]), [openExport])

  const handleDelete = useCallback(
    (server: McpServer) =>
      setDeleteTarget({
        serverId: server.id,
        name: server.displayName?.trim() || server.name,
        managed: Boolean(server.managedBy),
      }),
    [setDeleteTarget]
  )

  const handleDetailProbeResult = useCallback((server: McpServer, result: McpDiscoveryResult) => {
    const fingerprint = mcpServerConfigFingerprint(server)
    setRawProbeStates((prev) => {
      const next = new Map(prev)
      next.set(
        server.id,
        result.ok
          ? {
              status: "ok",
              fingerprint,
              toolCount: result.toolCount,
              durationMs: result.durationMs,
            }
          : {
              status: "error",
              fingerprint,
              error: result.error,
            }
      )
      return next
    })
  }, [])

  const handleClearProbeError = useCallback((serverId: string) => {
    setRawProbeStates((prev) => {
      if (prev.get(serverId)?.status !== "error") return prev
      const next = new Map(prev)
      next.delete(serverId)
      return next
    })
  }, [])

  const listPane = (
    <McpServerListPane
      servers={visibleServers}
      totalCount={servers.length}
      enabledCount={enabledCount}
      needsReviewCount={needsAttentionCount}
      density={density}
      groupBy={groupBy}
      selection={selection}
      multiSelectMode={multiSelectMode}
      activeId={isMobile ? null : detailServerId}
      isFavorite={isFavorite}
      toolCounts={toolCounts}
      deniedToolCounts={deniedToolCounts}
      agentCounts={agentCounts}
      probeStates={probeStates}
      holds={holds}
      testingBatch={testingBatch}
      canBatchTest={testReach.available && testableServers.length > 0}
      onTestEnabled={() => void handleBatchTestEnabled()}
      onCancelTest={handleCancelBatchTest}
      onSetDensity={(next) => void setView(next === "compact" ? "list" : "grid")}
      onSetGroupBy={(next) => void setGroupBy(next)}
      onSetMultiSelectMode={setMultiSelectMode}
      onOpen={openDetail}
      onToggleSelect={toggleSelection}
      onToggleSelectAll={toggleSelectAll}
      onToggleFavorite={handleToggleFavorite}
      onToggle={handleToggle}
      onCreate={() => void blankServerSeed().then(openCreate)}
      onEdit={openEdit}
      onClone={handleClone}
      onExport={handleExport}
      onDelete={handleDelete}
      onBrowsePresets={() => setActiveTab("presets")}
    />
  )

  const detail = activeServer ? (
    <McpServerDetail
      key={activeServer.id}
      server={activeServer}
      favorite={isFavorite(activeServer.id)}
      agentStatuses={agentStatuses}
      agentDrift={agentDrift}
      agentStatusesLoading={agentStatusesLoading}
      probeState={probeStates.get(activeServer.id)}
      hold={holds?.get(activeServer.id)}
      onProbeResult={handleDetailProbeResult}
      onClearProbeError={handleClearProbeError}
      onManageAgents={() => setActiveTab("agents")}
      onToggle={handleToggle}
      onToggleFavorite={handleToggleFavorite}
      onEdit={openEdit}
      onClone={handleClone}
      onExport={handleExport}
      onDelete={handleDelete}
    />
  ) : null

  return (
    <div
      className="grid min-h-0 w-full flex-1 grid-cols-1 md:grid-cols-[minmax(236px,268px)_minmax(0,1fr)] md:divide-x"
      data-testid="mcp-my-servers-tab"
      data-layout="master-detail"
    >
      <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">{listPane}</div>

      {!isMobile && (
        <div className="hidden min-h-0 min-w-0 flex-col overflow-hidden md:flex">
          {detail ?? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
              <ServerIcon className="size-8 text-muted-foreground/30" />
              <p className="text-xs text-muted-foreground">{t("detail.noSelection")}</p>
            </div>
          )}
        </div>
      )}

      {isMobile && (
        <Sheet
          open={Boolean(activeServer)}
          onOpenChange={(open) => {
            if (!open) closeDetail()
          }}
        >
          <SheetContent side="right" className="w-full overflow-hidden p-0 sm:max-w-lg">
            <SheetHeader className="sr-only">
              <SheetTitle>{activeServer?.displayName || activeServer?.name}</SheetTitle>
              <SheetDescription>{t("detail.connectionSubtitle")}</SheetDescription>
            </SheetHeader>
            {detail}
          </SheetContent>
        </Sheet>
      )}

      <McpBatchActionsBar servers={servers} />
      <McpFilterSheet />
    </div>
  )
}
