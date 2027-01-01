"use client"

/**
 * `/share/import`: the app's copy of the share viewer, where an open account
 * can import what a link carries (ADR-0037; plan
 * docs/plans/2026-12-03-frontend-route-entry-split.md, Q1). The public
 * `/share/view` and Android App Links both use the build's share host.
 * Direct imports use the account's configured endpoint.
 */

import { ShareView, type ShareViewSource } from "@/components/share/share-view"
import { isAppLinkShareView } from "@/lib/capacitor/share-view-link"
import { resolveShareEndpoint } from "@/lib/share/config"
import { defaultShareBaseUrl } from "@/lib/share/default-endpoint"
import { isPublicShareHandoff, resolveShareViewerRunsInApp } from "@/lib/share/viewer-context"

function fromPublicHost(search = window.location.search) {
  return isAppLinkShareView(search) || isPublicShareHandoff(search)
}

const APP_SHARE_VIEW_SOURCE: ShareViewSource = {
  mode: "app",
  readBaseUrl: async (search) =>
    fromPublicHost(search) ? defaultShareBaseUrl() : (await resolveShareEndpoint()).baseUrl,
  resolveCanImport: (search) =>
    resolveShareViewerRunsInApp(fromPublicHost(search) ? defaultShareBaseUrl() : undefined),
}

export default function ShareImportPage() {
  return <ShareView source={APP_SHARE_VIEW_SOURCE} />
}
