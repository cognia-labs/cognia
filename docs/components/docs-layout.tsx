"use client"

import type { ReactNode } from "react"
import type { Root } from "fumadocs-core/page-tree"
import { DocsLayout } from "fumadocs-ui/layouts/docs"
import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared"
import navigation from "collections/docs-navigation.json"

export function StaticDocsLayout({
  lang,
  options,
  children,
}: {
  lang: string
  options: BaseLayoutProps
  children: ReactNode
}) {
  // Keep the navigation in a shared client chunk, outside the per-page RSC payload.
  const tree = (navigation as Record<string, Root>)[lang]

  return (
    <DocsLayout {...options} tree={tree}>
      {children}
    </DocsLayout>
  )
}
