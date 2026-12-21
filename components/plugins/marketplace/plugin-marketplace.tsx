"use client"

// Full marketplace surface.
//
// Browsing separates two orthogonal axes that compose as AND: `discoverOrigin`
// picks which registry or catalog answers, and `discoverCuration` filters by
// ranking (so e.g. featured extensions on Open VSX can be combined without
// discarding the ranking when switching registries). Both live in the plugins
// store because their controls render in `PluginDiscoverHeader`.
//
// Install goes through the unified hook so storefront cards and the detail
// CTA share state. Uninstall routes through the same confirmed host path as
// the Library (`setDeleteTarget` → `PluginDeleteDialogHost` →
// `uninstallPluginForHost`).

import { createCogsetFromPlugins } from "@/lib/plugin/cogset/actions"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { useEffect, useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item"
import { useCogpackImport } from "../cogpacks/use-cogpack-import"
import { listPlugins } from "@/lib/db/plugins"
import { usePluginMarketplace, useBuiltinPluginEntries } from "@/hooks/plugins"
import type {
  MarketplaceClient,
  PluginMarketplaceEntry,
} from "@/hooks/plugins/use-plugin-marketplace"
import { loadPluginMarketplaceClient } from "@/hooks/plugins/use-plugin-marketplace"
import { usePluginPreInstall } from "@/hooks/plugins/use-plugin-pre-install"
import { GitBranchIcon } from "lucide-react"
import {
  useGithubMarketplaceSources,
  type UseGithubMarketplaceSources,
} from "@/hooks/plugins/use-github-marketplace-sources"
import { runPresetInstall } from "@/lib/plugin/marketplace/preset-install"
import type {
  CatalogCogpack,
  GithubMarketplaceEntry,
  MarketplacePreset,
} from "@/lib/plugin/package/github-marketplace"
import { canUseTauriInvoke } from "@/lib/native/utils"
import { PluginMarketplaceCard } from "./plugin-marketplace-card"
import { PluginMarketplacePresetCard } from "./plugin-marketplace-preset-card"
import { PluginMarketplaceDetail } from "./plugin-marketplace-detail"
import { PluginMarketplaceSourcesDialog } from "./plugin-marketplace-sources-dialog"
import { PluginInstallFromGithubDialog } from "../dialogs/plugin-install-from-github-dialog"
import { PluginDiscovery } from "../plugin-discovery"
import { PluginPreInstallDialog } from "../dialogs/plugin-pre-install-dialog"
import { PluginMarketplaceModeBanner } from "./plugin-marketplace-mode-banner"
import { PluginComparisonSheet, PluginComparisonTrigger } from "../dialogs/plugin-comparison-sheet"
import { PluginMarketplaceSkeleton } from "./plugin-marketplace-skeleton"
import { PluginEmptyState } from "../_shared/plugin-empty-state"
import { PluginErrorCard } from "../_shared/plugin-error-card"
import { useOpenVsxMarketplace } from "@/hooks/plugins/use-openvsx-marketplace"
import { pluginDetailHref } from "@/hooks/plugins/plugin-links"
import { pluginUninstallBlockReason } from "@/hooks/plugins/use-plugin-uninstall"
import { isVscodeHostAvailable } from "@/lib/plugin/core/vscode-loader"
import { effectiveDiscoverOrigin, usePluginsStore } from "@/stores/plugins"

const PAGE_SIZE = 12

/**
 * Per installed VS Code extension, a string list the adapter persisted on its
 * `vscodeExtension` block (`unsupportedApis`, `unsupportedActivationEvents`).
 */
function installedVscodeLists(
  rows: ReadonlyArray<{ id: string; manifest?: unknown }> | undefined,
  field: "unsupportedApis" | "unsupportedActivationEvents"
): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const row of rows ?? []) {
    const block = (row.manifest as { vscodeExtension?: Record<string, unknown> } | undefined)
      ?.vscodeExtension
    const values = block?.[field]
    if (Array.isArray(values) && values.length > 0) {
      map.set(
        row.id,
        values.filter((value): value is string => typeof value === "string")
      )
    }
  }
  return map
}

