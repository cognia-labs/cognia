"use client"

import { useState } from "react"
import { MessageSquareIcon } from "lucide-react"
import { motion } from "motion/react"
import { useLocale, useTranslations } from "next-intl"
import type { ChatSession } from "@cognia/agent-config-types"
import { ScrollArea } from "@/components/ui/scroll-area"
import { ShareLinkDialog } from "@/components/share/share-link-dialog"
import {
  INITIAL_PUBLIC_CHAT_SHARE_SCOPE,
  PublicChatScopeFields,
} from "@/components/share/public-chat-scope-fields"
import { buildMultiChatShare, type PublicChatShareScope } from "@/lib/share/chat-export"
import { useReducedMotionVariants } from "@/lib/ui/motion"

interface Props {
  sessions: ChatSession[]
  open: boolean
  onOpenChange: (open: boolean) => void
}

const SUMMARY_VARIANTS = {
  initial: { opacity: 0, y: 6, scale: 0.99 },
  animate: { opacity: 1, y: 0, scale: 1 },
  exit: { opacity: 0, y: -4, scale: 0.99 },
}

/**
 * Chat-owned wrapper around the generic encrypted-link lifecycle.
 *
 * `sessions` is the channel list's live selection, and what the conversations
 * hold can change without it. So every build reads them afresh:
 * `ShareLinkDialog` alone keeps one, the confirmed preview, publishes exactly
 * that and lets it go once it is stale.
 */
export function MultiConversationShareDialog({ sessions, open, onOpenChange }: Props) {
  const t = useTranslations("share.multiConversation")
  const locale = useLocale()
  const [publicScope, setPublicScope] = useState<Required<PublicChatShareScope>>(
    INITIAL_PUBLIC_CHAT_SHARE_SCOPE
  )
  const summaryVariants = useReducedMotionVariants(SUMMARY_VARIANTS)

  const buildPayload = () =>
    buildMultiChatShare({
      sessions,
      title: t("title", { count: sessions.length }),
      lang: locale,
      includeMetadata: publicScope.includeMetadata,
      includeSessionConfig: publicScope.includeSessionConfig,
      includeReasoning: publicScope.includeReasoning,
      includeToolDetails: publicScope.includeToolDetails,
      includeTimestamps: publicScope.includeMetadata,
      copy: {
        count: t("count", { count: sessions.length }),
        navigationLabel: t("navigationLabel"),
        previous: t("previous"),
        next: t("next"),
        frameTitle: t("frameTitle"),
      },
    })

  const summary = (
    <motion.section
      aria-label={t("summary", { count: sessions.length })}
      className="overflow-hidden rounded-lg border border-transparent bg-muted/60"
      variants={summaryVariants}
      initial="initial"
      animate="animate"
      exit="exit"
      transition={{ duration: 0.18, ease: [0.32, 0.72, 0, 1] }}
    >
      <div className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">
        {t("summary", { count: sessions.length })}
      </div>
      <ScrollArea className="max-h-36">
        <ul className="space-y-0.5 p-1.5">
          {sessions.map((session) => (
            <li
              key={session.id}
              className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm"
            >
              <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate" title={session.title}>
                {session.title || t("untitled")}
              </span>
            </li>
          ))}
        </ul>
      </ScrollArea>
    </motion.section>
  )

  const sourceKey = JSON.stringify([
    sessions.map((session) => `${session.id}:${session.updatedAt ?? ""}:${session.title ?? ""}`),
    publicScope,
  ])

  return (
    <ShareLinkDialog
      open={open}
      onOpenChange={onOpenChange}
      buildPayload={buildPayload}
      sourceKey={sourceKey}
      sessions={sessions}
      artifactSummary={summary}
      contentOptions={<PublicChatScopeFields value={publicScope} onChange={setPublicScope} />}
    />
  )
}
