"use client"

import dynamic from "next/dynamic"
import { Suspense, useCallback, useEffect } from "react"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { loadedComponent } from "@/components/shared/loaded-component"
import { subscribeUnlockProgress } from "@/lib/accounts/unlock-progress"
import { holdStartupContent } from "@/lib/boot/startup-content"
import { PERMALINK_SESSION_PARAM } from "@/lib/chat/message-permalink"
import RouteBody from "./route-body"
import {
  readTargetedInviteLink,
  withoutTargetedInviteParams,
} from "@/lib/collab/targeted-invite-link"

// Loaded only when a `chat.invited` notification link is actually in the URL:
// it pulls in the collaboration client and the shared-chat mirror, which the
// root route otherwise has no reason to hydrate.
const TargetedInviteAccept = dynamic(
  () =>
    import("@/components/chat/targeted-invite-accept").then(
      (module) => module.TargetedInviteAccept
    ),
  { ssr: false }
)

// Keep chat history, viewport and shell subscriptions off ordinary visits.
const loadConversationLink =
  typeof window !== "undefined" &&
  (() => import("./page.conversation-link").then((module) => module.ConversationLinkConsumer))
const ConversationLinkConsumer = loadedComponent(loadConversationLink)

// A page opened from a link fetches its handler while the password is checked,
// as route-body.tsx does with the shell, not after the shell is drawn. A failed
// fetch is retried there.
if (
  loadConversationLink &&
  new URLSearchParams(window.location.search).has(PERMALINK_SESSION_PARAM)
) {
  const stop = subscribeUnlockProgress(() => {
    stop()
    void loadConversationLink().catch(() => undefined)
  })
}

function ConversationLink() {
  const pending = Boolean(useSearchParams()?.get(PERMALINK_SESSION_PARAM))
  // The link names what this page was opened for; its param goes once it is followed.
  useEffect(() => (pending ? holdStartupContent() : undefined), [pending])
  return pending ? <ConversationLinkConsumer /> : null
}

/**
 * Consumes `/?acceptInvite=…&org=…` (ADR-0207, `lib/collab/targeted-invite-link.ts`):
 * the link a `chat.invited` notification carries. The dialog asks before
 * accepting; once the link is spent its two params are dropped and any other
 * param is kept. Keyed by the link so a second invite gets a fresh dialog.
 */
function TargetedInviteConsumer() {
  const router = useRouter()
  const pathname = usePathname() ?? "/"
  const params = useSearchParams()
  const link = readTargetedInviteLink(params)
  const onSettled = useCallback(
    () => router.replace(withoutTargetedInviteParams(pathname, params), { scroll: false }),
    [router, pathname, params]
  )
  if (!link) return null
  return (
    <TargetedInviteAccept
      key={`${link.orgId}/${link.inviteId}`}
      inviteId={link.inviteId}
      orgId={link.orgId}
      onSettled={onSettled}
    />
  )
}

export default function Home() {
  return (
    <>
      {/* Static-export idiom (mirrors `/memory?id=`): `useSearchParams` throws
          during prerender unless it sits inside a Suspense boundary. */}
      <Suspense fallback={null}>
        <ConversationLink />
        <TargetedInviteConsumer />
      </Suspense>
      <RouteBody />
    </>
  )
}
