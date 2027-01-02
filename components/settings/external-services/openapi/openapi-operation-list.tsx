"use client"

import { useId, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { defaultRangeExtractor, observeElementRect, useVirtualizer } from "@tanstack/react-virtual"
import type { ExternalServiceRisk } from "@cognia/plugin-contract/types/external-service"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { isCallable, type CompiledOpenApiOperation } from "@/lib/external-services/openapi/compiler"
import { reviewOpenApiOperation, type OpenApiReview } from "@/lib/external-services/openapi/review"

/** A row without limitations. */
const ROW_HEIGHT = 52
/** Stands in for the list's height until the browser has laid it out. */
const LIST_HEIGHT = 320

const RISKS: readonly ExternalServiceRisk[] = ["read", "write", "destructive"]
const SHOWS = ["all", ...RISKS, "left-out", "unavailable"] as const
type Show = (typeof SHOWS)[number]

export type OperationNews = "new" | "changed"

/**
 * Every operation of a document with its risk and whether it may be called.
 * What cannot be called is listed with the reason. An API can have thousands
 * of operations, so only the rows in view exist.
 */
export function OpenApiOperationList({
  operations,
  news,
  review,
  onChange,
}: {
  operations: readonly CompiledOpenApiOperation[]
  /** What an update brings, by operation. */
  news: ReadonlyMap<string, OperationNews>
  review: OpenApiReview
  onChange: (review: OpenApiReview) => void
}) {
  const t = useTranslations("settings.externalServices.openapi")
  const id = useId()
  const [query, setQuery] = useState("")
  const [show, setShow] = useState<Show>("all")
  const scrollRef = useRef<HTMLDivElement>(null)
  const focusedId = useRef<string | null>(null)

  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/)
    return operations
      .filter((operation) => {
        const decision = review.operations[operation.operationId]
        const callable = isCallable(operation)
        const matches =
          show === "all" ||
          (show === "unavailable"
            ? !callable
            : show === "left-out"
              ? callable && decision?.disabled === true
              : callable && decision?.risk === show)
        const text =
          `${operation.operationId} ${operation.method} ${operation.path} ${operation.summary ?? ""}`.toLowerCase()
        return matches && words.every((word) => text.includes(word))
      })
      .sort(
        (left, right) => Number(news.has(right.operationId)) - Number(news.has(left.operationId))
      )
  }, [operations, review, news, query, show])

  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: shown.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => shown[index].operationId,
    estimateSize: () => ROW_HEIGHT,
    overscan: 6,
    observeElementRect: (instance, report) =>
      observeElementRect(instance, (rect) =>
        report(rect.height > 0 ? rect : { ...rect, height: LIST_HEIGHT })
      ),
    // Scrolling must not take away the row that has the focus.
    rangeExtractor: (range) => {
      const focused = shown.findIndex(({ operationId }) => operationId === focusedId.current)
      const indexes = defaultRangeExtractor(range)
      return focused < 0 || indexes.includes(focused)
        ? indexes
        : [...indexes, focused].sort((left, right) => left - right)
    },
  })

  const setShown = (enabled: boolean) =>
    onChange(
      shown
        .filter(isCallable)
        .reduce(
          (next, { operationId }) => reviewOpenApiOperation(next, operationId, { enabled }),
          review
        )
    )

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          className="min-w-0 flex-1 basis-48"
          value={query}
          placeholder={t("operations.search")}
          aria-label={t("operations.search")}
          onChange={(event) => setQuery(event.target.value)}
        />
        <NativeSelect
          value={show}
          aria-label={t("operations.show")}
          onChange={(event) => setShow(event.target.value as Show)}
        >
          {SHOWS.map((value) => (
            <NativeSelectOption key={value} value={value}>
              {t(`operations.filter.${value}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-xs text-muted-foreground">
          {t("operations.shown", { shown: shown.length, total: operations.length })}
        </p>
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => setShown(true)}>
            {t("operations.includeShown")}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => setShown(false)}>
            {t("operations.leaveOutShown")}
          </Button>
        </div>
      </div>
      <div
        ref={scrollRef}
        className="max-h-80 overflow-y-auto overscroll-contain rounded-lg border"
        data-testid="openapi-operations"
      >
        <ul className="relative" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map(({ index, key, start }) => {
            const operation = shown[index]
            const { operationId, method, path, summary, limitations } = operation
            const decision = review.operations[operationId]
            const name = summary ?? operationId
            const field = `${id}-${index}`
            const change = news.get(operationId)
            return (
              <li
                key={key}
                ref={virtualizer.measureElement}
                data-index={index}
                aria-setsize={shown.length}
                aria-posinset={index + 1}
                className="absolute inset-x-0 top-0 space-y-1 border-b px-3 py-2 last:border-b-0"
                style={{ transform: `translateY(${start}px)` }}
                onFocus={() => {
                  focusedId.current = operationId
                }}
                onBlur={() => {
                  focusedId.current = null
                }}
              >
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={field}
                    checked={decision !== undefined && !decision.disabled}
                    disabled={!decision}
                    onCheckedChange={(checked) =>
                      onChange(
                        reviewOpenApiOperation(review, operationId, { enabled: checked === true })
                      )
                    }
                  />
                  <Label htmlFor={field} className="min-w-0 flex-1 flex-col items-start gap-0.5">
                    <span className="flex max-w-full items-center gap-1.5">
                      <span className="truncate">{name}</span>
                      {change && <Badge variant="outline">{t(`operations.${change}`)}</Badge>}
                      {operation.deprecated && (
                        <Badge variant="secondary">{t("operations.deprecated")}</Badge>
                      )}
                    </span>
                    <span className="max-w-full truncate font-mono text-xs font-normal text-muted-foreground">
                      {method} {path}
                    </span>
                  </Label>
                  {decision ? (
                    <NativeSelect
                      size="sm"
                      value={decision.risk}
                      aria-label={t("operations.riskOf", { name })}
                      onChange={(event) =>
                        onChange(
                          reviewOpenApiOperation(review, operationId, {
                            risk: event.target.value as ExternalServiceRisk,
                          })
                        )
                      }
                    >
                      {RISKS.map((risk) => (
                        <NativeSelectOption key={risk} value={risk}>
                          {t(`risk.${risk}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  ) : (
                    <Badge variant="secondary">{t("operations.unavailable")}</Badge>
                  )}
                </div>
                {limitations.length > 0 && (
                  <ul className="space-y-0.5 pl-6 text-xs text-muted-foreground">
                    {limitations.map(({ code, detail }, position) => (
                      <li key={position} className="break-words">
                        {t(`limitation.${code}`, { detail: detail ?? "" })}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
        {shown.length === 0 && (
          <p className="p-4 text-center text-sm text-muted-foreground">{t("operations.none")}</p>
        )}
      </div>
    </div>
  )
}
