"use client"

/** Compatibility entry point. Every IM session opens in the shared chat workspace. */
import { Suspense, useEffect, useState } from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import { Button } from "@/components/ui/button"
import { StateCard } from "@/components/inbox/state/state-card"
import { PageLoading } from "@/components/ui/loading-states"
import { useSessions } from "@/hooks/chat/use-sessions"
import { CHAT_ROUTE, focusSession } from "@/lib/chat/focus-session"
import { resolveConversationLinkSession } from "@/lib/connectors/session-bindings"
import { buildSessionHref } from "@/lib/chat/message-permalink"
import { isTauri } from "@/lib/tauri"
import { hasStoredWebPairing, hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { runSyncDown } from "@/lib/sync/companion-sync"

const SYNC_WAIT_TIMEOUT_MS = 6_000

function ConversationInner() {
  const params = useSearchParams()
  const conversationKey = params.get("key") ?? ""
  const sessionId = params.get("sessionId") ?? undefined
  const messageId = params.get("messageId") ?? undefined
  const t = useTranslations("inbox.conversation")
  const router = useRouter()
  const { select } = useSessions({ enabled: false })
  const lookupKey = `${conversationKey}|${sessionId ?? ""}|${messageId ?? ""}`
  const isPairedWeb = !isTauri() && (hasStoredWebPairing() || hasWebCompanionTarget())
  const isUnpairedWeb = !isTauri() && !isPairedWeb
  const [settledLookupKey, setSettledLookupKey] = useState<string | null>(null)
  // Until a paired browser has pulled, "not here" does not mean "deleted".
  const complete = !isPairedWeb || settledLookupKey === lookupKey
  const session = useLiveQuery(
    async () =>
      (await resolveConversationLinkSession(
        conversationKey,
        { sessionId, messageId },
        { complete }
      )) ?? null,
    [conversationKey, sessionId, messageId, complete]
  )

  useEffect(() => {
    if (!conversationKey || !session) return
    // Refused (its workspace is archived, and that has been said): the chat page
    // as it was, not a link to a conversation that cannot open.
    const opened = focusSession(session, session.id, select)
    router.replace(opened ? `/${buildSessionHref(session.id, messageId)}` : CHAT_ROUTE)
  }, [conversationKey, session, messageId, router, select])

  // When a paired browser lands on a freshly created or newly opened group
  // session before the background sync pull has arrived locally, run one
  // bounded sync pull before showing "Conversation unavailable".
  useEffect(() => {
    if (!conversationKey || session !== null || !isPairedWeb || settledLookupKey === lookupKey) {
      return
    }
    let cancelled = false
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort()
      if (!cancelled) setSettledLookupKey(lookupKey)
    }, SYNC_WAIT_TIMEOUT_MS)
    void runSyncDown({ signal: controller.signal })
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer)
        if (!cancelled) setSettledLookupKey(lookupKey)
      })
    return () => {
      cancelled = true
      clearTimeout(timer)
      controller.abort()
    }
  }, [conversationKey, session, isPairedWeb, settledLookupKey, lookupKey])

  const waitingForSync = Boolean(
    conversationKey && session === null && isPairedWeb && settledLookupKey !== lookupKey
  )

  if (waitingForSync) {
    return <PageLoading title={t("loading")} />
  }

  if (!conversationKey || session === null) {
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center p-4"
        data-testid="inbox-conversation-unavailable"
      >
        {/* `flex-none`: Empty is `flex-1` by default, and in this column it
            took every spare pixel, leaving the way out pinned to the bottom
            of a desktop window, far from the message it answers. */}
        <StateCard.Empty
          className="flex-none"
          title={t("unavailableTitle")}
          description={isUnpairedWeb ? t("pairHostDescription") : t("unavailableDescription")}
        />
        <div className="flex flex-wrap items-center justify-center gap-2">
          {isUnpairedWeb && (
            <Button asChild>
              <Link href="/pair">{t("pairHost")}</Link>
            </Button>
          )}
          <Button variant="outline" onClick={() => router.replace("/")}>
            {t("openConversations")}
          </Button>
        </div>
      </div>
    )
  }
  return <PageLoading title={t("loading")} />
}

export default function ConversationPage() {
  return (
    <Suspense fallback={<PageLoading />}>
      <ConversationInner />
    </Suspense>
  )
}
