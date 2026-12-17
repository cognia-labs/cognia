"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import {
  GitCompare,
  Loader2,
  ExternalLink as ExternalLinkIcon,
  Clock,
  FileText,
} from "lucide-react"
import { ExternalLink } from "@/components/shared/external-link"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { isImeComposing } from "@/lib/ui/ime"
import { useSettingsStore } from "@/stores/settings"
import { searchWithAppSettings } from "@/lib/search/configured-search"
import {
  type SearchProviderType,
  type SearchRecency,
  type SearchType,
  SEARCH_PROVIDERS,
  getProviderState,
  DEFAULT_SEARCH_PROVIDER_SETTINGS,
} from "@cognia/web-search/types"
import type { SearchResponse } from "@cognia/web-search/types"
import { createLogger } from "@cognia/logging"

const log = createLogger("settings.search.compare")

const COMPARE_TYPES: readonly Extract<SearchType, "general" | "news" | "academic">[] = [
  "general",
  "news",
  "academic",
]
const COMPARE_RECENCIES: readonly SearchRecency[] = ["any", "day", "week", "month", "year"]

interface ColumnState {
  provider: SearchProviderType | null
  result: SearchResponse | null
  error: string | null
}

function safeHttpUrl(raw: string | undefined): string | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href
    return null
  } catch {
    return null
  }
}

