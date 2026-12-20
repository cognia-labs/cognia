"use client"

// Visualizes the dependency-resolver output for a single plugin.
//
// The resolver already computes a real graph — a Kahn topological sort in
// `installOrder`, plus pairwise conflicts that name every plugin demanding a
// dependency and with what constraint. This used to render all of that as four
// flat lists, which threw away the two facts only a graph can show: that B must
// be installed before C, and that a conflict is a *disagreement between two
// dependents* about the same dependency.
//
// Layout lives in `plugin-dependency-graph-model.ts` (pure, so it is asserted
// directly); this file is the canvas and the legend. The graph is
// non-interactive — the arrangement carries the meaning, so letting a user drag
// nodes around would only destroy information.
//
// Flat inside the Data tab: a verdict line, a divided list, and conflicts /
// warnings as left-ruled callouts. The canvas sits behind a disclosure because
// it is the costly part; the verdict and list need only the resolver result.

import { useEffect, useId, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { ChevronRightIcon, GitBranchIcon } from "lucide-react"
import { Background, BackgroundVariant, ReactFlow, type Edge, type Node } from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { Button } from "@/components/ui/button"
import { listPlugins } from "@/lib/db/plugins"
import {
  getDependencyResolver,
  type ResolutionResult,
} from "@/lib/plugin/package/dependency-resolver"
import { cn } from "@/lib/utils"
import { pluginServiceRegistry } from "@/lib/plugin/core/service-registry"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import type { PluginLibraryContract } from "@cognia/plugin-contract/types/plugin/plugin-library"
import {
  buildDependencyGraph,
  type DependencyGraphModel,
  type DependencyNodeKind,
} from "./plugin-dependency-graph-model"

const PRO_OPTIONS = { hideAttribution: true } as const

/** Dependency rows shown before "Show all"; the pane, not this list, scrolls. */
export const DEPENDENCY_ROW_LIMIT = 8

/** Border/text treatment per node kind. Colour is the only status channel. */
const NODE_CLASS: Readonly<Record<DependencyNodeKind, string>> = {
  root: "!border-primary !bg-primary/10 !font-medium",
  resolved: "!border-border",
  unsatisfied: "!border-amber-500",
  missing: "!border-destructive !bg-destructive/10",
  conflicted: "!border-destructive",
}

function toFlow(model: DependencyGraphModel): { nodes: Node[]; edges: Edge[] } {
  return {
    nodes: model.nodes.map((node) => ({
      id: node.id,
      position: node.position,
      data: { label: node.version ? `${node.label}\n${node.version}` : node.label },
      type: "default",
      draggable: false,
      connectable: false,
      selectable: false,
      className: cn("!text-xs !font-mono !whitespace-pre-line", NODE_CLASS[node.kind]),
    })),
    edges: model.edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      label: edge.label,
      selectable: false,
      className: edge.conflicted ? "!stroke-destructive" : undefined,
      labelStyle: { fontSize: 10 },
    })),
  }
}

interface ResolverClient {
  setInstalledPlugins: (plugins: PluginManifest[]) => void
  resolve: (pluginId: string, targetVersion?: string) => Promise<ResolutionResult>
}

let cachedClient: ResolverClient | null = null

function getClient(): ResolverClient {
  if (cachedClient) return cachedClient
  cachedClient = getDependencyResolver()
  return cachedClient
}

export function __resetPluginDependencyResolverForTests(client: ResolverClient | null) {
  cachedClient = client
}

interface Props {
  manifest: {
    id: string
    dependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
    providesServices?: Record<string, string>
    requiresServices?: Record<string, string>
    optionalServices?: Record<string, string>
    library?: PluginLibraryContract
  }
}

interface ReverseDependentRow {
  pluginId: string
  relation: "required" | "optional" | "service"
  detail: string
}

