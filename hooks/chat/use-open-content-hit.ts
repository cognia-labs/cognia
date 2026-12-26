"use client"

import { useCallback, useEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { jumpToSessionMessageOutcome } from "@/lib/chat/cross-session-jump"
import type { ContentHit } from "@/lib/chat/search/content-hits"

export interface UseOpenContentHitParams {
  /** Open a conversation; `false` when it was refused, and nothing opened. */
  onSelect: (id: string) => boolean | void
  /** The message each conversation matched in. */
  hits: ReadonlyMap<string, ContentHit>
  /** Conversations listed only because of that match (the title did not match). */
  contentOnlyIds: ReadonlySet<string>
}

/**
 * Open a conversation from a list that searches message content. One that is
 * listed only for its content opens at the message that matched: its row shows
 * that excerpt, and opening at the newest message left the reader to find the
 * words again. When the message cannot be shown the conversation is open all
 * the same, and a toast says why it is not there.
 *
 * The returned callback changes only with `onSelect`, so memoized rows can
 * hold it.
 */
export function useOpenContentHit({
  onSelect,
  hits,
  contentOnlyIds,
}: UseOpenContentHitParams): (id: string) => boolean {
  const t = useTranslations("globalSearch")
  const latest = useRef({ hits, contentOnlyIds, t })
  useEffect(() => {
    latest.current = { hits, contentOnlyIds, t }
  })
  return useCallback(
    (id: string) => {
      // Read before opening: opening can end the search the hit came from.
      const { hits, contentOnlyIds } = latest.current
      const messageId = contentOnlyIds.has(id) ? hits.get(id)?.messageId : undefined
      if (onSelect(id) === false) return false
      if (messageId) {
        void jumpToSessionMessageOutcome(id, messageId, { align: "center" }).then((outcome) => {
          // `left`: the person opened something else meanwhile; nothing to say.
          if (outcome === "missing" || outcome === "unavailable") {
            toast.error(latest.current.t("jumpFailed"))
          }
        })
      }
      return true
    },
    [onSelect]
  )
}
