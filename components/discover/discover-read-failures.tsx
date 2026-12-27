"use client"

/**
 * Names the parts of Discover that could not be read, each with its reason.
 * Their items are simply absent from the page, which would otherwise read as
 * "there are none".
 */

import { useTranslations } from "next-intl"
import { AlertTriangleIcon } from "lucide-react"

import { useSourceFailureText } from "@/components/plugins/marketplace/plugin-source-failures"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import type { DiscoverCategoryFailure } from "@/hooks/discover/use-discover-home"
import type { HeldPluginCatalog } from "@/hooks/discover/use-held-plugin-catalogs"

export interface DiscoverReadFailuresProps {
  categories: readonly DiscoverCategoryFailure[]
  sources?: readonly HeldPluginCatalog[]
  /** Why the list of saved plugin sources could not be read. */
  sourcesFailure?: string | null
  onRetrySources?: () => void
}

const NO_SOURCES: readonly HeldPluginCatalog[] = []

export function DiscoverReadFailures({
  categories,
  sources = NO_SOURCES,
  sourcesFailure = null,
  onRetrySources,
}: DiscoverReadFailuresProps) {
  const t = useTranslations("discover")
  const describeSource = useSourceFailureText()
  if (categories.length === 0 && sources.length === 0 && sourcesFailure === null) return null

  return (
    <Alert role="status" data-testid="discover-read-failures">
      <AlertTriangleIcon aria-hidden="true" />
      <AlertTitle>{t("home.failures.title")}</AlertTitle>
      <AlertDescription className="gap-2 text-xs">
        <ul className="min-w-0 space-y-1">
          {categories.map(({ category, reason }) => (
            <li key={category} className="min-w-0 break-words">
              {t("home.failures.item", { name: t(`categories.${category}`), reason })}
            </li>
          ))}
          {sourcesFailure !== null ? (
            <li className="min-w-0 break-words">
              {t("home.failures.item", {
                name: t("home.failures.savedSources"),
                reason: sourcesFailure,
              })}
            </li>
          ) : null}
          {sources.map((source) => {
            const reason = describeSource(source.error ?? "")
            return (
              <li key={source.id} className="min-w-0 break-words">
                {t("home.failures.item", { name: source.id, reason })}
                {source.catalog ? ` ${t("home.failures.kept")}` : null}
              </li>
            )
          })}
        </ul>
        {sources.length > 0 && onRetrySources ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={sources.some((source) => source.reading)}
            onClick={onRetrySources}
            data-testid="discover-retry-sources"
          >
            {t("home.failures.retry")}
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}
