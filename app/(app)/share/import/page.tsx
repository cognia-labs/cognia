"use client"

/**
 * `/share/import`: the app's copy of the share viewer, where an open account
 * can import what a link carries (ADR-0037; plan
 * docs/plans/2026-12-03-frontend-route-entry-split.md, Q1). The public
 * `/share/view` links here, query and fragment unchanged, wherever the app
 * serves its origin. The endpoint comes from the account's settings, except
 * for a link the Android app opened through App Links.
 */

import { ShareView, type ShareViewSource } from "@/components/share/share-view"
import { isAppLinkShareView } from "@/lib/capacitor/share-view-link"
import { resolveShareEndpoint } from "@/lib/share/config"
import { defaultShareBaseUrl } from "@/lib/share/default-endpoint"
import { resolveShareViewerRunsInApp } from "@/lib/share/viewer-context"

const APP_SHARE_VIEW_SOURCE: ShareViewSource = {
  mode: "app",
  // A link the Android app claimed with App Links was verified on the build's
  // share host, so it is read from there (`lib/capacitor/share-view-link.ts`).
  readBaseUrl: async () =>
    isAppLinkShareView(window.location.search)
      ? defaultShareBaseUrl()
      : (await resolveShareEndpoint()).baseUrl,
  resolveCanImport: resolveShareViewerRunsInApp,
}

export default function ShareImportPage() {
  return <ShareView source={APP_SHARE_VIEW_SOURCE} />
}