export function SearchProviderCompare() {
  const tc = useTranslations("providerCompare")
  const ts = useTranslations("searchSettings")
  const td = useTranslations("searchDefaults")
  const [query, setQuery] = useState("")
  const [selectedA, setSelectedA] = useState<SearchProviderType | null>(null)
  const [selectedB, setSelectedB] = useState<SearchProviderType | null>(null)
  const [searchType, setSearchType] =
    useState<Extract<SearchType, "general" | "news" | "academic">>("general")
  const [recency, setRecency] = useState<SearchRecency>("any")
  const [loading, setLoading] = useState(false)
  const [colA, setColA] = useState<ColumnState>({ provider: null, result: null, error: null })
  const [colB, setColB] = useState<ColumnState>({ provider: null, result: null, error: null })
  const [hasCompared, setHasCompared] = useState(false)

  const settings = useSettingsStore((s) => s.settings)
  const providerSettings = settings?.searchProviders ?? DEFAULT_SEARCH_PROVIDER_SETTINGS

  const configuredProviders = (Object.keys(SEARCH_PROVIDERS) as SearchProviderType[])
    .filter((id) => getProviderState(id, providerSettings[id]) === "configured")
    .sort((a, b) => (providerSettings[a]?.priority ?? 999) - (providerSettings[b]?.priority ?? 999))

  // Auto-select configured providers and recover cleanly if a previously
  // chosen provider is later disabled or deconfigured.
  const providerA: SearchProviderType =
    selectedA && configuredProviders.includes(selectedA)
      ? selectedA
      : (configuredProviders[0] ?? "tavily")
  const providerB: SearchProviderType =
    selectedB && configuredProviders.includes(selectedB) && selectedB !== providerA
      ? selectedB
      : (configuredProviders.find((id) => id !== providerA) ??
        (providerA === "brave" ? "tavily" : "brave"))

  const selectedProvidersReady =
    providerA !== providerB &&
    configuredProviders.includes(providerA) &&
    configuredProviders.includes(providerB)

  const handleCompare = async () => {
    if (!query.trim() || loading || !selectedProvidersReady) return
    const runProviderA = providerA
    const runProviderB = providerB
    setLoading(true)
    setHasCompared(true)
    setColA({ provider: runProviderA, result: null, error: null })
    setColB({ provider: runProviderB, result: null, error: null })

    log.info("compare_started", {
      providerA: runProviderA,
      providerB: runProviderB,
      queryLen: query.trim().length,
      searchType,
      recency,
    })

    try {
      const [settledA, settledB] = await Promise.allSettled([
        searchWithAppSettings(query, {
          settings: settings ?? undefined,
          useCache: false,
          options: {
            provider: runProviderA,
            preferredProviders: [runProviderA],
            fallbackEnabled: false,
            searchType,
            recency,
          },
        }),
        searchWithAppSettings(query, {
          settings: settings ?? undefined,
          useCache: false,
          options: {
            provider: runProviderB,
            preferredProviders: [runProviderB],
            fallbackEnabled: false,
            searchType,
            recency,
          },
        }),
      ])

      const nextA: ColumnState =
        settledA.status === "fulfilled"
          ? { provider: runProviderA, result: settledA.value, error: null }
          : {
              provider: runProviderA,
              result: null,
              error: settledA.reason instanceof Error ? settledA.reason.message : tc("failed"),
            }
      const nextB: ColumnState =
        settledB.status === "fulfilled"
          ? { provider: runProviderB, result: settledB.value, error: null }
          : {
              provider: runProviderB,
              result: null,
              error: settledB.reason instanceof Error ? settledB.reason.message : tc("failed"),
            }
      setColA(nextA)
      setColB(nextB)

      if (settledA.status === "rejected") {
        log.error("compare_failed", settledA.reason, {
          failedProvider: runProviderA,
          providerA: runProviderA,
          providerB: runProviderB,
        })
      }
      if (settledB.status === "rejected") {
        log.error("compare_failed", settledB.reason, {
          failedProvider: runProviderB,
          providerA: runProviderA,
          providerB: runProviderB,
        })
      }
      if (settledA.status === "fulfilled" && settledB.status === "fulfilled") {
        log.info("compare_succeeded", {
          providerA: runProviderA,
          providerB: runProviderB,
          aResults: settledA.value.results.length,
          bResults: settledB.value.results.length,
        })
      }
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <Label htmlFor="compare-search-query" className="text-xs">
          {tc("query")}
        </Label>
        <Input
          id="compare-search-query"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={tc("queryPlaceholder")}
          className="h-8 text-sm"
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isImeComposing(e)) void handleCompare()
          }}
        />
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="compare-provider-a" className="text-xs">
            {tc("providerA")}
          </Label>
          <Select value={providerA} onValueChange={(v) => setSelectedA(v as SearchProviderType)}>
            <SelectTrigger
              id="compare-provider-a"
              aria-label={tc("providerA")}
              className="h-8 text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(SEARCH_PROVIDERS) as SearchProviderType[]).map((id) => (
                <SelectItem
                  key={id}
                  value={id}
                  className="text-xs"
                  disabled={!configuredProviders.includes(id) || id === providerB}
                >
                  {SEARCH_PROVIDERS[id].name} —{" "}
                  {ts(`states.${getProviderState(id, providerSettings[id])}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="compare-provider-b" className="text-xs">
            {tc("providerB")}
          </Label>
          <Select value={providerB} onValueChange={(v) => setSelectedB(v as SearchProviderType)}>
            <SelectTrigger
              id="compare-provider-b"
              aria-label={tc("providerB")}
              className="h-8 text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(SEARCH_PROVIDERS) as SearchProviderType[]).map((id) => (
                <SelectItem
                  key={id}
                  value={id}
                  className="text-xs"
                  disabled={!configuredProviders.includes(id) || id === providerA}
                >
                  {SEARCH_PROVIDERS[id].name} —{" "}
                  {ts(`states.${getProviderState(id, providerSettings[id])}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label className="text-xs">{td("searchType")}</Label>
          <Select
            value={searchType}
            onValueChange={(v) =>
              setSearchType(v as Extract<SearchType, "general" | "news" | "academic">)
            }
          >
            <SelectTrigger className="h-8 text-xs" aria-label={td("searchType")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {COMPARE_TYPES.map((type) => (
                <SelectItem key={type} value={type} className="text-xs">
                  {td(type)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs">{td("recency")}</Label>
          <Select value={recency} onValueChange={(v) => setRecency(v as SearchRecency)}>
            <SelectTrigger className="h-8 text-xs" aria-label={td("recency")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {COMPARE_RECENCIES.map((r) => (
                <SelectItem key={r} value={r} className="text-xs">
                  {td(r)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <Button
        onClick={handleCompare}
        disabled={!query.trim() || loading || !selectedProvidersReady}
        size="sm"
        className="w-full"
      >
        {loading ? (
          <Loader2 className="h-4 w-4 animate-spin mr-1" />
        ) : (
          <GitCompare className="h-4 w-4 mr-1" />
        )}
        {tc("compare")}
      </Button>

      {hasCompared && (colA.result || colA.error || colB.result || colB.error) && (
        <div className="grid grid-cols-1 gap-3 pt-2 border-t sm:grid-cols-2">
          <CompareResultColumn
            providerId={colA.provider ?? providerA}
            result={colA.result}
            error={colA.error}
            t={tc}
          />
          <CompareResultColumn
            providerId={colB.provider ?? providerB}
            result={colB.result}
            error={colB.error}
            t={tc}
          />
        </div>
      )}
    </div>
  )
}

function CompareResultColumn({
  providerId,
  result,
  error,
  t,
}: {
  providerId: string
  result: SearchResponse | null
  error: string | null
  t: (key: string, values?: Record<string, string>) => string
}) {
  const name = SEARCH_PROVIDERS[providerId as SearchProviderType]?.name || providerId
  const degraded = result?.diagnostics?.degradedControls
  const hasVisibleContent = Boolean(
    result && (result.results.length > 0 || result.answer || (degraded && degraded.length > 0))
  )

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium">{name}</span>
        {result && (
          <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
            <span className="flex items-center gap-0.5">
              <FileText className="h-3 w-3" />
              {result.results.length}
            </span>
            <span className="flex items-center gap-0.5">
              <Clock className="h-3 w-3" />
              {result.responseTime}ms
            </span>
          </div>
        )}
      </div>
      {error ? (
        <p role="status" aria-live="polite" className="text-xs text-destructive">
          {error}
        </p>
      ) : result && hasVisibleContent ? (
        <div className="space-y-1.5">
          {result.answer && (
            <p className="rounded border-l-2 border-primary/40 bg-muted/40 px-2 py-1 text-[11px] leading-snug text-foreground/85 line-clamp-3">
              {result.answer}
            </p>
          )}
          {degraded && degraded.length > 0 && (
            <p className="text-[10px] text-muted-foreground">
              {t("degradedControls", { controls: degraded.join(", ") })}
            </p>
          )}
          {result.results.slice(0, 5).map((r, i) => {
            const href = safeHttpUrl(r.url)
            const host = (() => {
              try {
                return new URL(r.url).hostname
              } catch {
                return r.url
              }
            })()
            return (
              <div key={i} className="rounded border p-2">
                <p className="text-xs font-medium line-clamp-1">{r.title}</p>
                <p className="text-[10px] text-muted-foreground line-clamp-1">{r.content}</p>
                {href ? (
                  <ExternalLink
                    href={href}
                    preferEmbedded
                    className="text-[10px] text-primary hover:underline flex items-center gap-0.5 mt-0.5"
                  >
                    {host}
                    <ExternalLinkIcon className="h-2.5 w-2.5" />
                  </ExternalLink>
                ) : (
                  <span className="text-[10px] text-muted-foreground block mt-0.5">{host}</span>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{t("noResult")}</p>
      )}
    </div>
  )
}
