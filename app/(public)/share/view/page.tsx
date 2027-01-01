import type { Metadata, ResolvingMetadata } from "next"

/**
 * `/share/view`: the public share document (ADR-0037). Anyone holding
 * a link reads it here, with no account; see `components/share/share-view.tsx`.
 */

import { ShareView } from "@/components/share/share-view"
import { defaultShareBaseUrl } from "@/lib/share/default-endpoint"

export async function generateMetadata(
  _props: unknown,
  parent: ResolvingMetadata
): Promise<Metadata> {
  return { other: { ...(await parent).other, "cognia-share-api": defaultShareBaseUrl() } }
}

export default function ShareViewPage() {
  return <ShareView />
}
