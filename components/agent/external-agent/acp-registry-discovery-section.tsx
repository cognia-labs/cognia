"use client"

/**
 * On-demand discovery surface for the official ACP Registry.
 *
 * Reuses `ExternalAgentLifecycleService.discoverRegistryRuntimes` and
 * `matchRegistryAgentToPresetId` so no registry parsing or preset-onboarding
 * flow is duplicated. Nothing fetches on mount: discovery runs only when the
 * user explicitly requests it, and managed vs. user-managed classifications
 * stay truthful rather than presenting unpinned packages as Cognia-installed.
 */

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { CheckCircle2, ExternalLink, Globe, RefreshCw, SearchIcon, ShieldAlert } from "lucide-react"

import { BrandIcon } from "@/components/icons/brand-icon"
import { SettingsStack } from "@/components/settings/common/settings-block"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import {
  matchRegistryAgentToPresetId,
  partitionDiscoveries,
  type RegistryDiscovery,
  type RegistryDiscoveryResult,
} from "@/lib/ai/agent/external/lifecycle/registry-discovery"
import { cn } from "@/lib/utils"

export interface AcpRegistryDiscoverySectionProps {
  /** Opens the existing preset editor for a matched built-in preset. */
  onConfigurePreset?: (presetId: string) => void
  /** Injectable discovery loader for tests; defaults to the lifecycle service. */
  discover?: () => Promise<RegistryDiscoveryResult>
}

async function defaultDiscoverRegistry(): Promise<RegistryDiscoveryResult> {
  const [{ getExternalAgentLifecycleService }, { resolvePlatformKey }] = await Promise.all([
    import("@/lib/ai/agent/external/lifecycle/service"),
    import("@/lib/ai/agent/external/lifecycle/native-runtime-host"),
  ])
  const [service, platformKey] = await Promise.all([
    getExternalAgentLifecycleService(),
    resolvePlatformKey(),
  ])
  return service.discoverRegistryRuntimes(platformKey)
}

