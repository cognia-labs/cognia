"use client"

// Names the GitHub sources Discover could not read. Their plugins are simply
// absent from the grid, which otherwise reads as "this source lists nothing".

import { useTranslations } from "next-intl"
import { AlertTriangleIcon } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import type { GithubMarketplaceSourceError } from "@/hooks/plugins/use-github-marketplace-sources"
import { sourceFailureCode } from "@/lib/plugin/package/github-marketplace"

interface Props {
  errors: readonly GithubMarketplaceSourceError[]
  retrying: boolean
  onRetry: () => void
  onManage: () => void
}

/** Words a source's failure message in the person's language when it is a known one. */
export function useSourceFailureText(): (message: string) => string {
  const t = useTranslations("plugins.marketplaceSources")
  return (message) => {
    const code = sourceFailureCode(message)
    return code ? t(`catalogError.${code}` as never) : message
  }
}

export function PluginSourceFailures({ errors, retrying, onRetry, onManage }: Props) {
  const t = useTranslations("plugins.marketplace")
  const describe = useSourceFailureText()
  if (errors.length === 0) return null

  return (
    <Alert role="status" data-testid="plugin-marketplace-source-failures">
      <AlertTriangleIcon aria-hidden="true" />
      <AlertTitle>{t("sourceFailures.title", { count: errors.length })}</AlertTitle>
      <AlertDescription className="gap-2 text-xs">
        <p>{t("sourceFailures.hint")}</p>
        <ul className="min-w-0 space-y-1">
          {errors.map(({ repoRef, message }) => (
            <li key={repoRef} className="min-w-0 break-words">
              <span className="font-mono">{repoRef}</span>
              {": "}
              {describe(message)}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={retrying} onClick={onRetry}>
            {t("retry")}
          </Button>
          <Button size="sm" variant="ghost" onClick={onManage}>
            {t("manageSources")}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  )
}
