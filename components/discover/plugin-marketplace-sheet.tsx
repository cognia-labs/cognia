"use client"

/**
 * Bottom Sheet that surfaces the plugin marketplace from inside the Discover
 * page (Phase 4 wiring). Uses the existing `usePluginMarketplace` hook so
 * the install pipeline (conflict detection, permission review, configuration)
 * runs through the same code path as `/plugins` — no new orchestration.
 *
 * On Capacitor mobile the install action is disabled (plugins require the
 * desktop runtime); the sheet still renders the catalog so the user knows
 * what's available.
 */

import { useCallback, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { PuzzleIcon } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import {
  usePluginMarketplace,
  loadPluginMarketplaceClient,
  type PluginMarketplaceEntry,
} from "@/hooks/plugins/use-plugin-marketplace"
import { usePlatform } from "@/hooks/use-platform"
import { cn } from "@/lib/utils"
import { InstallButton } from "@/components/plugins/_shared/install-button"
import { InstalledMarker } from "@/components/plugins/_shared/installed-marker"
import { PluginEmptyState } from "@/components/plugins/_shared/plugin-empty-state"
import { PluginErrorCard } from "@/components/plugins/_shared/plugin-error-card"
import { PluginVersionBadge } from "@/components/plugins/_shared/plugin-version-badge"
import { usePluginPreInstall } from "@/hooks/plugins/use-plugin-pre-install"
import { PluginPreInstallDialog } from "@/components/plugins/dialogs/plugin-pre-install-dialog"

export interface PluginMarketplaceSheetProps {
  /**
   * Set of plugin ids already installed locally — the sheet uses this to
   * hide entries the user has already added. Caller resolves from
   * `useLiveQuery(listPlugins)` so the value stays reactive.
   */
  installedIds: ReadonlySet<string>
  /** Optional sheet trigger override. Defaults to a "Browse marketplace" button. */
  trigger?: React.ReactNode
  className?: string
}

export function PluginMarketplaceSheet({
  installedIds,
  trigger,
  className,
}: PluginMarketplaceSheetProps) {
  const t = useTranslations("discover")
  const platform = usePlatform()
  const isMobile = platform === "mobile"
  const [open, setOpen] = useState(false)
  // Do not fetch the catalog while the sheet is closed; `handleOpenChange`
  // refreshes when the user opens the sheet and `setQuery` debounces search.
  const market = usePluginMarketplace({ autoLoad: false })
  const preInstall = usePluginPreInstall(null)
  const [installingId, setInstallingId] = useState<string | null>(null)
  const install = async (entry: PluginMarketplaceEntry) => {
    if (installingId) return
    setInstallingId(entry.id)
    try {
      const client = await loadPluginMarketplaceClient()
      const result = await preInstall.install(entry.id, entry.version, entry.name, client)
      if (result.status === "installed")
        toast.success(t("marketplace.installSuccess", { name: entry.name }))
      else if (result.status === "failed") toast.error(result.message)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setInstallingId(null)
    }
  }

  // Refresh once the sheet opens — the hook auto-refreshes on first mount
  // anyway, so this is a no-op for users who opened the sheet from a cold
  // cache. We still call it so reopening after `query` changes refetches.
  // Wired through onOpenChange rather than a useEffect so the exhaustive-deps
  // rule stays satisfied without depending on `market.refresh` identity
  // (the hook returns a fresh closure each render).
  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next)
      if (next) void market.refresh()
    },
    [market]
  )

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      <SheetTrigger asChild>
        {trigger ?? (
          <Button
            type="button"
            variant="outline"
            className={cn("gap-2", className)}
            data-testid="discover-marketplace-trigger"
          >
            <PuzzleIcon className="size-4" />
            {t("marketplace.browse")}
          </Button>
        )}
      </SheetTrigger>
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-3 sm:max-w-md lg:max-w-2xl"
        data-testid="discover-marketplace-sheet"
      >
        <SheetHeader>
          <SheetTitle>{t("marketplace.title")}</SheetTitle>
        </SheetHeader>
        <div className="px-4">
          <Input
            placeholder={t("marketplace.searchPlaceholder")}
            value={market.query}
            onChange={(e) => market.setQuery(e.target.value)}
            data-testid="discover-marketplace-search"
            aria-label={t("marketplace.searchPlaceholder")}
          />
        </div>
        <div className="flex-1 overflow-y-auto px-4 pb-4">
          <MarketplaceListings
            market={market}
            installedIds={installedIds}
            isMobile={isMobile}
            installingId={installingId}
            onInstall={install}
          />
        </div>
      </SheetContent>
      <PluginPreInstallDialog
        target={preInstall.target}
        onContinue={preInstall.resolveContinue}
        onCancel={preInstall.resolveCancel}
      />
    </Sheet>
  )
}

