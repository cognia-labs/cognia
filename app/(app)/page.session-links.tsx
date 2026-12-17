"use client"

import { useCallback } from "react"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { useShellNav } from "@/components/shell/use-shell-nav"
import { useMessagePermalink } from "@/hooks/chat/use-message-permalink"
import { useSessionLink } from "@/hooks/chat/use-session-link"
import { PERMALINK_SESSION_PARAM } from "@/lib/chat/message-permalink"
import { FILES_LINK_PARAMS } from "@/lib/filespace/link-params"
import { OPEN_FAILURE_MESSAGE_KEY, type OpenFileSpaceFailure } from "@/lib/filespace/messages"

/**
 * Consumes `/?session=…&message=…` message permalinks (see
 * `lib/chat/message-permalink.ts`). Renders nothing — it exists so the chat
 * shells stay unaware of routing, and so `useSearchParams` has somewhere to
 * live under the `<Suspense>` boundary that a static export requires.
 */
export function MessagePermalinkConsumer() {
  const t = useTranslations("chat.jump")
  const router = useRouter()
  // A link that cannot land is the common case for a shared permalink — the
  // conversation was deleted, the message compacted away, the link came from
  // another device. Silence there is indistinguishable from the app ignoring
  // the click.
  const onUnresolved = useCallback(() => toast.error(t("notFound")), [t])
  // Clear through the router, not `history.replaceState`. `replaceState` does
  // not notify Next, so `useSearchParams` kept returning the consumed link —
  // and pushing the SAME permalink again (terminal → "locate in conversation",
  // pressed twice for one tab) changed nothing the hook could observe, so it
  // re-armed only once per tab. `replace` is still not a history entry.
  const onConsumed = useCallback(() => router.replace("/", { scroll: false }), [router])
  useMessagePermalink({ params: useSearchParams(), onConsumed, onUnresolved })
  return null
}

/**
 * Consumes session-only `/?session=…` links (`buildSessionHref`): plan and
 * collaboration notifications, a memory's source, an issue run, and a
 * conversation files link (`&view=files…`, ADR-0222). Opens the conversation,
 * then drops only the `session` param and the files-view params.
 */
export function SessionLinkConsumer() {
  const t = useTranslations("chat.jump")
  const tFiles = useTranslations("filespace")
  const router = useRouter()
  const pathname = usePathname() ?? "/"
  const params = useSearchParams()
  const { switchToDm } = useShellNav()
  const onConsumed = useCallback(() => {
    const rest = new URLSearchParams(params?.toString() ?? "")
    const targetSession = rest.get(PERMALINK_SESSION_PARAM)?.trim()
    const decisionId = rest.get("decision")?.trim() || undefined
    const runId = rest.get("run")?.trim() || undefined
    if (targetSession && (decisionId || runId)) {
      void import("@/lib/ai/agent/external/runtimes/remote/remote-run-client").then(
        ({ stashPendingExternalDecisionLink }) =>
          stashPendingExternalDecisionLink(targetSession, {
            ...(decisionId ? { decisionId } : {}),
            ...(runId ? { runId } : {}),
          })
      )
    }
    rest.delete(PERMALINK_SESSION_PARAM)
    rest.delete("decision")
    rest.delete("run")
    for (const key of FILES_LINK_PARAMS) rest.delete(key)
    const query = rest.toString()
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
  }, [router, pathname, params])
  const onUnresolved = useCallback(() => toast.error(t("notFound")), [t])
  const onFilesUnresolved = useCallback(
    (result: OpenFileSpaceFailure) => toast.error(tFiles(OPEN_FAILURE_MESSAGE_KEY[result])),
    [tFiles]
  )
  useSessionLink({ params, onConsumed, onUnresolved, onOpened: switchToDm, onFilesUnresolved })
  return null
}
