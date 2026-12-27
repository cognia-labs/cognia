"use client"

/**
 * Model chip for the Inbox conversation header (ADR-0009 v41 / A6). A pick is
 * written to the conversation's override row, and the next AI turn there puts
 * it at the top of the precedence chain in `resolveSendOptions`.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"

import { ModelSelect, type ModelSelectChoice } from "@/components/shared/model-select"
import { mutateConversationOverride } from "@/lib/connectors/inbox-writes"

interface ProviderModelSwitcherProps {
  conversationKey: string
  sessionId: string
  /** Current override row values, or undefined when not set. */
  providerOverride?: string
  modelOverride?: string
}

export function ProviderModelSwitcher({
  conversationKey,
  sessionId,
  providerOverride,
  modelOverride,
}: ProviderModelSwitcherProps) {
  const t = useTranslations("inbox.providerModelSwitcher")
  const [pending, setPending] = useState(false)

  const write = async (choice: ModelSelectChoice | null) => {
    setPending(true)
    try {
      await mutateConversationOverride({
        kind: "upsert",
        input: {
          conversationKey,
          sessionId,
          providerOverride: choice?.providerId,
          modelOverride: choice?.modelId,
        },
      })
      return true
    } finally {
      setPending(false)
    }
  }

  return (
    <ModelSelect
      label={t("title")}
      provider={providerOverride ?? ""}
      model={modelOverride ?? ""}
      placeholder={t("default")}
      resetLabel={t("clearOverride")}
      onSelect={write}
      onResetToInherited={providerOverride || modelOverride ? () => void write(null) : undefined}
      disabled={pending}
      testId="provider-model-switcher-trigger"
      className="h-6 max-w-48"
      align="start"
      side="bottom"
    />
  )
}
