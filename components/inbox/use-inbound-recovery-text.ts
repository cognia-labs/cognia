"use client"

/**
 * What a stopped inbound message is waiting for, and why it was not continued,
 * in the person's language. Both arrive as codes: the job row carries the
 * first, a refused decision the second.
 */

import { useTranslations } from "next-intl"

export interface InboundRecoveryText {
  /** Why the message is parked (`recoveryReason`). */
  parked: (code: string | undefined) => string
  /** Why a decision on it was refused (`ResumeRefusalReason`). */
  refused: (code: string | undefined) => string
}

export function useInboundRecoveryText(): InboundRecoveryText {
  const t = useTranslations("inbox.inboundRecovery")
  const known = (key: string) => typeof t.has === "function" && t.has(key as never)
  return {
    parked: (code) => {
      const key = `parkedReasons.${code}`
      // An older row may carry a code this build does not know; support still
      // needs to read it.
      return code ? (known(key) ? t(key as never) : code) : t("unknown")
    },
    refused: (code) => {
      const key = `refusals.${code}`
      return known(key) ? t(key as never) : t("refusals.unknown")
    },
  }
}