function MarketplaceListings({
  market,
  installedIds,
  isMobile,
  installingId,
  onInstall,
}: {
  market: ReturnType<typeof usePluginMarketplace>
  installedIds: ReadonlySet<string>
  isMobile: boolean
  installingId: string | null
  onInstall: (entry: PluginMarketplaceEntry) => Promise<void>
}) {
  const t = useTranslations("discover")

  // Surface the most useful entries first — search results when the user
  // has typed, otherwise featured + popular. Recent is omitted from the
  // discover panel because it overlaps with popular in practice; tap
  // "Refresh" if you want the freshest set.
  const queryTrimmed = market.query.trim()
  const entries = useMemo(() => {
    if (queryTrimmed.length > 0 && market.state.kind === "ready") {
      return market.state.results
    }
    // De-duplicate by id; featured precedes popular.
    const seen = new Set<string>()
    const out: PluginMarketplaceEntry[] = []
    for (const e of [...market.featured, ...market.popular]) {
      if (seen.has(e.id)) continue
      seen.add(e.id)
      out.push(e)
    }
    return out
  }, [queryTrimmed, market.state, market.featured, market.popular])

  if (market.state.kind === "loading") {
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">{t("marketplace.loading")}</p>
    )
  }
  if (market.state.kind === "error") {
    return <PluginErrorCard message={market.state.error} dataTestId="discover-marketplace-error" />
  }
  if (entries.length === 0) {
    return (
      <PluginEmptyState hint={t("marketplace.empty")} dataTestId="discover-marketplace-empty" />
    )
  }

  return (
    <ul className="flex flex-col gap-2" data-testid="discover-marketplace-list">
      {entries.map((entry) => (
        <li key={entry.id}>
          <MarketplaceRow
            entry={entry}
            installed={installedIds.has(entry.id)}
            installing={installingId === entry.id}
            disabled={isMobile || installingId !== null}
            desktopOnly={isMobile}
            onInstall={() => {
              void onInstall(entry)
            }}
          />
        </li>
      ))}
    </ul>
  )
}

function MarketplaceRow({
  entry,
  installed,
  installing,
  disabled,
  desktopOnly,
  onInstall,
}: {
  entry: PluginMarketplaceEntry
  installed: boolean
  installing: boolean
  disabled: boolean
  desktopOnly: boolean
  onInstall: () => void
}) {
  const t = useTranslations("discover")
  return (
    <div
      className="flex items-start gap-3 rounded-md border border-transparent bg-card shadow-(--card-shadow) p-3"
      data-testid={`discover-marketplace-row-${entry.id}`}
    >
      <div className="flex size-10 shrink-0 items-center justify-center rounded-md bg-secondary text-secondary-foreground">
        <PuzzleIcon className="size-5" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{entry.name}</span>
          {entry.signed ? (
            <Badge variant="outline" className="text-[10px]">
              {t("marketplace.verified")}
            </Badge>
          ) : null}
          {entry.version ? <PluginVersionBadge version={entry.version} /> : null}
        </div>
        {entry.description ? (
          <span className="line-clamp-2 text-xs text-muted-foreground">{entry.description}</span>
        ) : null}
        {desktopOnly && !installed ? (
          <span className="text-xs text-muted-foreground">{t("marketplace.desktopOnly")}</span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {installed ? (
          <InstalledMarker data-testid={`discover-marketplace-installed-${entry.id}`} />
        ) : (
          <InstallButton
            installed={false}
            installing={installing}
            onInstall={onInstall}
            disabled={disabled}
            variant="default"
            installLabel={t("marketplace.install")}
            dataTestId={`discover-marketplace-install-${entry.id}`}
          />
        )}
      </div>
    </div>
  )
}
