"use client"

import { useSearchParams } from "next/navigation"

import { PERMALINK_MESSAGE_PARAM } from "@/lib/chat/message-permalink"
import { useProjectStore } from "@/stores/project/project-store"
import { MessagePermalinkConsumer, SessionLinkConsumer } from "./page.session-links"

/**
 * Follows the conversation link in the URL once the workspaces are read:
 * following it opens the conversation's workspace, and only the stored list
 * knows whether that one is archived.
 *
 * Loaded by page.tsx, which must not import the workspace store itself. The
 * store's graph is about 390 KB, and in the page's own script it is evaluated
 * before the account opens.
 */
export function ConversationLinkConsumer() {
  const message = useSearchParams()?.get(PERMALINK_MESSAGE_PARAM)
  const workspacesRead = useProjectStore((state) => state.loaded)
  if (!workspacesRead) return null
  return message ? <MessagePermalinkConsumer /> : <SessionLinkConsumer />
}
