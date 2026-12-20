"use client"

/**
 * Single self-hiding provenance pill for the conversation header (`O1`).
 *
 * Consolidates up to six separate header provenance chips — parent branch,
 * child branches, imported origin (+ divergence warning), scheduled origin,
 * conversation backlinks, and cited messages — into one compact `Lineage · N`
 * trigger that opens a structured popover. Preserves horizontal room for the
 * conversation title and stays completely absent (zero chrome cost) on plain
 * conversations with no provenance metadata.
 *
 * All data fetching, filtering, and jump logic is reused directly from the
 * existing provenance modules rather than reimplemented here.
 */

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { ChevronDownIcon, CornerUpLeftIcon, GitBranchIcon, Link2Icon } from "lucide-react"
import { toast } from "sonner"

import type { ChatSession } from "@cognia/agent-config-types"
import { isConversationBranch } from "@/components/chat/branch-children-chip"
import { ImportedOriginChip } from "@/components/chat/imported-origin-chip"
import {
  useBacklinks,
  useMessageBacklinks,
  useOpenCitingTurn,
} from "@/components/chat/mention-backlinks-chip"
import { ScheduledOriginChip } from "@/components/chat/scheduled-origin-chip"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { jumpToSessionMessage } from "@/lib/chat/cross-session-jump"
import { sessionBacklinkTarget } from "@/lib/chat/mentions/backlinks"
import { getSession, listSessionBranches } from "@/lib/db/sessions"
import { cn } from "@/lib/utils"
import { useChatStore } from "@/stores/chat"

export interface ConversationProvenancePillProps {
  session: ChatSession
  className?: string
}

