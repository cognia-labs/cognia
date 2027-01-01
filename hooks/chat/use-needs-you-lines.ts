"use client"

/**
 * One line per waiting conversation saying what it waits for: "Approve: Bash:
 * pnpm test", the question it asked, "Failed: …". The list row shows it under
 * the title and the rail's ring shows it in its tooltip, so the two agree.
 *
 * Strings, keyed by conversation: a memoized row compares its line by value,
 * and each store read is shallow, so a streamed token changes nothing here.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"
import { useShallow } from "zustand/react/shallow"

import type { ConversationAttention, NeedsYouReason } from "@/lib/chat/conversation-attention"
import { approvalDetail, oneLineDetail } from "@/lib/chat/needs-you-detail"
import { useAskUserStore } from "@/stores/agent/ask-user-store"
import { useExternalElicitationStore } from "@/stores/agent/external-elicitation-store"
import { useChatStore } from "@/stores/chat"

export function useNeedsYouLines(
  needsYou: ConversationAttention["needsYou"]
): ReadonlyMap<string, string> {
  const t = useTranslations("conversations.needsYou.reason")
  const approvals = useChatStore(
    useShallow((s) => {
      const out: Record<string, string> = {}
      for (const id of needsYou.keys()) {
        out[id] = approvalDetail(s.sessions?.[id]?.pendingApprovals)
      }
      return out
    })
  )
  const errors = useChatStore(
    useShallow((s) => {
      const out: Record<string, string> = {}
      for (const id of needsYou.keys()) {
        const slice = s.sessions?.[id]
        if (slice?.status === "error") out[id] = oneLineDetail(slice.errorMessage)
      }
      return out
    })
  )
  const questions = useAskUserStore(
    useShallow((s) => {
      const out: Record<string, string> = {}
      for (const ask of [s.active, ...s.queue]) {
        // The first one asked is the one the conversation shows.
        if (ask?.sessionId && !(ask.sessionId in out)) {
          out[ask.sessionId] = oneLineDetail(ask.request.question)
        }
      }
      return out
    })
  )
  const elicitations = useExternalElicitationStore(
    useShallow((s) => {
      const out: Record<string, string> = {}
      for (const id of needsYou.keys()) {
        const first = s.bySession[id]?.[0]
        if (first) out[id] = oneLineDetail(first.request.message)
      }
      return out
    })
  )

  return useMemo(() => {
    const line = (id: string, reason: NeedsYouReason): string => {
      switch (reason) {
        case "approval":
          return approvals[id] ? t("approval", { what: approvals[id] }) : t("approvalPlain")
        case "question":
          return questions[id] || t("question")
        case "elicitation":
          return elicitations[id] || t("elicitation")
        case "error":
          return errors[id] ? t("error", { message: errors[id] }) : t("errorPlain")
      }
    }
    const lines = new Map<string, string>()
    // The reasons come in a fixed order, the most pressing first.
    for (const [id, reasons] of needsYou) if (reasons[0]) lines.set(id, line(id, reasons[0]))
    return lines
  }, [needsYou, approvals, questions, elicitations, errors, t])
}
