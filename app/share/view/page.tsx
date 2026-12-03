"use client"

/**
 * `/share/view`: the public share document (ADR-0037 Phase 4). Anyone holding
 * a link reads it here, with no account; see `components/share/share-view.tsx`.
 */

import { PUBLIC_SHARE_VIEW_SOURCE, ShareView } from "@/components/share/share-view"

export default function ShareViewPage() {
  return <ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />
}