export function PluginDependencyGraph({ manifest }: Props) {
  const t = useTranslations("plugins.dependencyGraph")
  const [result, setResult] = useState<ResolutionResult | null>(null)
  const [installedMap, setInstalledMap] = useState<Map<string, PluginManifest>>(() => new Map())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [graphOpen, setGraphOpen] = useState(false)
  const [showAllRows, setShowAllRows] = useState(false)
  const canvasId = useId()

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true)

    setError(null)
    let cancelled = false
    void (async () => {
      try {
        const installed = await listPlugins()
        const manifests = installed
          .filter((row) => row.manifest)
          .map((row) => row.manifest as unknown as PluginManifest)
        const client = getClient()
        client.setInstalledPlugins(manifests)
        const r = await client.resolve(manifest.id)
        if (!cancelled) {
          setInstalledMap(new Map(manifests.map((m) => [m.id, m])))
          setResult(r)
          setLoading(false)
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err))
          setLoading(false)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [manifest.id])

  const model = useMemo(
    () => (result ? buildDependencyGraph(manifest.id, result) : null),
    [manifest.id, result]
  )
  const flow = useMemo(() => (model ? toFlow(model) : null), [model])

  const dependencyCount = result ? result.resolved.length + result.missing.length : 0
  const optionalDeps = useMemo(
    () => Object.entries(manifest.optionalDependencies ?? {}),
    [manifest.optionalDependencies]
  )
  const providedServices = useMemo(
    () => Object.entries(manifest.providesServices ?? {}),
    [manifest.providesServices]
  )
  const requiredServices = useMemo(
    () => Object.entries(manifest.requiresServices ?? {}),
    [manifest.requiresServices]
  )
  const optionalServices = useMemo(
    () => Object.entries(manifest.optionalServices ?? {}),
    [manifest.optionalServices]
  )
  const libraryRpcEntries = useMemo(
    () => Object.entries(manifest.library?.rpc ?? {}),
    [manifest.library]
  )
  const libraryModuleEntries = useMemo(
    () => Object.entries(manifest.library?.modules ?? {}),
    [manifest.library]
  )
  const reverseDependents = useMemo<ReverseDependentRow[]>(() => {
    const rows: ReverseDependentRow[] = []
    const myServices = new Set(Object.keys(manifest.providesServices ?? {}))
    for (const [id, other] of installedMap) {
      if (id === manifest.id) continue
      if (
        other.dependencies &&
        Object.prototype.hasOwnProperty.call(other.dependencies, manifest.id)
      ) {
        rows.push({ pluginId: id, relation: "required", detail: other.dependencies[manifest.id]! })
      } else if (
        other.optionalDependencies &&
        Object.prototype.hasOwnProperty.call(other.optionalDependencies, manifest.id)
      ) {
        rows.push({
          pluginId: id,
          relation: "optional",
          detail: other.optionalDependencies[manifest.id]!,
        })
      }
      if (myServices.size > 0) {
        for (const [svcId, range] of Object.entries({
          ...(other.optionalServices ?? {}),
          ...(other.requiresServices ?? {}),
        })) {
          if (myServices.has(svcId)) {
            rows.push({ pluginId: id, relation: "service", detail: `${svcId} ${range}` })
          }
        }
      }
    }
    return rows.sort((a, b) => a.pluginId.localeCompare(b.pluginId))
  }, [installedMap, manifest.id, manifest.providesServices])
  const hasExtendedMetadata =
    optionalDeps.length > 0 ||
    providedServices.length > 0 ||
    requiredServices.length > 0 ||
    optionalServices.length > 0 ||
    libraryRpcEntries.length > 0 ||
    libraryModuleEntries.length > 0 ||
    reverseDependents.length > 0
  const resolvedRows = result?.resolved ?? []
  const missingRows = result?.missing ?? []
  const rowCount = resolvedRows.length + missingRows.length
  // Missing dependencies are the actionable rows, so the cap keeps them first.
  const visibleMissing = showAllRows ? missingRows : missingRows.slice(0, DEPENDENCY_ROW_LIMIT)
  const visibleResolved = showAllRows
    ? resolvedRows
    : resolvedRows.slice(0, Math.max(0, DEPENDENCY_ROW_LIMIT - visibleMissing.length))
  const hasGraph = Boolean(model && flow && model.nodes.length > 1)

  return (
    <div className="@container space-y-2" data-testid="plugin-dependency-graph">
      {loading && <p className="text-xs text-muted-foreground">{t("loading")}</p>}

      {error && (
        <p
          className="border-l-2 border-destructive pl-2 text-xs text-destructive break-words"
          role="alert"
        >
          {error}
        </p>
      )}

      {!loading && result && (
        <>
          {/* The verdict, readable without opening the canvas. */}
          {dependencyCount === 0 && result.conflicts.length === 0 && !hasExtendedMetadata ? (
            <p
              className="flex items-center gap-2 text-xs text-muted-foreground"
              data-testid="plugin-dependency-none"
            >
              <GitBranchIcon className="size-3.5 shrink-0" aria-hidden="true" />
              {t("noDependencies")}
            </p>
          ) : (
            <p
              className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs"
              data-testid="plugin-dependency-summary"
            >
              {result.success ? (
                <span className="text-muted-foreground">{t("allResolved")}</span>
              ) : (
                <span className="font-medium text-destructive">{t("unresolved")}</span>
              )}
              {result.missing.length > 0 && (
                <span className="text-destructive">
                  {t("missingCount", { count: result.missing.length })}
                </span>
              )}
              {result.conflicts.length > 0 && (
                <span className="text-destructive">
                  {t("conflictsTitle", { count: result.conflicts.length })}
                </span>
              )}
              {result.warnings.length > 0 && (
                <span className="text-amber-700 dark:text-amber-400">
                  {t("warningsTitle", { count: result.warnings.length })}
                </span>
              )}
            </p>
          )}

          {/* The resolver's own per-dependency verdict (installed vs
              marketplace vs missing), which a node label has no room for. */}
          {rowCount > 0 && (
            <ul className="divide-y text-xs" aria-label={t("title")}>
              {visibleMissing.map((dep) => (
                <li key={dep} className="flex flex-wrap items-center gap-x-2 py-1 text-destructive">
                  <code className="font-mono break-all">{dep}</code>
                  <span className="ml-auto">{t("missing")}</span>
                </li>
              ))}
              {visibleResolved.map((dep) => (
                <li key={dep.id} className="flex flex-wrap items-center gap-x-2 py-1">
                  <code className="font-mono break-all">{dep.id}</code>
                  <span className="text-muted-foreground">
                    {t("atVersion", { version: dep.version })}
                  </span>
                  <span
                    className={cn(
                      "ml-auto",
                      dep.satisfies ? "text-muted-foreground" : "text-destructive"
                    )}
                  >
                    {t(`source.${dep.source}`)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {rowCount > DEPENDENCY_ROW_LIMIT && (
            <Button
              variant="ghost"
              size="sm"
              className="-ml-2 h-7 text-xs text-muted-foreground pointer-coarse:h-10"
              onClick={() => setShowAllRows((v) => !v)}
              aria-expanded={showAllRows}
            >
              {showAllRows ? t("showLess") : t("showAll", { count: rowCount })}
            </Button>
          )}

          {result.conflicts.length > 0 && (
            <div className="space-y-0.5 border-l-2 border-destructive pl-2" role="group">
              <p className="text-xs font-medium text-destructive">
                {t("conflictsTitle", { count: result.conflicts.length })}
              </p>
              <ul className="space-y-0.5 text-xs text-destructive">
                {result.conflicts.map((c) => (
                  <li key={c.dependencyId} className="font-mono break-words">
                    {t("conflictLine", { dependencyId: c.dependencyId, reason: c.reason })}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {result.warnings.length > 0 && (
            <div className="space-y-0.5 border-l-2 border-amber-500 pl-2" role="group">
              <p className="text-xs font-medium">
                {t("warningsTitle", { count: result.warnings.length })}
              </p>
              <ul className="space-y-0.5 text-xs text-muted-foreground">
                {result.warnings.map((w, idx) => (
                  <li key={idx} className="break-words">
                    {w}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* The canvas is the expensive part (a React Flow instance), so it
              mounts only on request; everything above reads without it. */}
          {hasGraph && model && flow && (
            <>
              <Button
                variant="ghost"
                size="sm"
                className="-ml-2 h-7 text-xs pointer-coarse:h-10"
                onClick={() => setGraphOpen((v) => !v)}
                aria-expanded={graphOpen}
                aria-controls={canvasId}
                data-testid="plugin-dependency-graph-toggle"
              >
                <ChevronRightIcon
                  className={cn("size-3.5 transition-transform", graphOpen && "rotate-90")}
                  aria-hidden="true"
                />
                {graphOpen ? t("hideGraph") : t("showGraph")}
              </Button>
              {graphOpen && (
                <div
                  id={canvasId}
                  className="overflow-hidden rounded-md bg-muted/30"
                  style={{ height: Math.min(model.height, 420) }}
                  role="img"
                  aria-label={t("graphLabel")}
                  data-testid="plugin-dependency-canvas"
                >
                  <ReactFlow
                    nodes={flow.nodes}
                    edges={flow.edges}
                    proOptions={PRO_OPTIONS}
                    fitView
                    nodesDraggable={false}
                    nodesConnectable={false}
                    elementsSelectable={false}
                    panOnDrag
                    zoomOnScroll={false}
                    zoomOnDoubleClick={false}
                    minZoom={0.4}
                    maxZoom={1.2}
                  >
                    <Background variant={BackgroundVariant.Dots} gap={16} size={1} />
                  </ReactFlow>
                </div>
              )}
            </>
          )}

          {optionalDeps.length > 0 && (
            <div className="space-y-1 pt-1" data-testid="plugin-dependency-optional">
              <p className="text-xs font-medium text-muted-foreground">{t("optionalTitle")}</p>
              <ul className="divide-y text-xs">
                {optionalDeps.map(([depId, range]) => {
                  const found = installedMap.get(depId)
                  return (
                    <li key={depId} className="flex flex-wrap items-center gap-x-2 py-1">
                      <code className="font-mono break-all">{depId}</code>
                      <span className="text-muted-foreground">{range}</span>
                      <span className="ml-auto text-muted-foreground">
                        {found ? t("source.installed") : t("optionalBadge")}
                      </span>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          {(providedServices.length > 0 ||
            requiredServices.length > 0 ||
            optionalServices.length > 0) && (
            <div className="space-y-2 pt-1" data-testid="plugin-dependency-services">
              {providedServices.length > 0 && (
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t("providesServicesTitle")}
                  </p>
                  <ul className="divide-y text-xs">
                    {providedServices.map(([svcId, version]) => (
                      <li key={svcId} className="flex flex-wrap items-center gap-x-2 py-1">
                        <code className="font-mono break-all">{svcId}</code>
                        <span className="ml-auto text-muted-foreground">
                          {t("atVersion", { version })}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {requiredServices.length > 0 && (
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t("requiresServicesTitle")}
                  </p>
                  <ul className="divide-y text-xs">
                    {requiredServices.map(([svcId, range]) => {
                      const available = pluginServiceRegistry.isAvailable(svcId)
                      return (
                        <li key={svcId} className="flex flex-wrap items-center gap-x-2 py-1">
                          <code className="font-mono break-all">{svcId}</code>
                          <span className="text-muted-foreground">{range}</span>
                          <span
                            className={cn(
                              "ml-auto",
                              available
                                ? "text-muted-foreground"
                                : "text-amber-700 dark:text-amber-400"
                            )}
                          >
                            {available ? t("serviceAvailable") : t("serviceUnavailable")}
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}
              {optionalServices.length > 0 && (
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t("optionalServicesTitle")}
                  </p>
                  <ul className="divide-y text-xs">
                    {optionalServices.map(([svcId, range]) => {
                      const available = pluginServiceRegistry.isAvailable(svcId)
                      return (
                        <li key={svcId} className="flex flex-wrap items-center gap-x-2 py-1">
                          <code className="font-mono break-all">{svcId}</code>
                          <span className="text-muted-foreground">{range}</span>
                          <span className="ml-auto text-muted-foreground">
                            {available ? t("serviceAvailable") : t("optionalBadge")}
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}

          {(libraryRpcEntries.length > 0 || libraryModuleEntries.length > 0) && (
            <div className="space-y-1 pt-1" data-testid="plugin-dependency-library">
              <p className="text-xs font-medium text-muted-foreground">
                {t("libraryExportsTitle")}
              </p>
              <ul className="divide-y text-xs">
                {libraryRpcEntries.map(([name, decl]) => (
                  <li key={`rpc:${name}`} className="flex flex-wrap items-center gap-x-2 py-1">
                    <code className="font-mono break-all">{name}</code>
                    <span className="text-muted-foreground">{decl.risk}</span>
                    <span className="ml-auto text-muted-foreground">{t("libraryRpcKind")}</span>
                  </li>
                ))}
                {libraryModuleEntries.map(([name, decl]) => (
                  <li key={`mod:${name}`} className="flex flex-wrap items-center gap-x-2 py-1">
                    <code className="font-mono break-all">{name}</code>
                    {decl.scope === "shared" && (
                      <span className="text-muted-foreground">{t("librarySharedScope")}</span>
                    )}
                    <span className="ml-auto text-muted-foreground">{t("libraryModuleKind")}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {reverseDependents.length > 0 && (
            <div className="space-y-1 pt-1" data-testid="plugin-dependency-reverse">
              <p className="text-xs font-medium text-muted-foreground">
                {t("reverseDependentsTitle")}
              </p>
              <ul className="divide-y text-xs">
                {reverseDependents.map((row) => (
                  <li
                    key={`${row.pluginId}:${row.relation}:${row.detail}`}
                    className="flex flex-wrap items-center gap-x-2 py-1"
                  >
                    <code className="font-mono break-all">{row.pluginId}</code>
                    <span className="text-muted-foreground">{row.detail}</span>
                    <span className="ml-auto text-muted-foreground">
                      {row.relation === "required"
                        ? t("reverseRequiredTag")
                        : row.relation === "optional"
                          ? t("reverseOptionalTag")
                          : t("reverseServiceTag")}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  )
}
