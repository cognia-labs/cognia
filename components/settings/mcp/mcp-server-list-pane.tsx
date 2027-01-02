"use client"

import { useTranslations } from "next-intl"
import {
  ActivityIcon,
  CheckSquareIcon,
  FilterIcon,
  Loader2Icon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { useMcpPanelStore } from "@/stores/mcp/mcp-panel-store"
import { isMcpPanelGroupBy, isMcpPanelView, type McpPanelGroupBy } from "@/hooks/mcp"
import type { McpServer } from "@cognia/agent-config-types"
import type { ManagedMcpHold } from "@/lib/external-services/suspension"
import type { McpProbeState } from "@/lib/mcp/batch-discovery"
import { McpServerList } from "./mcp-server-list"
import type { McpRowDensity } from "./mcp-server-row"

interface Props {
  /** Servers surviving search + filters. */
  servers: McpServer[]
  /** Total configured servers, so the empty states and quick chips can count cleanly. */
  totalCount: number
  /** Enabled servers across the full catalog (for the quick chip). */
  enabledCount?: number
  /** Unreviewed / pending servers across the full catalog (for the quick chip). */
  needsReviewCount?: number
  density: McpRowDensity
  groupBy: McpPanelGroupBy
  selection: Set<string>
  multiSelectMode?: boolean
  activeId: string | null
  isFavorite: (id: string) => boolean
  toolCounts: ReadonlyMap<string, number>
  deniedToolCounts: ReadonlyMap<string, number>
  agentCounts?: ReadonlyMap<string, number>
  probeStates?: ReadonlyMap<string, McpProbeState>
  /** serverId → why a managed server is not being used. */
  holds?: ReadonlyMap<string, ManagedMcpHold>
  testingBatch?: boolean
  canBatchTest?: boolean
  onTestEnabled?: () => void
  onCancelTest?: () => void
  onSetDensity: (density: McpRowDensity) => void
  onSetGroupBy: (groupBy: McpPanelGroupBy) => void
  onSetMultiSelectMode?: (enabled: boolean) => void
  onOpen: (id: string) => void
  onToggleSelect: (id: string) => void
  onToggleSelectAll: () => void
  onToggleFavorite: (id: string) => void
  onToggle: (server: McpServer, enabled: boolean) => void | Promise<void>
  onCreate: () => void
  onEdit: (id: string) => void
  onClone: (server: McpServer) => void
  onExport: (server: McpServer) => void
  onDelete: (server: McpServer) => void
  onBrowsePresets: () => void
}

/**
 * The streamlined master rail: one compact toolbar row (search, filter sheet,
 * batch connectivity probe, view/group/density/multi-select menu), three quick
 * status chips, an on-demand multi-select bar, and the server list.
 */
export function McpServerListPane({
  servers,
  totalCount,
  enabledCount,
  needsReviewCount,
  density,
  groupBy,
  selection,
  multiSelectMode = false,
  activeId,
  isFavorite,
  toolCounts,
  deniedToolCounts,
  agentCounts,
  probeStates,
  holds,
  testingBatch = false,
  canBatchTest = false,
  onTestEnabled,
  onCancelTest,
  onSetDensity,
  onSetGroupBy,
  onSetMultiSelectMode,
  onOpen,
  onToggleSelect,
  onToggleSelectAll,
  onToggleFavorite,
  onToggle,
  onCreate,
  onEdit,
  onClone,
  onExport,
  onDelete,
  onBrowsePresets,
}: Props) {
  const t = useTranslations("mcp")
  const tList = useTranslations("mcp.list")
  const tView = useTranslations("mcp.view")

  const search = useMcpPanelStore((s) => s.search)
  const setSearch = useMcpPanelStore((s) => s.setSearch)
  const transportFilter = useMcpPanelStore((s) => s.transportFilter)
  const statusFilter = useMcpPanelStore((s) => s.statusFilter)
  const trustFilter = useMcpPanelStore((s) => s.trustFilter)
  const setTransportFilter = useMcpPanelStore((s) => s.setTransportFilter)
  const setStatusFilter = useMcpPanelStore((s) => s.setStatusFilter)
  const setTrustFilter = useMcpPanelStore((s) => s.setTrustFilter)
  const setFilterSheetOpen = useMcpPanelStore((s) => s.setFilterSheetOpen)
  const resetFilters = useMcpPanelStore((s) => s.resetFilters)

  const activeFilterCount =
    (transportFilter !== "all" ? 1 : 0) +
    (statusFilter !== "all" ? 1 : 0) +
    (trustFilter !== "all" ? 1 : 0)
  const filtersActive = search.trim().length > 0 || activeFilterCount > 0
  const showCheckboxes = multiSelectMode || selection.size > 0
  const allVisibleSelected = servers.length > 0 && servers.every((s) => selection.has(s.id))

  const resolvedEnabledCount = enabledCount ?? servers.filter((s) => s.enabled).length
  const resolvedNeedsReviewCount =
    needsReviewCount ??
    servers.filter((s) => {
      const st = s.trust?.state ?? "legacy"
      return (
        st === "pending" ||
        st === "legacy" ||
        st === "blocked" ||
        probeStates?.get(s.id)?.status === "error"
      )
    }).length

  const chipAllActive = transportFilter === "all" && statusFilter === "all" && trustFilter === "all"
  const chipEnabledActive =
    transportFilter === "all" && statusFilter === "enabled" && trustFilter === "all"
  const chipReviewActive =
    transportFilter === "all" &&
    statusFilter === "all" &&
    (trustFilter === "attention" || trustFilter === "needs-review" || trustFilter === "pending")

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="mcp-server-list-pane"
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          showCheckboxes &&
          onSetMultiSelectMode &&
          !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
        ) {
          onSetMultiSelectMode(false)
        }
      }}
    >
      {/* Row 1: Single slim search & utility toolbar */}
      <div className="flex shrink-0 items-center gap-1 border-b px-2 py-2">
        <div className="relative min-w-0 flex-1">
          <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && search) {
                event.preventDefault()
                setSearch("")
              }
            }}
            placeholder={tList("searchPlaceholder")}
            className={cn("h-8 pl-8 text-xs", search && "pr-7")}
            aria-label={tList("searchPlaceholder")}
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              aria-label={tList("clearSearch")}
              data-testid="mcp-rail-clear-search"
              className="absolute right-1.5 top-1/2 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <XIcon className="size-3" />
            </button>
          )}
        </div>
        <Button
          variant="outline"
          size="icon"
          className="relative size-8 shrink-0"
          onClick={() => setFilterSheetOpen(true)}
          aria-label={tView("filters")}
        >
          <FilterIcon className="size-3.5" />
          {activeFilterCount > 0 && (
            <Badge
              variant="secondary"
              className="absolute -right-1 -top-1 h-3.5 min-w-3.5 px-1 text-[9px]"
              data-testid="mcp-filter-count"
            >
              {activeFilterCount}
            </Badge>
          )}
        </Button>
        {(onTestEnabled || onCancelTest) && (
          <Button
            variant="outline"
            size="icon"
            className="size-8 shrink-0"
            disabled={!testingBatch && !canBatchTest}
            onClick={testingBatch ? onCancelTest : onTestEnabled}
            title={testingBatch ? tList("cancelConnectivityCheck") : tList("checkConnectivity")}
            aria-label={
              testingBatch ? tList("cancelConnectivityCheck") : tList("checkConnectivity")
            }
            data-testid="mcp-batch-test-btn"
          >
            {testingBatch ? (
              <Loader2Icon className="size-3.5 animate-spin" />
            ) : (
              <ActivityIcon className="size-3.5" />
            )}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="icon"
              className={cn(
                "size-8 shrink-0",
                (showCheckboxes || groupBy !== "none" || density === "compact") &&
                  "border-primary/40 bg-accent"
              )}
              aria-label={tView("viewOptions")}
              data-testid="mcp-rail-view-menu"
            >
              <SlidersHorizontalIcon className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            {onSetMultiSelectMode && (
              <>
                <DropdownMenuCheckboxItem
                  checked={showCheckboxes}
                  onCheckedChange={(checked) => onSetMultiSelectMode(Boolean(checked))}
                  data-testid="mcp-toggle-multi-select"
                >
                  <CheckSquareIcon className="size-3.5" />
                  {tView("multiSelect")}
                </DropdownMenuCheckboxItem>
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuLabel className="text-[10px] uppercase tracking-wider text-muted-foreground">
              {tView("groupBy")}
            </DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={groupBy}
              onValueChange={(value) => isMcpPanelGroupBy(value) && onSetGroupBy(value)}
            >
              <DropdownMenuRadioItem value="none">{tView("groupNone")}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="transport">
                {tView("groupTransport")}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="status">{tView("groupStatus")}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-[10px] uppercase tracking-wider text-muted-foreground">
              {tView("density")}
            </DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={density === "compact" ? "list" : "grid"}
              onValueChange={(value) =>
                value &&
                isMcpPanelView(value) &&
                onSetDensity(value === "list" ? "compact" : "comfortable")
              }
            >
              <DropdownMenuRadioItem value="grid">{tView("comfortable")}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="list">{tView("compact")}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Row 2: Three quick status filter chips */}
      {totalCount > 0 && (
        <div
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-b px-2 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          data-testid="mcp-quick-chips"
        >
          <button
            type="button"
            aria-pressed={chipAllActive}
            onClick={() => {
              setTransportFilter("all")
              setStatusFilter("all")
              setTrustFilter("all")
            }}
            data-testid="mcp-chip-all"
            className={cn(
              "inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] font-medium transition-colors",
              chipAllActive
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
            )}
          >
            {tList("chipAll", { count: totalCount })}
          </button>
          <button
            type="button"
            aria-pressed={chipEnabledActive}
            onClick={() => {
              setTransportFilter("all")
              setTrustFilter("all")
              setStatusFilter(chipEnabledActive ? "all" : "enabled")
            }}
            data-testid="mcp-chip-enabled"
            className={cn(
              "inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] font-medium transition-colors",
              chipEnabledActive
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
            )}
          >
            {tList("chipEnabled", { count: resolvedEnabledCount })}
          </button>
          <button
            type="button"
            aria-pressed={chipReviewActive}
            onClick={() => {
              setTransportFilter("all")
              setStatusFilter("all")
              setTrustFilter(chipReviewActive ? "all" : "attention")
            }}
            data-testid="mcp-chip-review"
            className={cn(
              "inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] font-medium transition-colors",
              chipReviewActive
                ? "border-primary bg-primary text-primary-foreground"
                : resolvedNeedsReviewCount > 0
                  ? "border-amber-500/40 text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
                  : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
            )}
          >
            {tList("chipNeedsReview", { count: resolvedNeedsReviewCount })}
          </button>
        </div>
      )}

      {/* On-demand Row 3: Multi-select summary bar */}
      {showCheckboxes && servers.length > 0 && (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b bg-muted/60 px-2.5 py-1.5 text-[11px]"
          data-testid="mcp-multi-select-bar"
        >
          <div className="flex items-center gap-2">
            <Checkbox
              checked={allVisibleSelected}
              onCheckedChange={onToggleSelectAll}
              aria-label={tList("selectAllAria")}
            />
            <Button
              type="button"
              variant="link"
              size="sm"
              onClick={onToggleSelectAll}
              className="h-auto p-0 text-[11px] text-muted-foreground"
            >
              {allVisibleSelected
                ? tList("clearSelection")
                : tList("selectAll", { count: servers.length })}
            </Button>
          </div>
          {onSetMultiSelectMode && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onSetMultiSelectMode(false)}
              className="h-5 px-1.5 text-[10px] text-muted-foreground"
            >
              {tList("exitMultiSelect")}
            </Button>
          )}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {totalCount === 0 ? (
          <div className="flex flex-col items-center gap-3 rounded-md border border-dashed p-6 text-center">
            <ServerIcon className="size-7 text-muted-foreground/40" />
            <p className="text-xs text-muted-foreground">{tList("empty")}</p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button size="sm" onClick={onCreate}>
                <PlusIcon className="size-3.5 sm:mr-1.5" />
                {t("addServer")}
              </Button>
              <Button size="sm" variant="outline" onClick={onBrowsePresets}>
                {tList("emptyBrowsePresets")}
              </Button>
            </div>
          </div>
        ) : servers.length === 0 ? (
          <p className="rounded-md border border-dashed p-5 text-center text-xs text-muted-foreground">
            {tList("noMatch")}{" "}
            {filtersActive && (
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 text-xs"
                onClick={resetFilters}
              >
                {tList("clearFilters")}
              </Button>
            )}
          </p>
        ) : (
          <McpServerList
            servers={servers}
            density={density}
            groupBy={groupBy}
            selection={selection}
            showCheckboxes={showCheckboxes}
            activeId={activeId}
            isFavorite={isFavorite}
            toolCounts={toolCounts}
            deniedToolCounts={deniedToolCounts}
            agentCounts={agentCounts}
            probeStates={probeStates}
            holds={holds}
            onOpen={onOpen}
            onToggleSelect={onToggleSelect}
            onToggleFavorite={onToggleFavorite}
            onToggle={onToggle}
            onEdit={onEdit}
            onClone={onClone}
            onExport={onExport}
            onDelete={onDelete}
          />
        )}
      </div>
    </div>
  )
}