export function ConversationProvenancePill({
  session,
  className,
}: ConversationProvenancePillProps) {
  const tHeader = useTranslations("chat.header")
  const tBranch = useTranslations("chat.branch")
  const tBacklinks = useTranslations("chat.backlinks")
  const [open, setOpen] = useState(false)

  const parentId = session.parentSessionId ?? null
  const parent = useLiveQuery(
    async () => (parentId ? ((await getSession(parentId)) ?? null) : null),
    [parentId]
  )
  const rawChildren = useLiveQuery(() => listSessionBranches(session.id), [session.id])
  const children = (rawChildren ?? []).filter(isConversationBranch)

  // Match `ImportedOriginChip`: legacy `import:*` rows have `importSource === undefined`
  // and map to `""`, which is non-null even though falsy.
  const hasImported =
    (session.importSource ?? (session.id.startsWith("import:") ? "" : null)) !== null
  const hasScheduled = session.origin?.kind === "scheduled-task"
  const backlinks = useBacklinks(sessionBacklinkTarget(session.id), session.id)
  const citedMessages = useMessageBacklinks(session.id)
  const openCitingTurn = useOpenCitingTurn()

  const totalCount =
    (parentId ? 1 : 0) +
    children.length +
    (hasImported ? 1 : 0) +
    (hasScheduled ? 1 : 0) +
    backlinks.conversations +
    citedMessages.cited

  if (totalCount === 0) return null

  // `importDiverged` (not `importFrozen`) tracks unacknowledged external edits.
  const diverged = Boolean(session.importDiverged)
  const label = tHeader("provenanceLabel", { count: totalCount })
  const ariaLabel = diverged ? tHeader("provenanceDivergedAria", { count: totalCount }) : label
  const parentTitle = parent?.title || tBranch("lineageUnknownParent")

  const handleJumpParent = () => {
    if (!parentId) return
    setOpen(false)
    const anchor = session.branchedFromMessageId
    if (!anchor) {
      useChatStore.getState().setActiveSession(parentId)
      return
    }
    void jumpToSessionMessage(parentId, anchor, { align: "center" }).then((landed) => {
      if (!landed) toast.error(tBranch("lineageAnchorMissing"))
    })
  }

  const handleOpenChild = (childId: string) => {
    setOpen(false)
    const store = useChatStore.getState()
    store.openSession(childId)
    store.setActiveSession(childId)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={ariaLabel}
          aria-label={ariaLabel}
          data-testid="conversation-provenance-pill"
          data-diverged={diverged || undefined}
          className={cn(
            "inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] font-medium transition-colors",
            diverged
              ? "border-amber-500/50 bg-amber-500/10 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300"
              : "border-border/70 bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground",
            className
          )}
        >
          <GitBranchIcon className="size-3 shrink-0" aria-hidden />
          <span className="whitespace-nowrap">{label}</span>
          <ChevronDownIcon className="size-2.5 shrink-0 opacity-75" aria-hidden />
        </button>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-72 p-2 text-xs"
        data-testid="conversation-provenance-popover"
      >
        <p className="px-2 pb-1.5 text-[11px] font-semibold text-muted-foreground">
          {tHeader("provenanceTitle")}
        </p>

        <div className="max-h-80 space-y-2 overflow-y-auto">
          {parentId ? (
            <div className="space-y-0.5">
              <p className="px-2 text-[10.5px] font-medium text-muted-foreground">
                {tHeader("provenanceParent")}
              </p>
              <button
                type="button"
                aria-label={tBranch("ariaLineage", { title: parentTitle })}
                data-testid="provenance-parent-row"
                onClick={handleJumpParent}
                className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent"
              >
                <CornerUpLeftIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 truncate">
                  {tBranch("lineage", { title: parentTitle })}
                </span>
              </button>
            </div>
          ) : null}

          {children.length > 0 ? (
            <div className="space-y-0.5">
              <p className="px-2 text-[10.5px] font-medium text-muted-foreground">
                {tHeader("provenanceChildren")}
              </p>
              {children.map((branch) => (
                <button
                  key={branch.id}
                  type="button"
                  data-testid="provenance-child-row"
                  onClick={() => handleOpenChild(branch.id)}
                  className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent"
                >
                  <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{branch.title}</span>
                </button>
              ))}
            </div>
          ) : null}

          {hasImported || hasScheduled ? (
            <div className="space-y-1">
              <p className="px-2 text-[10.5px] font-medium text-muted-foreground">
                {tHeader("provenanceOrigin")}
              </p>
              <div className="flex flex-wrap items-center gap-1.5 px-2 py-0.5">
                {hasImported ? <ImportedOriginChip session={session} /> : null}
                {hasScheduled ? <ScheduledOriginChip session={session} /> : null}
              </div>
            </div>
          ) : null}

          {backlinks.conversations > 0 ? (
            <div className="space-y-0.5">
              <p className="px-2 text-[10.5px] font-medium text-muted-foreground">
                {tHeader("provenanceBacklinks")}
              </p>
              {backlinks.groups.map((group) => (
                <button
                  key={group.sessionId}
                  type="button"
                  data-testid="provenance-backlink-row"
                  onClick={() => {
                    setOpen(false)
                    openCitingTurn(group.sessionId, group.messageId)
                  }}
                  className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent"
                >
                  <Link2Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{group.sessionTitle}</span>
                  {group.count > 1 ? (
                    <span className="shrink-0 text-[10.5px] text-muted-foreground">
                      {tBacklinks("timesInConversation", { count: group.count })}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}

          {citedMessages.cited > 0 ? (
            <div className="space-y-1">
              <p className="px-2 text-[10.5px] font-medium text-muted-foreground">
                {tHeader("provenanceCitedMessages")}
              </p>
              {citedMessages.messages.map((message) => (
                <div key={message.messageId} className="space-y-0.5">
                  <button
                    type="button"
                    title={tBacklinks("showMessage")}
                    data-testid="provenance-cited-message-row"
                    onClick={() => {
                      setOpen(false)
                      openCitingTurn(session.id, message.messageId)
                    }}
                    className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-accent"
                  >
                    <CornerUpLeftIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                    <span className="min-w-0 flex-1 truncate font-medium">{message.title}</span>
                    <span className="shrink-0 text-[10.5px] text-muted-foreground">
                      {tBacklinks("chipLabel", { count: message.citedBy.conversations })}
                    </span>
                  </button>
                  {message.citedBy.groups.map((group) => (
                    <button
                      key={`${message.messageId}:${group.sessionId}`}
                      type="button"
                      data-testid="provenance-cited-by-row"
                      onClick={() => {
                        setOpen(false)
                        openCitingTurn(group.sessionId, group.messageId)
                      }}
                      className="flex w-full min-w-0 items-center gap-2 rounded-md py-1 pl-6 pr-2 text-left text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <Link2Icon className="size-3 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{group.sessionTitle}</span>
                      {group.count > 1 ? (
                        <span className="shrink-0 text-[10px]">
                          {tBacklinks("timesInConversation", { count: group.count })}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}
