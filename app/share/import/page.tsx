"use client"

/**
 * `/share/import`: the app's copy of the share viewer, where an open account
 * can import what a link carries (ADR-0037; plan
 * docs/plans/2026-12-03-frontend-route-entry-split.md, Q1). The public
 * `/share/view` links here, query and fragment unchanged, wherever the app
 * serves its origin. The endpoint comes from the account's settings.
 */

import { ShareView, type ShareViewSource } from "@/components/share/share-view"
import { resolveShareEndpoint } from "@/lib/share/config"
import { resolveShareViewerRunsInApp } from "@/lib/share/viewer-context"

const APP_SHARE_VIEW_SOURCE: ShareViewSource = {
  mode: "app",
  readBaseUrl: async () => (await resolveShareEndpoint()).baseUrl,
  resolveCanImport: resolveShareViewerRunsInApp,
}

export default function ShareImportPage() {
  return <ShareView source={APP_SHARE_VIEW_SOURCE} />
}
