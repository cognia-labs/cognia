"use client"

/**
 * What a stopped inbound message is waiting for, and why it was not continued,
 * in the person's language. Both arrive as codes: the job row carries the
 * first, a refused decision the second.
 */

import { useLocale, useTranslations } from "next-intl"
import type { InboundRecoveryJob } from "@/lib/connectors/inbound-recovery"

export interface InboundRecoveryText {
  /** Why the message is parked (`recoveryReason`). */
  parked: (code: string | undefined) => string
  /** Why a decision on it was refused (`ResumeRefusalReason`). */
  refused: (code: string | undefined) => string
  /** Which message it is, or whose result, and why it is parked. */
  describe: (
    job: Pick<InboundRecoveryJob, "sourceMessageId" | "recoveryReason" | "receiver" | "workflows">
  ) => string
}

export function useInboundRecoveryText(): InboundRecoveryText {
  const t = useTranslations("inbox.inboundRecovery")
  const locale = useLocale()
  const known = (key: string) => typeof t.has === "function" && t.has(key as never)
  const parked: InboundRecoveryText["parked"] = (code) => {
    const key = `parkedReasons.${code}`
    // An older row may carry a code this build does not know; support still
    // needs to read it.
    return code ? (known(key) ? t(key as never) : code) : t("unknown")
  }
  return {
    parked,
    describe: ({ sourceMessageId, recoveryReason, receiver, workflows }) => {
      const reason = parked(recoveryReason)
      const list = new Intl.ListFormat(locale, { type: "conjunction" })
      if (workflows)
        return t("workflows", {
          workflows: list.format(workflows),
          count: workflows.length,
          id: sourceMessageId,
          reason,
        })
      if (!receiver) return t("message", { id: sourceMessageId, reason })
      const members = receiver.members.length
        ? list.format(receiver.members)
        : t("resultUnknownMember")
      return receiver.chat
        ? t("resultInChat", { members, chat: receiver.chat, reason })
        : t("result", { members, reason })
    },
    refused: (code) => {
      const key = `refusals.${code}`
      return known(key) ? t(key as never) : t("refusals.unknown")
    },
  }
}
