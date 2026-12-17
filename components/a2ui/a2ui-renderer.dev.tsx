"use client"

import dynamic from "next/dynamic"
import { useTranslations } from "next-intl"
import { Spinner } from "@/components/ui/spinner"
import type { A2UIRendererProps } from "@/types/a2ui/renderer"

function PreparingSurface() {
  const t = useTranslations("a2ui")
  return <Spinner label={t("surface.preparing")} />
}

// Keep surface subscriptions and data updates live while the first root
// component loads the widget catalog. Nested components share this import.
export const A2UIRenderer = dynamic<A2UIRendererProps>(
  () => import("./a2ui-renderer").then((module) => module.A2UIRenderer),
  { loading: PreparingSurface }
)
