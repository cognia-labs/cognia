"use client"

/**
 * `/workspace/shared?org=…&id=…`: a shared workspace with no folder on this
 * device, opened from the switcher's "Shared with you" group. `&review=access`
 * comes to decide a request for access, and `?org=…&requests=mine` without an
 * id lists the requests this person made.
 *
 * Query parameters, not a `[id]` segment: the app is a static export consumed
 * by Tauri and Capacitor, so dynamic segments do not exist at runtime. The
 * reader sits inside `<Suspense>` because `useSearchParams()` opts out of
 * static rendering, the same idiom as `/workspace` next door.
 */

import { Suspense } from "react"
import { useSearchParams } from "next/navigation"

import { SharedWorkspaceView } from "@/components/workspace/shared-workspace-view"

function SharedWorkspacePageInner() {
  const params = useSearchParams()
  const userId = params?.get("renew")
  const end = Number(params?.get("end"))
  return (
    <SharedWorkspaceView
      orgId={params?.get("org") ?? null}
      workspaceId={params?.get("id") ?? null}
      reviewing={params?.get("review") === "access"}
      ownRequests={params?.get("requests") === "mine"}
      {...(userId && Number.isSafeInteger(end) && end > 0 ? { renewal: { userId, end } } : {})}
    />
  )
}

export default function SharedWorkspacePage() {
  return (
    // Opts the route into the wallpaper layer, like every peer console.
    <div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col" data-bg-target="chat">
      <Suspense fallback={null}>
        <SharedWorkspacePageInner />
      </Suspense>
    </div>
  )
}
