"use client"

// Standalone (BYOK) web-search surface: a question box with vertical/recency
// filters that runs a multi-provider web search and renders a cited answer
// (with clickable `[n]` references), provider diagnostics, and numbered
// sources with snippets and optional credibility badges.

import Link from "next/link"
import { useTranslations } from "next-intl"
import { AlertTriangleIcon, ClockIcon, SearchIcon } from "lucide-react"
import { SEARCH_PROVIDERS, type SearchRecency, type SearchResult } from "@cognia/web-search/types"

import { ExternalLink } from "@/components/shared/external-link"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import { isImeComposing } from "@/lib/ui/ime"
import {
  useStandaloneSearch,
  type StandaloneSearchVertical,
  type UseStandaloneSearchOptions,
} from "@/hooks/search/use-standalone-search"
import type { StandaloneSearchErrorCode } from "@/lib/search/standalone-answer"

/** Map setup error codes to the exact settings page that fixes them. */
const SETUP_ROUTE_BY_CODE: Partial<Record<StandaloneSearchErrorCode, string>> = {
  "no-search-provider": "/me/web-search",
  "no-model-provider": "/me/providers",
}

const SEARCH_VERTICALS: readonly StandaloneSearchVertical[] = ["general", "news", "academic"]
const RECENCY_OPTIONS: readonly SearchRecency[] = ["any", "day", "week", "month", "year"]

/** Allow only http(s) URLs in clickable links; refuse `javascript:`, `data:`, `file:`, etc. */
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

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "")
  } catch {
    return url
  }
}

/** Render answer prose with valid `[n]` markers linked directly to safe http(s) sources. */
function CitedAnswerText({ answer, sources }: { answer: string; sources: SearchResult[] }) {
  const tokens = answer.split(/(\[\d+\])/g)
  return (
    <>
      {tokens.map((token, idx) => {
        const match = /^\[(\d+)\]$/.exec(token)
        if (!match) return <span key={idx}>{token}</span>
        const sourceIndex = Number(match[1]) - 1
        const source = sources[sourceIndex]
        const href = safeHttpUrl(source?.url)
        if (!href) return <span key={idx}>{token}</span>
        return (
          <ExternalLink
            key={idx}
            href={href}
            preferEmbedded
            title={source?.title || href}
            className="mx-0.5 inline-flex items-center rounded bg-primary/10 px-1 py-0 text-xs font-medium text-primary hover:bg-primary/20"
            data-testid={`standalone-citation-${match[1]}`}
          >
            {token}
          </ExternalLink>
        )
      })}
    </>
  )
}

export interface StandaloneSearchPanelProps {
  /** Forwarded to the hook — test seam for the runner. */
  searchOptions?: UseStandaloneSearchOptions
}