export function AcpRegistryDiscoverySection({
  onConfigurePreset,
  discover = defaultDiscoverRegistry,
}: AcpRegistryDiscoverySectionProps) {
  const t = useTranslations("externalAgent.registry")
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<RegistryDiscoveryResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState("")

  async function handleDiscover() {
    setLoading(true)
    setError(null)
    try {
      const next = await discover()
      setResult(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : t("loadFailed"))
    } finally {
      setLoading(false)
    }
  }

  const filteredEntries = useMemo(() => {
    if (!result) return []
    const needle = query.trim().toLowerCase()
    if (!needle) return result.entries
    return result.entries.filter((entry) => {
      const haystack =
        `${entry.agent.id} ${entry.agent.name} ${entry.agent.description}`.toLowerCase()
      return haystack.includes(needle)
    })
  }, [query, result])

  const counts = useMemo(() => (result ? partitionDiscoveries(result.entries) : null), [result])

  return (
    <SettingsStack>
      <section data-testid="acp-registry-discovery-section">
        <div className="flex flex-col gap-3 @md/settings-stack:flex-row [[data-detail-density=stacked]_&]:flex-col @md/settings-stack:items-start @md/settings-stack:justify-between">
          <div className="min-w-0">
            <h3 className="text-base font-semibold">{t("title")}</h3>
            <p className="mt-1 text-xs text-muted-foreground">{t("description")}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full @md/settings-stack:w-auto [[data-detail-density=stacked]_&]:w-full"
            onClick={() => void handleDiscover()}
            disabled={loading}
            data-testid="acp-registry-discover-button"
          >
            <RefreshCw
              className={cn("mr-2 size-4", loading && "animate-spin")}
              aria-hidden="true"
            />
            {result ? t("refresh") : t("discover")}
          </Button>
        </div>

        <div className="mt-4 space-y-3">
          {error ? (
            <p
              className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
              role="alert"
              data-testid="acp-registry-error"
            >
              {error}
            </p>
          ) : null}

          {loading && !result ? (
            <div className="space-y-2" data-testid="acp-registry-loading">
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
            </div>
          ) : !result ? (
            <Empty className="border-0 py-4" data-testid="acp-registry-idle">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Globe className="size-5" aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>{t("idleTitle")}</EmptyTitle>
                <EmptyDescription>{t("idleDescription")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span data-testid="acp-registry-summary">
                  {t("summary", {
                    total: result.entries.length,
                    managed: counts?.managed.length ?? 0,
                    userManaged: counts?.userManaged.length ?? 0,
                  })}
                </span>
                <div className="relative w-full max-w-xs">
                  <SearchIcon
                    className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t("searchPlaceholder")}
                    aria-label={t("searchPlaceholder")}
                    className="h-8 pl-8 text-xs"
                    data-testid="acp-registry-search"
                  />
                </div>
              </div>

              {filteredEntries.length === 0 ? (
                <p className="py-4 text-center text-xs text-muted-foreground">{t("noMatches")}</p>
              ) : (
                <ul className="divide-y divide-border/60" data-testid="acp-registry-list">
                  {filteredEntries.map((entry) => (
                    <RegistryEntryRow
                      key={entry.runtimeId}
                      entry={entry}
                      onConfigurePreset={onConfigurePreset}
                      t={t}
                    />
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </section>
    </SettingsStack>
  )
}

function RegistryEntryRow({
  entry,
  onConfigurePreset,
  t,
}: {
  entry: RegistryDiscovery
  onConfigurePreset?: (presetId: string) => void
  t: ReturnType<typeof useTranslations>
}) {
  const matchedPresetId = matchRegistryAgentToPresetId(entry.agent.id)
  const docsUrl =
    entry.kind === "user-managed" ? entry.docsUrl : (entry.agent.website ?? entry.agent.repository)
  const iconId = matchedPresetId ?? entry.agent.id

  return (
    <li
      className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 @md/settings-stack:flex-row @md/settings-stack:items-start @md/settings-stack:justify-between"
      data-testid={`acp-registry-row-${entry.agent.id}`}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <span className="shrink-0 pt-0.5">
          <BrandIcon id={iconId} label={entry.agent.name} size={22} />
        </span>
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-medium">{entry.agent.name}</span>
            <Badge variant="outline" className="font-mono text-[10px]">
              v{entry.agent.version}
            </Badge>
            {entry.kind === "managed" ? (
              <Badge variant="secondary" className="gap-1 text-[10px]">
                <CheckCircle2 className="size-3 text-emerald-600" aria-hidden="true" />
                {t("kind.managed")}
              </Badge>
            ) : (
              <Badge variant="outline" className="gap-1 text-[10px]">
                <ShieldAlert className="size-3 text-amber-600" aria-hidden="true" />
                {t("kind.userManaged")}
              </Badge>
            )}
            {matchedPresetId ? (
              <Badge variant="default" className="text-[10px]">
                {t("builtinPreset")}
              </Badge>
            ) : null}
          </div>
          <p className="line-clamp-2 text-xs text-muted-foreground">{entry.agent.description}</p>
          {entry.kind === "user-managed" ? (
            <p className="text-[11px] text-muted-foreground">{t(`reason.${entry.reason}`)}</p>
          ) : null}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {matchedPresetId && onConfigurePreset ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-7 text-xs"
            onClick={() => onConfigurePreset(matchedPresetId)}
            data-testid={`acp-registry-configure-${entry.agent.id}`}
          >
            {t("configurePreset")}
          </Button>
        ) : null}
        {docsUrl ? (
          <a
            href={docsUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:underline"
          >
            <ExternalLink className="size-3" aria-hidden="true" />
            {t("openDocs")}
          </a>
        ) : null}
      </div>
    </li>
  )
}
