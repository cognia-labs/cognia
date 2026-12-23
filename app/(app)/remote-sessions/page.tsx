"use client"

/**
 * Remote Session Control — mobile "Remote sessions" entry.
 *
 * Master/detail: shows the host's session list; selecting one swaps in the
 * live `<RemoteSessionDetail>` view (stream + approvals + control). A back
 * affordance returns to the list and tears down the detail (which detaches
 * the watcher on unmount).
 *
 * `?session=` opens straight into one. That is what the needs-input push links
 * to (`lib/companion/needs-input-link.ts`), with `&decision=` naming the ask to
 * put first: without it a tap landed on the bare list and the user had to find
 * the blocked session by hand, which is the whole latency the push exists to
 * remove — and the approval backstop is only 120s wide. `&tab=` and `&run=`
 * open a tab, and the turn of one execution run in it.
 *
 * The link is followed whenever it changes, not only on mount: a tap can arrive
 * while this page is already open on another session. Back clears it from the
 * address, so the list stays on screen and the same notification can be tapped
 * again.
 */

import { Suspense, useCallback, useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { ChevronLeftIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { RemoteSessionsList } from "@/components/mobile/remote-sessions/remote-sessions-list"
import {
  REMOTE_SESSION_TABS,
  RemoteSessionDetail,
  type RemoteSessionTab,
} from "@/components/mobile/remote-sessions/remote-session-detail"

function isTab(value: string | null): value is RemoteSessionTab {
  return value !== null && (REMOTE_SESSION_TABS as readonly string[]).includes(value)
}

function RemoteSessionsRoute() {
  const t = useTranslations("mobile.remoteSessions")
  const router = useRouter()
  const params = useSearchParams()
  const linkedSession = params.get("session") || null
  const tab = params.get("tab")
  const link = params.toString()

  const [selected, setSelected] = useState(linkedSession)
  const [followed, setFollowed] = useState(link)
  if (followed !== link) {
    setFollowed(link)
    if (linkedSession) setSelected(linkedSession)
  }

  const back = useCallback(() => {
    setSelected(null)
    if (link) router.replace("/remote-sessions", { scroll: false })
  }, [link, router])

  return (
    <div className="flex h-full flex-col" data-bg-target="chat" data-testid="remote-sessions-page">
      <header className="safe-area-pt flex items-center gap-2 border-b px-3 py-2">
        {selected ? (
          <Button
            size="icon"
            variant="ghost"
            onClick={back}
            aria-label={t("back")}
            data-testid="remote-sessions-back"
          >
            <ChevronLeftIcon className="h-4 w-4" />
          </Button>
        ) : null}
        <h1 className="text-sm font-semibold">{t("title")}</h1>
      </header>

      <div className="min-h-0 flex-1">
        {selected ? (
          <RemoteSessionDetail
            // One view per session: a tap can switch from one straight to
            // another, and nothing of the first may show in the second.
            key={selected}
            sessionId={selected}
            {...(selected === linkedSession
              ? {
                  decisionId: params.get("decision") || undefined,
                  linkedTab: isTab(tab) ? tab : undefined,
                  executionRunId: params.get("run") || undefined,
                }
              : {})}
          />
        ) : (
          <RemoteSessionsList onSelect={setSelected} />
        )}
      </div>
    </div>
  )
}

export default function RemoteSessionsPage() {
  return (
    // `useSearchParams` needs a boundary under a static export.
    <Suspense fallback={null}>
      <RemoteSessionsRoute />
    </Suspense>
  )
}
