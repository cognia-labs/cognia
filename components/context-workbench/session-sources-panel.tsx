"use client"

import { isDocumentPrimaryClick, openCloudDocumentLink } from "@/lib/artifacts/open-chat-document"
import { useChatStore } from "@/stores/chat"
import { useMemo, useRef, useState, type ReactNode } from "react"
import type { UIMessage } from "ai"
import { useTranslations } from "next-intl"
import { useVirtualizer } from "@tanstack/react-virtual"
import { FileTextIcon, Globe2Icon, SearchIcon, WrenchIcon } from "lucide-react"
import { ExternalLink } from "@/components/shared/external-link"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  collectSessionSources,
  type SessionSource,
  type SessionSourceKind,
} from "@/lib/chat/session-sources"
import { cn } from "@/lib/utils"

/** Threshold above which session source rows switch to TanStack virtualization. */
const SESSION_SOURCES_VIRTUALIZE_THRESHOLD = 40
const SOURCE_ROW_ESTIMATE_PX = 76

function VirtualizedSourceRows({
  sources,
  renderRow,
}: {
  sources: SessionSource[]
  renderRow: (source: SessionSource) => ReactNode
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual standard pattern
  const virtualizer = useVirtualizer({
    count: sources.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => SOURCE_ROW_ESTIMATE_PX,
    overscan: 6,
  })
  const virtualItems = virtualizer.getVirtualItems()
  const renderedItems =
    virtualItems.length > 0
      ? virtualItems
      : sources.slice(0, 12).map((_, index) => ({
          index,
          key: index,
          start: index * SOURCE_ROW_ESTIMATE_PX,
        }))

  return (
    <div
      ref={scrollRef}
      className="min-h-0 flex-1 overflow-y-auto p-2"
      data-testid="session-sources-virtualized"
    >
      <div
        className="relative w-full"
        style={{ height: virtualizer.getTotalSize() || sources.length * SOURCE_ROW_ESTIMATE_PX }}
      >
        {renderedItems.map((item) => {
          const source = sources[item.index]
          if (!source) return null
          return (
            <div
              key={source.id}
              data-index={item.index}
              ref={virtualizer.measureElement}
              className="absolute top-0 left-0 w-full pb-1"
              style={{ transform: `translateY(${item.start}px)` }}
            >
              {renderRow(source)}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function SourceIcon({ kind }: { kind: SessionSourceKind }) {
  if (kind === "web") return <Globe2Icon className="size-4" aria-hidden />
  if (kind === "file") return <FileTextIcon className="size-4" aria-hidden />
  return <WrenchIcon className="size-4" aria-hidden />
}

function SourceRow({
  source,
  children,
}: {
  source: SessionSource
  children: (content: ReactNode) => ReactNode
}) {
  const t = useTranslations("contextWorkbench.sessionSources")
  const content = (
    <>
      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <SourceIcon kind={source.kind} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{source.title}</span>
          <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
            {t(`labels.${source.label}`)}
          </Badge>
        </span>
        {source.detail ? (
          <span className="mt-0.5 line-clamp-2 block break-all text-xs text-muted-foreground">
            {source.detail}
          </span>
        ) : null}
        <span className="mt-1 block text-[10px] text-muted-foreground/80">
          {t("messageLabel", { n: source.messageNumber })}
        </span>
      </span>
    </>
  )
  return children(content)
}

export function SessionSourcesPanel({
  messages,
  sessionId,
}: {
  messages: readonly UIMessage[]
  sessionId?: string
}) {
  const activeSessionId = useChatStore((state) => state.activeSessionId)
  const owner =
    sessionId ??
    (messages[0] as { sessionId?: string } | undefined)?.sessionId ??
    (messages[0]?.metadata as { sessionId?: string } | undefined)?.sessionId ??
    activeSessionId
  const t = useTranslations("contextWorkbench.sessionSources")
  const [query, setQuery] = useState("")
  const [kind, setKind] = useState<"all" | SessionSourceKind>("all")
  const sources = useMemo(
    () =>
      collectSessionSources(messages, {
        document: t("labels.document"),
        file: t("labels.file"),
      }),
    [messages, t]
  )
  const counts = useMemo(
    () => ({
      all: sources.length,
      web: sources.filter((source) => source.kind === "web").length,
      file: sources.filter((source) => source.kind === "file").length,
      other: sources.filter((source) => source.kind === "other").length,
    }),
    [sources]
  )
  const visibleSources = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase()
    return sources.filter((source) => {
      if (kind !== "all" && source.kind !== kind) return false
      if (!normalizedQuery) return true
      return [source.title, source.detail, source.url]
        .filter(Boolean)
        .some((value) => value?.toLocaleLowerCase().includes(normalizedQuery))
    })
  }, [kind, query, sources])

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label={t("title")}>
      <header className="shrink-0 border-b p-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">{t("title")}</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">{t("description")}</p>
          </div>
          <Badge variant="secondary">{counts.all}</Badge>
        </div>
        <div className="relative mt-3">
          <SearchIcon
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("searchPlaceholder")}
            aria-label={t("searchLabel")}
            className="h-8 pl-8 text-xs"
          />
        </div>
        <Tabs
          value={kind}
          onValueChange={(value) => setKind(value as "all" | SessionSourceKind)}
          className="mt-2"
        >
          <TabsList className="grid h-8 w-full grid-cols-4">
            {(
              [
                ["all", "all", counts.all],
                ["web", "web", counts.web],
                ["file", "files", counts.file],
                ["other", "other", counts.other],
              ] as const
            ).map(([value, label, count]) => (
              <TabsTrigger
                key={value}
                value={value}
                onClick={() => setKind(value)}
                className="h-7 gap-1 px-1 text-xs"
              >
                <span>{t(`filters.${label}`)}</span>
                <span className="text-[10px] tabular-nums text-muted-foreground">{count}</span>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </header>

      {sources.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <FileTextIcon className="mb-3 size-8 text-muted-foreground/50" aria-hidden />
          <p className="text-sm font-medium">{t("emptyTitle")}</p>
          <p className="mt-1 text-xs text-muted-foreground">{t("emptyDescription")}</p>
        </div>
      ) : visibleSources.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <SearchIcon className="mb-3 size-8 text-muted-foreground/50" aria-hidden />
          <p className="text-sm font-medium">{t("noResultsTitle")}</p>
          <p className="mt-1 text-xs text-muted-foreground">{t("noResultsDescription")}</p>
        </div>
      ) : (
        (() => {
          const renderSourceItem = (source: SessionSource) => (
            <SourceRow key={source.id} source={source}>
              {(content) =>
                source.url ? (
                  <ExternalLink
                    href={source.url}
                    preferEmbedded
                    onClick={(event) => {
                      if (
                        isDocumentPrimaryClick(event) &&
                        openCloudDocumentLink(source.url!, owner, "source")
                      )
                        event.preventDefault()
                    }}
                    className={cn(
                      "flex items-start gap-2 rounded-lg border border-transparent p-2",
                      "transition-colors hover:border-border hover:bg-muted/60",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                    )}
                    data-testid="session-source-row"
                    data-kind={source.kind}
                  >
                    {content}
                  </ExternalLink>
                ) : (
                  <div
                    className="flex items-start gap-2 rounded-lg p-2"
                    data-testid="session-source-row"
                    data-kind={source.kind}
                  >
                    {content}
                  </div>
                )
              }
            </SourceRow>
          )

          if (visibleSources.length >= SESSION_SOURCES_VIRTUALIZE_THRESHOLD) {
            return <VirtualizedSourceRows sources={visibleSources} renderRow={renderSourceItem} />
          }

          return (
            <ScrollArea className="min-h-0 flex-1">
              <div className="space-y-1 p-2">{visibleSources.map(renderSourceItem)}</div>
            </ScrollArea>
          )
        })()
      )}
    </section>
  )
}