/** Installed VS Code extensions whose Open VSX signature was verified at install. */
function installedOpenVsxSigned(
  rows: ReadonlyArray<{ id: string; manifest?: unknown }> | undefined
): Set<string> {
  const ids = new Set<string>()
  for (const row of rows ?? []) {
    const block = (row.manifest as { vscodeExtension?: { signedBy?: unknown } } | undefined)
      ?.vscodeExtension
    if (block?.signedBy === "openvsx") ids.add(row.id)
  }
  return ids
}

function CatalogCogpacks({
  cogpacks,
  rejectedCogpacks,
  busy,
}: Pick<UseGithubMarketplaceSources, "cogpacks" | "rejectedCogpacks"> & { busy: boolean }) {
  const t = useTranslations("plugins.marketplace")
  const { review, element } = useCogpackImport()
  const [checking, setChecking] = useState<string | null>(null)
  const mirrored = isMirroredPluginClient()

  async function open(pack: CatalogCogpack) {
    if (checking || busy || isMirroredPluginClient()) return
    setChecking(pack.id)
    try {
      const { fetchVerifiedCatalogCogpack } = await import("@/lib/plugin/cogpack/catalog-cogpack")
      const file = await fetchVerifiedCatalogCogpack(pack)
      if (!isMirroredPluginClient()) review(file)
    } catch {
      toast.error(t("cogpacks.verifyFailed", { name: pack.name }))
    } finally {
      setChecking(null)
    }
  }

  return (
    <section className="space-y-2" aria-label={t("cogpacks.title")}>
      <h3 className="text-sm font-medium">{t("cogpacks.title")}</h3>
      {rejectedCogpacks.map(({ repoRef, rejected }) => (
        <p key={repoRef} role="status" className="text-sm text-muted-foreground">
          {t("cogpacks.rejected", { source: repoRef, count: rejected.length })}
        </p>
      ))}
      {cogpacks.map((pack) => (
        <Item key={pack.id} variant="outline">
          <ItemContent className="min-w-0">
            <ItemTitle>{pack.name}</ItemTitle>
            <ItemDescription>
              {[pack.catalogId, pack.version, pack.description].filter(Boolean).join(" · ")}
            </ItemDescription>
          </ItemContent>
          {!mirrored && (
            <Button
              size="sm"
              variant="outline"
              disabled={checking !== null || busy}
              onClick={() => void open(pack)}
            >
              {checking === pack.id
                ? t("cogpacks.verifying")
                : t("cogpacks.review", { name: pack.name })}
            </Button>
          )}
        </Item>
      ))}
      {element}
    </section>
  )
}

