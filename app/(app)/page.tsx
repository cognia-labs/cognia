"use client"

import dynamic from "next/dynamic"
import { Suspense, useCallback } from "react"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { PERMALINK_MESSAGE_PARAM, PERMALINK_SESSION_PARAM } from "@/lib/chat/message-permalink"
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
// The two handlers share a chunk and only the matching one mounts.
const MessagePermalinkConsumer = dynamic(
  () => import("./page.session-links").then((module) => module.MessagePermalinkConsumer),
  { ssr: false }
)
const SessionLinkConsumer = dynamic(
  () => import("./page.session-links").then((module) => module.SessionLinkConsumer),
  { ssr: false }
)

function ConversationLink() {
  const params = useSearchParams()
  if (!params?.get(PERMALINK_SESSION_PARAM)) return null
  return params.get(PERMALINK_MESSAGE_PARAM) ? (
    <MessagePermalinkConsumer />
  ) : (
    <SessionLinkConsumer />
  )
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
