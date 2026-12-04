"use client"

/**
 * The shared conversations of a workspace this person has no folder for (F30).
 *
 * Asked of the server when the view opens (the same listing the shared-chat
 * lifecycle runs for the active workspace, which this one never is), and each
 * opens the way an accepted invitation does: pulled into the local mirror,
 * then focused in the chat workspace (`openAcceptedSharedSession`).
 *
 * Nothing is offered while shared chat is not: the section says so instead.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import { useFormatter, useTranslations } from "next-intl"
import { MessagesSquareIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

import { ConsoleSection } from "@/components/surface/console-section"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useSharedChatAvailability } from "@/hooks/collab/use-shared-chat-enabled"
import { openAcceptedSharedSession } from "@/lib/collab/open-shared-session"
import { resolveCurrentCollabContext } from "@/lib/collab/runtime-client"
import { listAndCacheSharedSessions } from "@/lib/collab/shared-chat-sync"
import { useUIStore } from "@/stores/ui"
import type { SharedSession } from "@cognia/agent-config-types"

export interface SharedWorkspaceConversationsProps {
  orgId: string
  workspaceId: string
}

type Listing =
  { key: string; status: "ready"; sessions: SharedSession[] } | { key: string; status: "failed" }

export function SharedWorkspaceConversations({
  orgId,
  workspaceId,
}: SharedWorkspaceConversationsProps) {
  const t = useTranslations("workspace.shared")
  const format = useFormatter()
  const availability = useSharedChatAvailability()
  const router = useRouter()
  // The chat workspace, from a page that is not it: the DM guild, then home.
  // What the shell's own "switch to DM" does, without this module reaching
  // into the shell.
  const switchToDm = useCallback(() => {
    useUIStore.getState().setSelectedGuild({ kind: "dm" })
    router.push("/")
  }, [router])
  const [attempt, setAttempt] = useState(0)
  const [listing, setListing] = useState<Listing | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const key = `${orgId}\u0000${workspaceId}\u0000${attempt}`
  const offered = availability.state === "available"

  useEffect(() => {
    if (!offered) return
    const abort = new AbortController()
    void (async () => {
      try {
        const context = await resolveCurrentCollabContext()
        if (abort.signal.aborted) return
        // The view is only drawn for the current org; a switch mid-read must
        // not list another org's conversations under this workspace.
        if (!context || context.orgId !== orgId) {
          setListing({ key, status: "failed" })
          return
        }
        const sessions = await listAndCacheSharedSessions(context.client, orgId, workspaceId, {
          signal: abort.signal,
        })
        if (!abort.signal.aborted) setListing({ key, status: "ready", sessions })
      } catch {
        if (!abort.signal.aborted) setListing({ key, status: "failed" })
      }
    })()
    return () => abort.abort()
  }, [offered, orgId, workspaceId, key])

  const current = listing?.key === key ? listing : null
  const sessions = useMemo(
    () =>
      current?.status === "ready"
        ? [...current.sessions]
            .filter((session) => session.status !== "deleting")
            .sort((left, right) => right.updatedAt - left.updatedAt)
        : [],
    [current]
  )

  const open = async (session: SharedSession) => {
    if (opening) return
    setOpening(session.id)
    try {
      const context = await resolveCurrentCollabContext()
      if (!context || context.orgId !== orgId) throw new Error("collaboration org changed")
      await openAcceptedSharedSession({
        client: context.client,
        orgId,
        sharedSessionId: session.id,
        switchToDm,
      })
    } catch {
      toast.error(t("conversationOpenFailed"))
    } finally {
      setOpening(null)
    }
  }

  return (
    <ConsoleSection
      id="shared-conversations"
      pane="workspace-pane"
      idPrefix="workspace-section"
      icon={MessagesSquareIcon}
      title={t("conversationsTitle")}
      meta={current?.status === "ready" ? sessions.length : undefined}
      action={
        offered ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 gap-1 px-2 text-xs"
            disabled={offered && current === null}
            onClick={() => setAttempt((value) => value + 1)}
            data-testid="shared-workspace-conversations-refresh"
          >
            <RefreshCwIcon aria-hidden className="size-3" />
            {t("refresh")}
          </Button>
        ) : undefined
      }
    >
      {availability.state === "checking" || (offered && current === null) ? (
        <Skeleton className="h-9 w-full" data-testid="shared-workspace-conversations-loading" />
      ) : !offered ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="shared-workspace-conversations-unavailable"
        >
          {t("conversationsUnavailable")}
        </p>
      ) : current?.status === "failed" ? (
        <p
          role="alert"
          className="text-xs text-destructive"
          data-testid="shared-workspace-conversations-failed"
        >
          {t("conversationsFailed")}
        </p>
      ) : sessions.length === 0 ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="shared-workspace-conversations-empty"
        >
          {t("conversationsEmpty")}
        </p>
      ) : (
        <ul className="flex flex-col gap-1" data-testid="shared-workspace-conversations">
          {sessions.map((session) => (
            <li
              key={session.id}
              className="flex min-w-0 items-center gap-2 rounded-control border px-3 py-2 text-sm"
              data-testid={`shared-workspace-conversation-${session.id}`}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate" title={session.title || undefined}>
                  {session.title || t("untitledConversation")}
                </span>
                <span className="block text-[11px] text-muted-foreground">
                  {format.dateTime(new Date(session.updatedAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </span>
              </span>
              {session.status !== "active" ? (
                <Badge variant="outline" className="shrink-0 font-normal">
                  {t(`conversationStatus.${session.status}`)}
                </Badge>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 shrink-0 text-xs"
                disabled={opening !== null}
                onClick={() => void open(session)}
                data-testid={`shared-workspace-conversation-open-${session.id}`}
              >
                {t("openConversation")}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </ConsoleSection>
  )
}