export function PluginMarketplace() {
  const t = useTranslations("plugins.marketplace")
  const tv = useTranslations("plugins.openVsx")
  const tLifecycle = useTranslations("plugins.lifecycleFeedback")
  const setDeleteTarget = usePluginsStore((s) => s.setDeleteTarget)
  const router = useRouter()
  // Every successful install points at what was just installed, so the user
  // can go straight to its details (and enable / configure it) from the toast.
  const viewInstalled = (pluginId: string) => ({
    label: tLifecycle("viewDetails"),
    onClick: () => router.push(pluginDetailHref(pluginId)),
  })
  const market = usePluginMarketplace()
  const builtinEntries = useBuiltinPluginEntries()
  const curation = usePluginsStore((s) => s.discoverCuration)
  // A remembered Open VSX choice shows everything where extensions cannot run.
  const origin = effectiveDiscoverOrigin(
    usePluginsStore((s) => s.discoverOrigin),
    isVscodeHostAvailable()
  )
  // Open VSX is a third-party registry: nothing is fetched until the user
  // actually selects it as the origin. `enabled` is the whole gate.
  const openVsx = useOpenVsxMarketplace({ enabled: origin === "vscode", pageSize: PAGE_SIZE })
  const [visibleCount, setVisibleCount] = useState<number>(PAGE_SIZE)
  const [selectedEntry, setSelectedEntry] = useState<PluginMarketplaceEntry | null>(null)
  const sources = useGithubMarketplaceSources()
  const [sourcesDialogOpen, setSourcesDialogOpen] = useState(false)
  const [githubInstallRef, setGithubInstallRef] = useState<string | null>(null)
  /**
   * Preset bundles the fetched catalogs declare. `?? []` keeps the field
   * optional for older hook consumers (test doubles included).
   */
  const presets = sources.presets ?? []
  /** Which preset is mid-run plus how far it got — `null` when idle. */
  const [presetRun, setPresetRun] = useState<{
    id: string
    completed: number
    total: number
  } | null>(null)

  /**
   * The search box moved to the page header, so `filters.query` in the plugins
   * store is now the single source and this pane pushes it down to whichever
   * registry hook is answering. Both hooks are updated, not just the active
   * one, so switching origin keeps the term the user typed. Written with the
   * documented prev-value compare rather than an effect, same as the paging
   * reset above.
   */
  const storeQuery = usePluginsStore((s) => s.filters.query)
  const setQuery = usePluginsStore((s) => s.setQuery)
  const [seenQuery, setSeenQuery] = useState(storeQuery)
  if (storeQuery !== seenQuery) {
    setSeenQuery(storeQuery)
    market.setQuery(storeQuery)
    openVsx.setQuery(storeQuery)
  }

  // Reset the visible window whenever either axis or the query changes so we
  // don't stay zoomed into page 5 of "popular" after the user switches.
  // React 19: the documented prev-value compare pattern keeps the reset
  // out of `useEffect` (rule `react-hooks/set-state-in-effect`).
  const viewKey = `${origin}|${curation}|${storeQuery}`
  const [trackedView, setTrackedView] = useState(viewKey)
  if (trackedView !== viewKey) {
    setTrackedView(viewKey)
    setVisibleCount(PAGE_SIZE)
  }

  const installedRows = useLiveQuery(() => listPlugins(), [])
  const installedIds = useMemo(
    () => new Set((installedRows ?? []).map((r) => r.id)),
    [installedRows]
  )

  /**
   * Ask for the uninstall confirmation, exactly like the Library row does. A
   * host that cannot uninstall (mirrored client, built-in) says why instead of
   * opening a dialog whose confirm could only fail.
   */
  const requestUninstall = (id: string, fallbackName: string) => {
    const row = installedRows?.find((r) => r.id === id)
    const blocked = pluginUninstallBlockReason(row ?? null)
    if (blocked) {
      toast.message(tLifecycle(`uninstallBlocked.${blocked}`))
      return
    }
    setDeleteTarget({ pluginId: id, name: row?.name ?? fallbackName })
  }

  /**
   * Unsupported-API warnings for already-installed VS Code extensions, read
   * back from the manifest the adapter persisted. This is what keeps the
   * "uses APIs cognia doesn't implement" warning on the card after install —
   * a warning that only existed in the install dialog would vanish exactly
   * when the extension starts misbehaving.
   */
  const unsupportedApisById = useMemo(
    () => installedVscodeLists(installedRows, "unsupportedApis"),
    [installedRows]
  )
  /** Likewise, the activation events the extension declares that Cognia never fires. */
  const unsupportedActivationById = useMemo(
    () => installedVscodeLists(installedRows, "unsupportedActivationEvents"),
    [installedRows]
  )
  const openVsxSignedIds = useMemo(() => installedOpenVsxSigned(installedRows), [installedRows])

  // Lazy-loaded client wraps the marketplace singleton; passed to the
  // pre-install hook so the orchestrator can pull manifests + call
  // installPlugin directly without going back through `market.install`
  // (which would skip the chain).
  const [client, setClient] = useState<MarketplaceClient | null>(null)
  useEffect(() => {
    void loadPluginMarketplaceClient().then(setClient)
  }, [])

  /**
   * The Open VSX install client, loaded only once the section is opened — it
   * drags in JSZip and `@babel/parser` (the `.vsix` parser and the permission
   * inference walk), which has no business loading for a user who never browses
   * VS Code extensions.
   */
  const [vscodeClient, setVscodeClient] = useState<MarketplaceClient | null>(null)
  useEffect(() => {
    if (origin !== "vscode" || vscodeClient) return
    void import("@/lib/plugin/vscode-shim/openvsx-install-flow").then((mod) =>
      setVscodeClient(mod.createOpenVsxInstallClient() as unknown as MarketplaceClient)
    )
  }, [origin, vscodeClient])

  const preInstall = usePluginPreInstall(client)
  // A second instance rather than a shared one: the two consent chains are
  // driven by different clients, and only one can have a live target at a time
  // (a dialog is modal), so the dialogs below never both open.
  const vscodePreInstall = usePluginPreInstall(vscodeClient)
  const [installingEntryId, setInstallingEntryId] = useState<string | null>(null)

  const runInstall = (entry: PluginMarketplaceEntry, version?: string) => {
    // The client loads lazily; if the user clicks before it resolves, show a
    // toast so they know the click registered and can retry once ready.
    if (!client) {
      toast.message(t("installerLoading"))
      return
    }
    setInstallingEntryId(entry.id)
    void preInstall
      .install(entry.id, version, entry.name)
      .then((result) => {
        if (result.status === "installed") {
          toast.success(t("installSucceeded", { name: entry.name }), {
            action: viewInstalled(entry.id),
          })
          void market.refresh()
        } else if (result.status === "cancelled") {
          toast.message(t(`installCancelled.${result.stage}` as never))
        } else if (result.status === "failed") {
          toast.error(t("installFailed", { message: result.message }))
        }
      })
      .finally(() => setInstallingEntryId((current) => (current === entry.id ? null : current)))
  }

  /**
   * A preset install is N sequential `preInstall.install` calls — each member
   * still gets the full conflict/permission/config consent chain through the
   * ONE dialog already mounted below, just back to back. GitHub installs are
   * desktop-only (the disk write is a Rust command), same gate as the
   * single-plugin GitHub dialog.
   */
  const runPreset = (preset: MarketplacePreset) => {
    if (presetRun) return
    if (!client) {
      toast.message(t("installerLoading"))
      return
    }
    if (!canUseTauriInvoke()) {
      toast.error(t("presets.desktopOnly"))
      return
    }
    setPresetRun({ id: preset.id, completed: 0, total: preset.members.length })
    void runPresetInstall({
      members: preset.members,
      isInstalled: (manifestId) => installedIds.has(manifestId),
      install: (pluginId, version, pluginName, githubClient) =>
        preInstall.install(pluginId, version, pluginName, githubClient),
      onProgress: (completed, total) => setPresetRun({ id: preset.id, completed, total }),
    })
      .then((result) => {
        const { installed, failed, cancelled } = result
        const total = preset.members.length
        if (cancelled.length > 0) {
          toast.message(t("presets.resultCancelled", { installed: installed.length, total }))
        } else if (installed.length === 0 && failed.length === 0) {
          toast.message(t("presets.resultAllSkipped"))
        } else if (installed.length === 0) {
          toast.error(t("presets.resultFailed", { message: failed[0].message }))
        } else if (failed.length > 0) {
          toast.warning(
            t("presets.resultPartial", {
              installed: installed.length,
              failed: failed.length,
              total,
              message: failed[0].message,
            })
          )
        } else {
          toast.success(t("presets.resultInstalled", { installed: installed.length, total }))
        }
        // The preset's plugins, installed now or already there, can become a
        // cogset (ADR-0209). Offered, not done: a preset is a starting point.
        const resolved = [...installed, ...result.skipped]
        if (resolved.length > 0 && !isMirroredPluginClient()) {
          toast.message(preset.name, {
            action: {
              label: t("presets.saveAsCogset"),
              onClick: () =>
                void createCogsetFromPlugins({
                  name: preset.name,
                  description: preset.description,
                  pluginIds: resolved,
                  source: { kind: "preset", presetId: preset.id, presetName: preset.name },
                })
                  .then(() => toast.success(t("presets.savedAsCogset", { name: preset.name })))
                  .catch((error: unknown) =>
                    toast.error(t("presets.saveAsCogsetFailed"), {
                      description: error instanceof Error ? error.message : String(error),
                    })
                  ),
            },
          })
        }
      })
      .finally(() => setPresetRun(null))
  }

  const allResults =
    market.state.kind === "ready" && Array.isArray(market.state.results) ? market.state.results : []
  /** Every entry the cognia registry answered with: search results and its lists. */
  const registryListEntries = [
    ...allResults,
    ...market.featured,
    ...market.popular,
    ...market.recent,
  ]

  /**
   * The curation axis: which of the cognia registry's lists to read.
   *
   * `curationAnswerableBy` keeps the control from offering a ranking a
   * non-registry origin cannot answer, so this only ever chooses among lists
   * the registry itself publishes.
   */
  const registryEntries =
    curation === "featured"
      ? market.featured
      : curation === "popular"
        ? market.popular
        : curation === "recent"
          ? market.recent
          : allResults

  /** The origin axis: which registry or catalog answers at all. */
  const sectionEntries = (() => {
    switch (origin) {
      case "builtin":
        return builtinEntries
      case "workspace":
        // Plugins from GitHub marketplace catalogs the user/org added.
        return sources.entries
      case "registry":
        // The remote (shared) Cognia plugin registry on its own.
        return registryEntries
      case "vscode":
        // VS Code extensions from Open VSX, a different registry entirely.
        // Deliberately not merged into "all": these aren't cognia plugins, and
        // the origin is also the paging boundary (server-side, not client).
        return openVsx.entries
      default:
        // "All sources" merges the GitHub marketplace-repo entries in, but
        // only while no ranking is chosen. A git catalog publishes no
        // featured / popular / recent list, so including its entries under a
        // ranking would claim a standing they were never given.
        return curation === "all" ? [...allResults, ...sources.entries] : registryEntries
    }
  })()

  const isVscodeSection = origin === "vscode"
  // Open VSX pages on the server, so the grid renders everything fetched so far
  // and "Load more" asks for the next window. The other sections page on the
  // client over a fully-materialised list. One grid, two paging models.
  const visibleEntries = isVscodeSection ? sectionEntries : sectionEntries.slice(0, visibleCount)
  const canLoadMore = isVscodeSection ? openVsx.hasMore : visibleCount < sectionEntries.length

  /**
   * Loading/error state for the active registry, scoped strictly to the
   * content region so the header origin picker stays interactive and users
   * can switch away from a failing registry (e.g. to Open VSX).
   */
  const status:
    | { kind: "loading" }
    | { kind: "error"; message: string; retry: () => void }
    | { kind: "ready" } = isVscodeSection
    ? openVsx.state.kind === "error"
      ? {
          kind: "error",
          message: tv("vscodeError", { message: openVsx.state.error }),
          retry: () => openVsx.refresh(),
        }
      : openVsx.state.kind === "loading" && sectionEntries.length === 0
        ? { kind: "loading" }
        : { kind: "ready" }
    : // Built-in reads the local plugin rows and Workspace the user's GitHub
      // catalogs; neither asks the shared registry, so its failure must not
      // blank them. The degraded banner above says the registry is down.
      origin === "builtin"
      ? { kind: "ready" }
      : origin === "workspace"
        ? sources.loading && sectionEntries.length === 0
          ? { kind: "loading" }
          : { kind: "ready" }
        : market.state.kind === "loading"
          ? { kind: "loading" }
          : market.state.kind === "error"
            ? {
                kind: "error",
                message: t("error", { message: market.state.error }),
                retry: () => void market.refresh(),
              }
            : { kind: "ready" }

  // Discovery is shown as a hero strip whenever the user is in the default
  // "all" view with no active query — nudges first-time users toward
  // featured plugins without competing with their search results.
  const showDiscovery = origin === "all" && curation === "all" && storeQuery.trim() === ""

  /**
   * Preset bundles surface wherever the git-source entries do: the workspace
   * section outright, and the merged "all" view while no ranking filter is
   * applied (the same gate that merges `sources.entries` in). Computed once —
   * the empty-state branch below must agree or a registry-empty view with
   * workspace presets would render a blank pane.
   */
  const showCatalog = origin === "workspace" || (origin === "all" && curation === "all")
  const showPresets = showCatalog && presets.length > 0
  const query = storeQuery.trim().toLowerCase()
  const cogpacks = (sources.cogpacks ?? []).filter(
    (pack) =>
      !query ||
      [pack.name, pack.description, pack.catalogId].some((value) =>
        value?.toLowerCase().includes(query)
      )
  )
  const rejectedCogpacks = query ? [] : (sources.rejectedCogpacks ?? [])
  const showCogpacks = showCatalog && (cogpacks.length > 0 || rejectedCogpacks.length > 0)

  return (
    <div className="@container/plugin-discover flex w-full min-w-0 max-w-full flex-col gap-4 overflow-x-clip">
      {/* While the content region shows the registry's error card, the
          banner would only repeat it one card higher. It earns its place on
          the origins that still answer (Built-in, GitHub sources), where it is
          the one thing saying the shared registry is down. */}
      {status.kind !== "error" && <PluginMarketplaceModeBanner />}
      {showDiscovery && (
        <PluginDiscovery
          market={market}
          installedIds={installedIds}
          onInstall={installRegistryEntryById}
          onUninstall={requestUninstall}
        />
      )}
      {/* Search, ranking and source now live in the page header's controls
          tier (`PluginDiscoverHeader`), the same tier every other section
          uses. What is left here are the two actions that open something. */}
      <div className="flex min-w-0 items-center justify-end gap-1.5">
        <Button
          variant="outline"
          size="sm"
          onClick={() => setSourcesDialogOpen(true)}
          aria-label={t("manageSources")}
          data-testid="plugin-marketplace-manage-sources"
        >
          <GitBranchIcon className="size-3.5" />
          <span className="hidden @lg/plugin-discover:inline">{t("manageSources")}</span>
        </Button>
        <PluginComparisonTrigger />
      </div>

      {isVscodeSection && (
        <p className="text-xs text-muted-foreground">{tv("vscodeSectionHint")}</p>
      )}

      {status.kind === "loading" ? (
        <div className="flex flex-col gap-3">
          {!isVscodeSection && <p className="text-sm text-muted-foreground">{t("loading")}</p>}
          <PluginMarketplaceSkeleton />
        </div>
      ) : status.kind === "error" ? (
        <PluginErrorCard message={status.message} onRetry={status.retry} />
      ) : sectionEntries.length === 0 && !showPresets && !showCogpacks ? (
        // Say which empty this is and offer the way out of it. A search that
        // matched nothing is cleared; a catalog with nothing in it is filled
        // by adding a source. "Nothing in this section yet" with no action
        // left both as a dead end.
        storeQuery.trim() !== "" ? (
          <PluginEmptyState
            hint={t("emptySearch", { query: storeQuery.trim() })}
            action={{ label: t("clearSearch"), onClick: () => setQuery("") }}
            dataTestId="plugin-marketplace-empty-search"
          />
        ) : isVscodeSection ? (
          <PluginEmptyState hint={tv("vscodeEmpty")} />
        ) : (
          <PluginEmptyState
            hint={t("emptySection")}
            // Built-in ships with the app; a GitHub source cannot fill it.
            action={
              origin === "builtin"
                ? undefined
                : { label: t("addSource"), onClick: () => setSourcesDialogOpen(true) }
            }
            dataTestId="plugin-marketplace-empty-section"
          />
        )
      ) : (
        <>
          {showCogpacks && (
            <CatalogCogpacks
              cogpacks={cogpacks}
              rejectedCogpacks={rejectedCogpacks}
              busy={presetRun !== null || preInstall.busy}
            />
          )}
          {showPresets && (
            <div
              className="grid gap-3 @lg/plugin-discover:grid-cols-2 @4xl/plugin-discover:grid-cols-3"
              data-testid="plugin-marketplace-presets"
            >
              {presets.map((preset) => (
                <PluginMarketplacePresetCard
                  key={preset.id}
                  preset={preset}
                  busy={presetRun !== null || preInstall.busy}
                  progress={
                    presetRun?.id === preset.id
                      ? { completed: presetRun.completed, total: presetRun.total }
                      : undefined
                  }
                  onInstall={runPreset}
                />
              ))}
            </div>
          )}

          {/* Container-query columns (not viewport): the marketplace renders
              inside the center pane, so viewport breakpoints would overlap the
              cards when the window is wide but the pane is narrow. */}
          <div className="@container/plugin-grid">
            <div className="grid gap-3 @lg/plugin-grid:grid-cols-2 @4xl/plugin-grid:grid-cols-3">
              {visibleEntries.map((entry) => (
                <PluginMarketplaceCard
                  key={entryKey(entry)}
                  entry={entry}
                  installed={installedIds.has(entry.id)}
                  installing={market.installingId === entry.id || installingEntryId === entry.id}
                  // Absent for every non-Open-VSX entry, which keeps the
                  // existing sections' render byte-identical.
                  verifiedPublisher={(entry as { verifiedPublisher?: boolean }).verifiedPublisher}
                  // Only ever true once installed: before that, nothing has
                  // been checked, and the badge would be claiming work we
                  // haven't done.
                  integrityChecked={isVscodeSection && installedIds.has(entry.id)}
                  openVsxSigned={isVscodeSection && openVsxSignedIds.has(entry.id)}
                  unsupportedApis={unsupportedApisById.get(entry.id)}
                  unsupportedActivationEvents={unsupportedActivationById.get(entry.id)}
                  onView={() => setSelectedEntry(entry)}
                  onInstall={(_id, version) => onInstallEntry(entry, version)}
                  onUninstall={(id) => requestUninstall(id, entry.name)}
                />
              ))}
            </div>
          </div>
          {canLoadMore && (
            <div className="flex justify-center pt-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  isVscodeSection ? openVsx.loadMore() : setVisibleCount((c) => c + PAGE_SIZE)
                }
                disabled={isVscodeSection && openVsx.state.kind === "loading"}
                data-testid="plugin-marketplace-load-more"
              >
                {isVscodeSection
                  ? tv("vscodeLoadMore", {
                      shown: openVsx.entries.length,
                      total: openVsx.total,
                    })
                  : t("loadMore", {
                      shown: Math.min(sectionEntries.length, visibleCount),
                      total: sectionEntries.length,
                    })}
              </Button>
            </div>
          )}
        </>
      )}

      <PluginMarketplaceDetail
        open={selectedEntry !== null}
        entry={selectedEntry}
        installed={selectedEntry ? installedIds.has(selectedEntry.id) : false}
        installing={
          selectedEntry !== null &&
          (market.installingId === selectedEntry.id || installingEntryId === selectedEntry.id)
        }
        onClose={() => setSelectedEntry(null)}
        onInstall={(_id, version) => selectedEntry && onInstallEntry(selectedEntry, version)}
        onUninstall={(id) => requestUninstall(id, selectedEntry?.name ?? id)}
      />

      <PluginComparisonSheet
        entries={registryListEntries}
        installedIds={installedIds}
        onInstall={installRegistryEntryById}
      />

      <PluginPreInstallDialog
        target={preInstall.target}
        onContinue={preInstall.resolveContinue}
        onCancel={preInstall.resolveCancel}
      />

      {/* The Open VSX consent chain. Same dialog, same steps — the permissions
          it shows are the ones inferred from the downloaded bundle, unioned
          across the whole dependency graph. */}
      <PluginPreInstallDialog
        target={vscodePreInstall.target}
        notice={tv("installNotice")}
        onContinue={vscodePreInstall.resolveContinue}
        onCancel={vscodePreInstall.resolveCancel}
      />

      <PluginMarketplaceSourcesDialog
        open={sourcesDialogOpen}
        onOpenChange={setSourcesDialogOpen}
      />

      {/* Installing a marketplace-repo (git) entry reuses the single-plugin
          GitHub install dialog — same preview + pre-install chain. */}
      <PluginInstallFromGithubDialog
        open={githubInstallRef !== null}
        initialRef={githubInstallRef ?? undefined}
        onOpenChange={(open) => {
          if (!open) setGithubInstallRef(null)
        }}
      />
    </div>
  )

  /**
   * Discovery and the comparison sheet show registry entries only, so their
   * ids resolve within the registry's lists, never in a GitHub or Open VSX
   * source that happens to use the same id.
   */
  function installRegistryEntryById(id: string, version?: string) {
    const entry = registryListEntries.find((candidate) => candidate.id === id)
    if (entry) {
      runInstall(entry, version)
      return
    }
    // The entry left every list between render and click (a refresh, a
    // source removed). Nothing to install, and silence would read as a
    // dead button.
    toast.error(t("installEntryMissing"))
  }

  /**
   * Install exactly the entry that was clicked. Entries from different
   * sources can share an id (a registry plugin and a GitHub catalog entry, or
   * two GitHub catalogs), so the entry's own source decides the flow; looking
   * the id up again would pick whichever source was searched first.
   */
  function onInstallEntry(entry: PluginMarketplaceEntry, version?: string) {
    // GitHub marketplace-repo entries route through the GitHub install dialog
    // (pre-filled) rather than the registry pre-install chain.
    if (isGithubEntry(entry)) {
      const g = entry.github
      setGithubInstallRef(
        `${g.owner}/${g.repo}${g.ref ? `@${g.ref}` : ""}${g.subdir ? `/${g.subdir}` : ""}`
      )
      return
    }

    // Open VSX entries route to their own client. The consent chain is
    // identical; only the `{getPlugin, installPlugin}` implementation behind
    // it differs (it resolves the dependency graph, downloads, verifies, and
    // infers permissions from the real bundle).
    if (openVsx.entries.some((candidate) => candidate === entry)) {
      // Loaded on first visit to the Open VSX origin; until then an install
      // has nothing to run through.
      if (!vscodeClient) {
        toast.message(t("installerLoading"))
        return
      }
      const id = entry.id
      setInstallingEntryId(id)
      void vscodePreInstall
        .install(id, version, entry.name)
        .then((result) => {
          if (result.status === "installed") {
            toast.success(t("installSucceeded", { name: entry.name }), {
              action: viewInstalled(id),
            })
          } else if (result.status === "cancelled") {
            toast.message(t(`installCancelled.${result.stage}` as never))
          } else if (result.status === "failed") {
            toast.error(t("installFailed", { message: result.message }))
          }
        })
        .finally(() => setInstallingEntryId((current) => (current === id ? null : current)))
      return
    }

    runInstall(entry, version)
  }
}

function isGithubEntry(entry: PluginMarketplaceEntry): entry is GithubMarketplaceEntry {
  return "github" in entry && typeof (entry as GithubMarketplaceEntry).github === "object"
}

/** A React key that stays unique when two sources list the same plugin id. */
function entryKey(entry: PluginMarketplaceEntry): string {
  if (isGithubEntry(entry)) {
    const g = entry.github
    return `github:${g.owner}/${g.repo}${g.subdir ? `/${g.subdir}` : ""}:${entry.id}`
  }
  return entry.id
}