export function StandaloneSearchPanel({ searchOptions }: StandaloneSearchPanelProps) {
  const t = useTranslations("mobile.standaloneSearch")
  const {
    query,
    setQuery,
    searchType,
    setSearchType,
    recency,
    setRecency,
    status,
    result,
    errorCode,
    errorMessage,
    run,
    cancel,
  } = useStandaloneSearch(searchOptions ?? {})

  const loading = status === "loading"
  const canRun = query.trim().length > 0 && !loading

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (canRun) void run()
  }

  const errorLabel = errorCode ? t(`errors.${errorCode}`) : undefined

  return (
    <div className="flex flex-col gap-4" data-testid="standalone-search-panel">
      <form onSubmit={onSubmit} className="flex flex-col gap-2">
        <Textarea
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // Not while an IME is composing: that Enter picks the candidate
            // (typing Chinese), and used to fire the search mid-word.
            if (e.key === "Enter" && !e.shiftKey && !isImeComposing(e)) {
              e.preventDefault()
              if (canRun) void run()
            }
          }}
          placeholder={t("placeholder")}
          aria-label={t("queryAria")}
          // The page is this one box; land in it.
          autoFocus
          rows={3}
          data-testid="standalone-search-input"
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <NativeSelect
              value={searchType}
              onChange={(e) => setSearchType(e.target.value as StandaloneSearchVertical)}
              aria-label={t("typeAria")}
              disabled={loading}
              className="h-8 text-xs"
              data-testid="standalone-search-type"
            >
              {SEARCH_VERTICALS.map((v) => (
                <NativeSelectOption key={v} value={v}>
                  {t(`types.${v}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <NativeSelect
              value={recency}
              onChange={(e) => setRecency(e.target.value as SearchRecency)}
              aria-label={t("recencyAria")}
              disabled={loading}
              className="h-8 text-xs"
              data-testid="standalone-search-recency"
            >
              {RECENCY_OPTIONS.map((r) => (
                <NativeSelectOption key={r} value={r}>
                  {t(`recency.${r}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {loading ? (
            <Button
              type="button"
              variant="outline"
              onClick={cancel}
              data-testid="standalone-search-stop"
            >
              {t("stop")}
            </Button>
          ) : (
            <Button type="submit" disabled={!canRun} data-testid="standalone-search-run">
              <SearchIcon className="size-4" aria-hidden="true" />
              {t("run")}
            </Button>
          )}
        </div>
      </form>

      {loading && (
        <div
          className="flex items-center gap-2 text-sm text-muted-foreground"
          data-testid="standalone-search-loading"
        >
          <Spinner />
          {t("loading")}
        </div>
      )}

      {status === "error" && errorLabel && (
        <Alert variant="destructive" data-testid="standalone-search-error">
          <AlertTriangleIcon aria-hidden="true" />
          <AlertTitle>{errorLabel}</AlertTitle>
          <AlertDescription>
            {errorMessage ? <p>{errorMessage}</p> : null}
            {errorCode && SETUP_ROUTE_BY_CODE[errorCode] ? (
              <Button asChild variant="link" className="h-auto p-0">
                <Link href={SETUP_ROUTE_BY_CODE[errorCode]!}>{t("configureCta")}</Link>
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      )}

      {status === "idle" && (
        <p className="text-sm text-muted-foreground" data-testid="standalone-search-hint">
          {t("idleHint")}
        </p>
      )}

      {status === "done" && result && (
        <div className="flex flex-col gap-4" data-testid="standalone-search-result">
          <div
            className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
            data-testid="standalone-search-meta"
          >
            <Badge variant="secondary" className="text-[11px]">
              {SEARCH_PROVIDERS[result.provider]?.name ?? result.provider}
            </Badge>
            {typeof result.responseTime === "number" && (
              <span className="inline-flex items-center gap-1">
                <ClockIcon className="size-3" aria-hidden="true" />
                {result.responseTime}ms
              </span>
            )}
            {result.degradedControls && result.degradedControls.length > 0 && (
              <span data-testid="standalone-search-degraded">
                {t("degradedControls", { controls: result.degradedControls.join(", ") })}
              </span>
            )}
          </div>

          {result.modelUnavailable && (
            <Alert data-testid="standalone-search-model-unavailable">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertTitle>{t("modelUnavailableTitle")}</AlertTitle>
              <AlertDescription>
                <Button asChild variant="link" className="h-auto p-0">
                  <Link href="/me/providers">{t("configureCta")}</Link>
                </Button>
              </AlertDescription>
            </Alert>
          )}

          {result.answerCleared && !result.answer && (
            <p
              className="text-xs text-muted-foreground"
              data-testid="standalone-search-answer-cleared"
            >
              {t("answerCleared")}
            </p>
          )}

          {result.answer ? (
            <section className="flex flex-col gap-1.5">
              <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("answerTitle")}
              </h2>
              <p
                className="whitespace-pre-wrap text-sm leading-relaxed"
                data-testid="standalone-search-answer"
              >
                <CitedAnswerText answer={result.answer} sources={result.sources} />
              </p>
            </section>
          ) : null}

          <section className="flex flex-col gap-1.5">
            <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("sourcesTitle")}
            </h2>
            {result.sources.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("noResults")}</p>
            ) : (
              <ol className="flex flex-col gap-2.5" data-testid="standalone-search-sources">
                {result.sources.map((s, i) => {
                  const cred = result.sourceCredibility?.[i]
                  const href = safeHttpUrl(s.url)
                  return (
                    <li key={`${s.url}-${i}`} className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        {href ? (
                          <ExternalLink
                            href={href}
                            preferEmbedded
                            className={cn(
                              "block min-w-0 truncate text-sm text-primary hover:underline"
                            )}
                          >
                            <span className="text-muted-foreground">[{i + 1}]</span>{" "}
                            {s.title || href}
                          </ExternalLink>
                        ) : (
                          <span className="block min-w-0 truncate text-sm text-foreground">
                            <span className="text-muted-foreground">[{i + 1}]</span>{" "}
                            {s.title || s.url}
                          </span>
                        )}
                        {cred && (
                          <Badge
                            variant="outline"
                            className="h-4 shrink-0 px-1 text-[10px]"
                            title={t("credibilityHeuristicNote")}
                            data-testid={`standalone-source-credibility-${i}`}
                          >
                            {t(`credibility.${cred}`)}
                          </Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                        <span className="truncate">{hostOf(s.url)}</span>
                        {s.publishedDate && <span className="shrink-0">· {s.publishedDate}</span>}
                      </div>
                      {s.content && (
                        <p className="line-clamp-2 text-xs text-muted-foreground">{s.content}</p>
                      )}
                    </li>
                  )
                })}
              </ol>
            )}
          </section>
        </div>
      )}
    </div>
  )
}
