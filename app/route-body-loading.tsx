"use client"

import { useTranslations } from "next-intl"

import { PageLoading } from "@/components/ui/loading-states"

/**
 * What the home route shows while its platform shell chunk downloads.
 *
 * `next/dynamic` with `ssr: false` wraps the shell in its own Suspense
 * boundary whose fallback is the `loading` option, `null` when none is given.
 * The route then stayed blank for the whole download, and the boundaries above
 * it never fell back because that inner one had already caught the suspension.
 * This is the boot screen's `workspace` step, the same screen app/loading.tsx
 * stands for, so the hand-over from the gates above stays one timeline.
 */
export function RouteBodyLoading() {
  const t = useTranslations("loading.page")
  return (
    <PageLoading
      variant="workspace"
      milestone="workspace"
      allowReload
      title={t("title")}
      description={t("description")}
    />
  )
}

export default RouteBodyLoading
